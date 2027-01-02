// Orchestration: persists each unit of work before running it, routes results to the
// next stage and survives restarts. It depends on providers only through the runner.

import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import {
	PROVIDERS,
	PERMISSION_LABEL,
	TERMINAL_STATUSES,
	type PermissionMode,
	type Project,
	type RoleSpec,
	type Run,
	type Status,
	type WorkflowDefinition,
	type WorkspaceChoice
} from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import type { Workflows } from '../harness/workflows.ts';
import { parseDefinition } from '../harness/workflows.ts';
import type { Machines } from '../hosts/registry.ts';
import { ADAPTERS } from '../providers/index.ts';
import { clip, type Access } from '../providers/types.ts';
import { sha256 } from '../security/auth.ts';
import { confine } from '../security/paths.ts';
import { redact, redactValue } from '../security/redact.ts';
import type { Governor, JobRequest } from '../resources/governor.ts';
import type { Skills } from '../skills/service.ts';
import { newId, type SessionRow, type Store } from '../store.ts';
import type { Terminals } from '../terminals/service.ts';
import type { Changes, Evidence, PlanControl, WorkspaceState } from './changes.ts';
import { firstStep, nextStep, type Assignment, type Stage, type StageResults, type Step, type TaskSpec } from './flow.ts';
import { parseAs } from './parse.ts';
import { buildPrompt, REPAIR } from './prompts.ts';
import type { TurnOutcome, TurnRunner } from './runner.ts';

export type RunRow = typeof t.runs.$inferSelect;
export type TaskRow = typeof t.tasks.$inferSelect;

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const ACTIVE: Status[] = ['starting', 'running'];
const SUPERSEDED = 'Superseded by a new session';

/** Failures that usually pass by themselves. A used-up plan or quota does not. */
export const isTemporary = (error: string) =>
	!/usage limit|quota|billing|credit|insufficient/i.test(error) &&
	/rate.?limit|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway time-?out|\b(429|502|503|504|529)\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network error|socket hang up|stream disconnected|connection (was )?(reset|closed|refused|error|lost)|timed out/i.test(error);

export interface LaunchInput {
	projectId: string;
	prompt: string;
	title?: string;
	attachments?: string[];
	workflowId?: string | null;
	/** Overrides for this run only; the saved preset is not changed. */
	definition?: unknown;
	/** Where writing agents work. Omitted: the preset's isolation policy. */
	workspace?: WorkspaceChoice;
	/** The lead's mode after its plan is approved. */
	afterPlan?: Exclude<PermissionMode, 'plan'>;
}

export interface Problem {
	roleId: string;
	name: string;
	message: string;
}

export interface EngineDeps {
	store: Store;
	machines: Machines;
	runner: TurnRunner;
	skills: Skills;
	workflows: Workflows;
	terminals: Terminals;
	changes: Changes;
	governor: Governor;
}

const stageOf = (kind: string): Stage | null =>
	kind === 'correct' ? 'implement' : ['intake', 'plan', 'implement', 'review', 'verify', 'solo'].includes(kind) ? (kind as Stage) : null;

const HELD = 'Held until the plan is approved';
/** Task kinds the lead may run while its plan is not approved. */
const PLANNING = ['propose', 'message'];

const controlOf = (run: RunRow): PlanControl | null => (run.workspaceState as Partial<WorkspaceState>).control ?? null;
/** While true every agent of the run is read-only and nobody new is started. */
const isGated = (run: RunRow) => Boolean(controlOf(run)?.gate) || run.definition.team.orchestrator.permission === 'plan';
/** The roles that change files. */
const writersOf = ({ team }: WorkflowDefinition) =>
	team.mode === 'solo' ? [team.orchestrator] : team.fastPath ? team.workers.slice(0, 1) : team.workers;
const isLead = (run: RunRow, session: SessionRow) => session.roleId === run.definition.team.orchestrator.id;
const writesByRole = (run: RunRow, session: SessionRow) => session.roleKind === 'implementer' || run.definition.team.mode === 'solo';

function view({ workspaceState, ...run }: RunRow): Run {
	const control = (workspaceState as Partial<WorkspaceState>).control;
	return {
		...run,
		gate: control?.gate ?? null,
		plan: control?.plan ?? '',
		planVersion: control?.version ?? 0,
		planPaused: Boolean(control?.gate && control.started),
		afterPlan: control?.after ?? 'edit'
	};
}

export class Engine {
	/** Set once the server listens; agents on this machine reach MCP through it. */
	mcpUrl: string | null = null;
	/** Pauses before retrying a temporary failure; the number of entries is the number of retries. */
	retryDelays = [15_000, 60_000];
	private retryTimers = new Set<string>();
	/** Sessions stopped by us because the answer they wait for can no longer reach them. */
	private stranded = new Set<string>();
	private queues = new Map<string, Promise<void>>();
	private waiting = new Map<string, (allowed: boolean) => void>();
	private timer: NodeJS.Timeout | null = null;
	private stopped = false;
	/** Work that has to wait for room on a computer, oldest first. */
	private held = new Map<string, { runId: string; reason: string }>();

	constructor(private deps: EngineDeps) {
		deps.runner.onFinished = async (outcome) => {
			try {
				await this.turnFinished(outcome);
			} finally {
				this.wakeHeld();
			}
		};
		deps.governor.isWaiting = () => this.held.size > 0;
		deps.governor.onTick = () => {
			this.shed();
			this.wakeHeld();
		};
	}

	private get db() {
		return this.deps.store.db;
	}

	// Reading ----------------------------------------------------------------

	row(id: string): RunRow {
		const row = this.db.select().from(t.runs).where(eq(t.runs.id, id)).get();
		if (!row) throw fail('Unknown run', 404);
		return row;
	}

	get(id: string): Run {
		return view(this.row(id));
	}

	list(): Run[] {
		return this.db
			.select()
			.from(t.runs)
			.orderBy(desc(t.runs.createdAt))
			.limit(300)
			.all()
			.map(view);
	}

	tasks(runId: string): TaskRow[] {
		return this.db.select().from(t.tasks).where(eq(t.tasks.runId, runId)).orderBy(asc(t.tasks.createdAt), asc(sql`rowid`)).all();
	}

	private task(id: string): TaskRow | undefined {
		return this.db.select().from(t.tasks).where(eq(t.tasks.id, id)).get();
	}

	private project(id: string): Project {
		const row = this.db.select().from(t.projects).where(eq(t.projects.id, id)).get();
		if (!row) throw fail('Unknown project', 404);
		return { ...row, defaultDefinition: row.defaultDefinition ?? null };
	}

	private sessions(runId: string): SessionRow[] {
		return this.db.select().from(t.sessions).where(eq(t.sessions.runId, runId)).orderBy(asc(t.sessions.createdAt), asc(sql`rowid`)).all();
	}

	private updateTask(id: string, patch: Partial<TaskRow>) {
		this.db.update(t.tasks).set({ ...patch, updatedAt: Date.now() }).where(eq(t.tasks.id, id)).run();
		const runId = this.task(id)?.runId;
		if (runId) this.deps.store.bus.publish({ topic: 'run', id: runId, runId });
	}

	private updateRun(id: string, patch: Partial<RunRow>) {
		this.db.update(t.runs).set({ ...patch, updatedAt: Date.now() }).where(eq(t.runs.id, id)).run();
		this.deps.store.bus.publish({ topic: 'run', id, runId: id });
	}

	// Launch -----------------------------------------------------------------

	/** Per-run override, then chosen preset, then the project's default. */
	resolve(project: Project, input: { workflowId?: string | null; definition?: unknown }) {
		const workflowId = input.workflowId ?? project.defaultWorkflowId ?? (input.definition ? null : 'codex-gemini-claude');
		const workflow = workflowId ? this.deps.workflows.get(workflowId) : null;
		const source =
			input.definition ?? (input.workflowId ? undefined : project.defaultDefinition) ?? workflow?.definition;
		const definition = parseDefinition(structuredClone(source));
		const defaults = this.deps.store.setting<Record<string, { model?: string; reasoning?: string }>>('providerDefaults', {});
		for (const role of rolesOf(definition)) {
			role.model ||= defaults[role.provider]?.model ?? '';
			role.reasoning ||= defaults[role.provider]?.reasoning ?? '';
		}
		// You set the lead's mode; everyone it directs works in Auto within their role.
		const { team } = definition;
		if (team.mode === 'team') for (const role of [team.planner, ...team.workers, team.reviewer]) if (role) role.permission = 'auto';
		return { definition, workflowId: workflow?.id ?? null, workflowVersion: workflow?.version ?? null };
	}

	/** Checks every role on its own machine. Nothing is ever substituted. */
	async validate(project: Project, definition: WorkflowDefinition): Promise<Problem[]> {
		const problems: Problem[] = [];
		for (const role of rolesOf(definition)) {
			const report = (message: string) => problems.push({ roleId: role.id, name: role.name, message });
			try {
				const machine = this.deps.machines.get(role.machineId);
				const cli = await this.deps.machines.cli(role.machineId, role.provider);
				if (!cli.available) {
					report(`${role.provider} is unavailable on ${machine.name}: ${cli.error ?? 'not detected'}`);
					continue;
				}
				const model = cli.models.find((m) => m.id === role.model);
				if (role.model && cli.modelsListed && !model) {
					report(`Model ${role.model} is not available on ${machine.name}. Choose another; none is substituted.`);
				}
				if (role.reasoning && model?.reasoning && !model.reasoning.includes(role.reasoning)) {
					report(`Model ${role.model} does not offer reasoning effort ${role.reasoning}`);
				}
				if (role.permission === 'auto') {
					if (!cli.capabilities.permissionModes?.includes('auto')) {
						report(
							role.id === definition.team.orchestrator.id
								? `${role.provider} on ${machine.name} does not support Auto. Choose Plan or Accept edits.`
								: `${role.provider} on ${machine.name} does not support Auto, which every agent except the lead uses. Update it or choose another provider.`
						);
					}
				}
				const host = this.deps.machines.host(role.machineId);
				const cwd = role.cwd || (role.machineId === project.machineId ? project.path : machine.defaultCwd);
				if ((await host.stat(await confine(host, cwd)))?.type !== 'dir') report(`Folder ${cwd} does not exist on ${machine.name}`);
			} catch (error) {
				report((error as Error).message);
			}
		}
		return problems;
	}

	async launch(input: LaunchInput): Promise<Run> {
		const project = this.project(input.projectId);
		const prompt = input.prompt?.trim();
		if (!prompt) throw fail('Describe the task');
		const { definition, workflowId, workflowVersion } = this.resolve(project, input);
		const manual = definition.team.mode === 'manual';
		const lead = definition.team.orchestrator;
		const planFirst = lead.permission === 'plan';
		const after = input.afterPlan ?? 'edit';
		if (manual && planFirst) throw fail('Manual mode only opens terminals; choose permissions inside each CLI');
		const problems = await this.validate(project, definition);
		if (planFirst && after === 'auto') {
			// The mode that follows approval has to be possible before you plan around it.
			const then = await this.validate(project, { ...definition, team: { ...definition.team, orchestrator: { ...lead, permission: 'auto' } } });
			problems.push(...then.filter((p) => p.roleId === lead.id && !problems.some((known) => known.message === p.message)));
		}
		if (problems.length) {
			throw Object.assign(fail(problems.map((p) => `${p.name}: ${p.message}`).join('\n'), 409), { problems });
		}
		const host = this.deps.machines.host(project.machineId);
		const attachments = await Promise.all((input.attachments ?? []).map((p) => confine(host, p)));
		const state = await this.deps.changes.prepare(project, definition, input.workspace);
		if (!manual && state.mode !== 'worktree' && definition.policies.workerAccess === 'edit') {
			const remote = writersOf(definition).find((r) => r.machineId !== project.machineId);
			if (remote) throw fail(`${remote.name} runs on another machine, which needs a git project and an isolated worktree`, 409);
		}

		if (this.deps.store.projectVisibility(project.id) !== 'active') throw fail('Reopen the project folder before starting a task.', 409);
		const id = newId('run');
		const now = Date.now();
		this.db
			.insert(t.runs)
			.values({
				id,
				projectId: project.id,
				title: input.title?.trim() || redact(prompt.split('\n')[0]).slice(0, 80),
				prompt: redact(prompt),
				attachments,
				workflowId,
				workflowVersion,
				definition,
				status: 'running',
				stage: manual ? 'manual' : planFirst ? 'propose' : 'intake',
				round: 0,
				workspaceState: {
					...state,
					activeSince: now,
					...(planFirst ? { control: { gate: 'planning', plan: '', version: 0, after, started: false, approved: '' } satisfies PlanControl } : {})
				},
				createdAt: now,
				updatedAt: now
			})
			.run();
		this.deps.store.addEvent({ runId: id, type: 'request', payload: { text: prompt, attachments } });
		this.deps.store.bus.publish({ topic: 'run', id, runId: id });

		if (manual) await this.openManual(id, project, definition);
		else {
			try {
				const session = await this.session(this.row(id), project, lead);
				if (planFirst) this.propose(this.row(id), session);
				else await this.applyStep(id, firstStep(definition));
			} catch (error) {
				this.finishRun(id, 'failed', { blocker: (error as Error).message });
			}
			this.schedule(id);
		}
		this.watchBudgets();
		return this.get(id);
	}

	private async openManual(runId: string, project: Project, definition: WorkflowDefinition) {
		let root: string | null = null;
		for (const role of [definition.team.orchestrator, ...definition.team.workers]) {
			const session = await this.deps.terminals.create({
				machineId: role.machineId,
				cwd: role.cwd || (role.machineId === project.machineId ? project.path : this.deps.machines.get(role.machineId).defaultCwd),
				name: role.name,
				provider: role.provider,
				model: role.model,
				reasoning: role.reasoning,
				projectId: project.id,
				runId
			});
			this.deps.store.updateSession(session.id, { parentId: root, depth: root ? 1 : 0, roleId: role.id, roleKind: role.kind });
			root ??= session.id;
		}
	}

	/** One session per role and run, reused for later stages so context is kept. */
	private async session(run: RunRow, project: Project, role: RoleSpec, parent?: SessionRow): Promise<SessionRow> {
		const existing = this.sessions(run.id).filter((s) => s.roleId === role.id && s.note !== SUPERSEDED).at(-1);
		if (existing) return existing;
		const { team, policies } = run.definition;
		const writes = role.kind === 'implementer' || team.mode === 'solo';
		const all = this.sessions(run.id);
		if (all.filter((s) => s.note !== SUPERSEDED).length >= policies.maxAgents) {
			throw new Error(`The limit of ${policies.maxAgents} agents for this run is reached`);
		}
		const edits = writes && policies.workerAccess === 'edit';
		const moved = await this.place(run, project, role, edits);
		const cwd = moved?.cwd ?? (await this.deps.changes.directory(run.id, project, role, edits));
		if (moved) role = moved.role;
		const root = all.find((s) => s.roleId === team.orchestrator.id);
		const planner = team.planner ? all.find((s) => s.roleId === team.planner!.id) : undefined;
		const above = parent ?? (role.kind === 'orchestrator' ? undefined : role.kind === 'planner' ? root : (planner ?? root));
		return this.deps.store.createSession({
			runId: run.id,
			projectId: project.id,
			parentId: above?.id ?? null,
			roleId: role.id,
			roleKind: role.kind,
			role,
			name: role.name,
			provider: role.provider,
			model: role.model,
			reasoning: role.reasoning,
			machineId: role.machineId,
			cwd,
			mode: 'managed',
			depth: above ? above.depth + 1 : 0,
			note: ADAPTERS[role.provider].capabilities.permissionRequests ? '' : 'Approval requests cannot be answered from here.'
		});
	}

	/**
	 * Moves a role that has not started yet to another computer, only while this one is busy
	 * and only to computers you allowed for the project. Running work is never moved.
	 */
	private async place(run: RunRow, project: Project, role: RoleSpec, edits: boolean): Promise<{ role: RoleSpec; cwd: string } | null> {
		if (run.definition.team.mode !== 'team' || (role.kind !== 'implementer' && role.kind !== 'reviewer')) return null;
		// Without an isolated worktree the work has to happen in the project folder itself.
		if (edits && this.deps.changes.state(run.id).mode !== 'worktree') return null;
		const target = await this.deps.governor.place(project.id, role);
		if (!target) return null;
		const next = { ...role, machineId: target.machineId, cwd: target.cwd };
		const name = this.deps.machines.get(target.machineId).name;
		const about = { runId: run.id, projectId: project.id };
		try {
			const cwd = await this.deps.changes.directory(run.id, project, next, edits);
			this.deps.changes.patch(run.id, { placed: { ...this.deps.changes.state(run.id).placed, [role.id]: role } });
			const message = `${role.name} works on ${name}, because ${target.reason}`;
			this.deps.governor.note('place', message, about);
			this.deps.store.addEvent({ runId: run.id, type: 'system', payload: { message } });
			return { role: next, cwd };
		} catch (error) {
			this.deps.governor.note('problem', `${role.name} stays here; ${name} could not be used: ${(error as Error).message}`, about);
			return null;
		}
	}

	private insertTask(run: RunRow, spec: { kind: string; round: number; sessionId: string; title: string; instructions: string; key: string; parentTaskId?: string | null; files?: string[] }) {
		const now = Date.now();
		const id = newId('task');
		this.db
			.insert(t.tasks)
			.values({
				id,
				runId: run.id,
				key: spec.key,
				kind: spec.kind,
				round: spec.round,
				sessionId: spec.sessionId,
				parentTaskId: spec.parentTaskId ?? null,
				title: spec.title,
				instructions: spec.instructions,
				status: 'queued',
				result: spec.files?.length ? { files: spec.files } : null,
				createdAt: now,
				updatedAt: now
			})
			.onConflictDoNothing()
			.run();
		this.deps.store.updateSession(spec.sessionId, { status: 'queued', task: spec.title, activity: 'Queued' });
		this.deps.store.bus.publish({ topic: 'run', id: run.id, runId: run.id });
		return this.db.select().from(t.tasks).where(and(eq(t.tasks.runId, run.id), eq(t.tasks.key, spec.key))).get()!;
	}

	// The plan gate ------------------------------------------------------------

	private leadSession(run: RunRow): SessionRow | undefined {
		return this.sessions(run.id).filter((s) => s.roleId === run.definition.team.orchestrator.id && s.note !== SUPERSEDED).at(-1);
	}

	private propose(run: RunRow, lead: SessionRow) {
		const number = this.tasks(run.id).filter((x) => x.kind === 'propose').length + 1;
		this.insertTask(run, { kind: 'propose', round: run.round, sessionId: lead.id, title: 'Propose a plan', instructions: '', key: `propose:${number}` });
	}

	private planningTasks(run: RunRow): TaskRow[] {
		const lead = this.leadSession(run);
		return this.tasks(run.id).filter((x) => x.sessionId === lead?.id && PLANNING.includes(x.kind));
	}

	/** Waits for the lead's plan, then for you. Nothing else moves meanwhile. */
	private holdAtGate(runId: string) {
		const run = this.row(runId);
		const control = controlOf(run)!;
		const planning = this.planningTasks(run);
		const planningIds = new Set(planning.map((x) => x.id));
		for (const task of this.tasks(runId).filter((x) => x.status === 'queued' && !planningIds.has(x.id))) {
			this.deps.store.updateSession(task.sessionId, { activity: HELD });
		}
		if (planning.some((x) => !TERMINAL_STATUSES.includes(x.status))) return this.refreshStatus(runId);
		if (control.gate === 'approval') {
			this.deps.store.updateSession(this.leadSession(run)!.id, { status: 'waiting_input', activity: 'Plan ready for your approval' });
			const asking = this.sessions(runId).some((s) => s.status === 'waiting_permission');
			const status: Status = asking ? 'waiting_permission' : 'waiting_input';
			const stage = control.started ? run.stage : 'approval';
			if (run.status !== status || run.stage !== stage) this.updateRun(runId, { status, stage });
			return;
		}
		const last = planning.filter((x) => x.kind === 'propose').at(-1);
		if (last) {
			this.finishRun(runId, last.status === 'interrupted' ? 'interrupted' : 'failed', { blocker: `${last.title}: ${last.error ?? 'no plan was returned'}` });
		}
	}

	/** Stops a writing turn and queues it again, to continue under the new permissions. */
	private pause(task: TaskRow) {
		this.updateTask(task.id, { result: { ...task.result, paused: true } });
		void this.deps.runner.stop(task.sessionId, 'terminate').catch(() => {});
	}

	private setRolePermission(run: RunRow, session: SessionRow, permission: PermissionMode) {
		const definition = structuredClone(run.definition);
		const role = rolesOf(definition).find((r) => r.id === session.roleId);
		if (role) {
			role.permission = permission;
			this.updateRun(run.id, { definition });
		}
		this.deps.store.updateSession(session.id, { role: { ...session.role!, permission } });
	}

	/** Changes the lead's Plan / Accept edits / Auto setting. */
	async setPermission(sessionId: string, permission: PermissionMode) {
		const found = this.deps.store.session(sessionId);
		if (!found) throw fail('Unknown agent', 404);
		if (found.mode !== 'managed' || !found.runId || !found.role) throw fail('Choose permissions inside the terminal CLI instead');
		if (permission === 'auto') {
			const cli = await this.deps.machines.cli(found.machineId, found.provider as RoleSpec['provider']);
			if (!cli.capabilities.permissionModes?.includes('auto')) throw fail(`${found.provider} does not support Auto`, 409);
		}
		const runId = found.runId;
		await this.locked(runId, () => {
			const run = this.row(runId);
			const session = this.deps.store.session(sessionId)!;
			const { team } = run.definition;
			if (session.roleId !== team.orchestrator.id) throw fail('Only the lead’s mode can be changed; the other agents always work in Auto', 409);
			const over = TERMINAL_STATUSES.includes(run.status);
			const control = controlOf(run);
			if (permission !== 'plan' && control?.gate && !over) {
				throw fail('Approve the plan to continue, or resume without a new plan', 409);
			}
			const current = session.role!.permission ?? 'edit';
			this.setRolePermission(run, session, permission);
			if (permission !== 'plan') {
				if (control?.gate) this.deps.changes.patch(runId, { control: { ...control, gate: null } });
			} else if (!over && !control?.gate) {
				const after = current === 'plan' ? 'edit' : current;
				this.deps.changes.patch(runId, {
					control: { gate: 'planning', plan: control?.plan ?? '', version: control?.version ?? 0, after, started: true, approved: '' }
				});
				for (const task of this.tasks(runId).filter((x) => ACTIVE.includes(x.status))) {
					const worker = this.deps.store.session(task.sessionId)!;
					// A turn that waits for your decision stays until you make it.
					if (writesByRole(run, worker) && worker.status !== 'waiting_permission') this.pause(task);
				}
				this.propose(this.row(runId), this.deps.store.session(sessionId)!);
			}
			this.deps.store.addEvent({ runId, sessionId, type: 'system', payload: { message: `Permissions set to ${PERMISSION_LABEL[permission]}; applies from the next turn` } });
		});
		void this.schedule(runId);
		return { permission };
	}

	/** The only way past the plan gate. `version` is the plan you actually read. */
	async approve(runId: string, version: number, permission?: Exclude<PermissionMode, 'plan'>) {
		const found = this.row(runId);
		const next = permission ?? controlOf(found)?.after ?? 'edit';
		const lead = this.leadSession(found);
		if (next === 'auto' && lead) {
			const cli = await this.deps.machines.cli(lead.machineId, lead.provider as RoleSpec['provider']);
			if (!cli.capabilities.permissionModes?.includes('auto')) throw fail(`${lead.provider} does not support Auto`, 409);
		}
		await this.locked(runId, async () => {
			const run = this.row(runId);
			const control = controlOf(run);
			if (TERMINAL_STATUSES.includes(run.status) || control?.gate !== 'approval') throw fail('There is no plan waiting for approval', 409);
			if (control.version !== version) throw fail('The plan changed. Review the new version before approving.', 409);
			if (this.planningTasks(run).some((x) => !TERMINAL_STATUSES.includes(x.status))) throw fail('The lead is still revising the plan', 409);
			const session = this.leadSession(run)!;
			this.setRolePermission(run, session, next);
			this.deps.changes.patch(runId, { activeSince: Date.now(), control: { ...control, gate: null, started: true, approved: control.plan } });
			this.updateRun(runId, { status: 'running' });
			this.deps.store.updateSession(session.id, { status: 'completed', activity: 'Plan approved' });
			this.deps.store.addEvent({ runId, sessionId: session.id, type: 'system', payload: { message: `You approved plan version ${version}` } });
			if (control.started) return;
			try {
				await this.applyStep(runId, firstStep(this.row(runId).definition));
			} catch (error) {
				this.finishRun(runId, 'failed', { blocker: (error as Error).message });
			}
		});
		this.watchBudgets();
		void this.schedule(runId);
		return this.get(runId);
	}

	/** Drops a plan that was requested in the middle of a run and carries on. */
	async resumeWithoutPlan(runId: string) {
		await this.locked(runId, () => {
			const run = this.row(runId);
			const control = controlOf(run);
			if (TERMINAL_STATUSES.includes(run.status) || !control?.gate || !control.started) throw fail('There is no paused work to resume', 409);
			for (const task of this.planningTasks(run).filter((x) => !TERMINAL_STATUSES.includes(x.status))) {
				this.updateTask(task.id, { status: 'interrupted', error: 'Resumed without a new plan' });
				void this.deps.runner.stop(task.sessionId, 'terminate').catch(() => {});
			}
			this.setRolePermission(run, this.leadSession(run)!, control.after);
			this.deps.changes.patch(runId, { activeSince: Date.now(), control: { ...control, gate: null } });
			this.updateRun(runId, { status: 'running' });
			this.deps.store.addEvent({ runId, type: 'system', payload: { message: 'Resumed without a new plan' } });
		});
		this.watchBudgets();
		void this.schedule(runId);
		return this.get(runId);
	}

	// Changes ------------------------------------------------------------------

	/** Copies reviewed changes into your checkout; never while they are being rebuilt. */
	apply(runId: string, reviewedAt?: number) {
		return this.locked(runId, () => this.deps.changes.apply(runId, this.project(this.row(runId).projectId), reviewedAt));
	}

	/** Deletes the run's own worktrees once no agent is working in them. */
	cleanup(runId: string) {
		return this.locked(runId, async () => {
			if (this.sessions(runId).some((s) => this.deps.runner.isBusy(s.id))) throw fail('An agent is still working. Stop it first.', 409);
			await this.deps.changes.cleanup(runId, this.project(this.row(runId).projectId));
		});
	}

	private async applyStep(runId: string, step: Step): Promise<void> {
		const run = this.row(runId);
		if (step.type === 'complete') return this.finishRun(runId, 'completed', { answer: step.answer });
		if (step.type === 'fail') return this.finishRun(runId, 'failed', { blocker: step.blocker });
		const project = this.project(run.projectId);
		const prepared: { spec: TaskSpec; session: SessionRow }[] = [];
		for (const spec of step.tasks) prepared.push({ spec, session: await this.session(run, project, spec.role) });
		this.updateRun(runId, { stage: step.stage, round: step.round, status: step.stage === 'review' || step.stage === 'verify' ? 'reviewing' : 'running' });
		for (const { spec, session } of prepared) {
			this.insertTask(run, { ...spec, round: step.round, sessionId: session.id, key: `${spec.kind}:${spec.role.id}:${step.round}` });
		}
		// Parents of the new work are shown as waiting for it.
		const busy = new Set(prepared.map((p) => p.session.id));
		for (const { session } of prepared) {
			let parent = session.parentId ? this.deps.store.session(session.parentId) : undefined;
			while (parent && !busy.has(parent.id)) {
				this.deps.store.updateSession(parent.id, { status: 'waiting_children', activity: `Waiting for ${step.stage}` });
				parent = parent.parentId ? this.deps.store.session(parent.parentId) : undefined;
			}
		}
	}

	// Scheduling -------------------------------------------------------------

	/** Serialises all changes to one run, so two callers cannot plan the same work. */
	private locked<T>(runId: string, work: () => T | Promise<T>): Promise<T> {
		const next = (this.queues.get(runId) ?? Promise.resolve()).then(work);
		this.queues.set(
			runId,
			next.then(
				() => undefined,
				() => undefined
			)
		);
		return next;
	}

	schedule(runId: string): Promise<void> {
		return this.locked(runId, () => (this.stopped || !this.deps.store.open ? undefined : this.advance(runId))).catch((error: Error) => {
			if (this.stopped || !this.deps.store.open) return;
			this.finishRun(runId, 'failed', { blocker: error.message });
		});
	}

	private async advance(runId: string): Promise<void> {
		for (;;) {
			// Read before anything is decided, so that the rest happens without interruption.
			await this.deps.governor.refresh();
			if (this.stopped || !this.deps.store.open) return;
			let run = this.row(runId);
			if (run.stage === 'manual') return;
			const over = TERMINAL_STATUSES.includes(run.status);
			const gate = over ? null : (controlOf(run)?.gate ?? null);
			this.queueMessages(run, Boolean(gate));
			let tasks = this.tasks(runId);

			for (const parent of tasks.filter((x) => x.status === 'waiting_children')) {
				const children = tasks.filter((x) => x.parentTaskId === parent.id);
				if (children.every((x) => TERMINAL_STATUSES.includes(x.status))) {
					this.updateTask(parent.id, { status: 'queued', result: { ...parent.result, childrenDone: true } });
				}
			}
			tasks = this.tasks(runId);

			const writer = (task: TaskRow) => {
				const session = this.deps.store.session(task.sessionId)!;
				return session.roleKind === 'implementer' || task.kind === 'solo';
			};
			// Time spent waiting for your approval is not charged to the run.
			if (!over && gate !== 'approval' && tasks.some((x) => x.status === 'queued')) {
				// Checked before starting more work, however quickly the last turn ended.
				const exhausted = this.budgetBlocker(run);
				if (exhausted) return this.finishRun(runId, 'failed', { blocker: exhausted });
			}
			const sharedFolder = this.deps.changes.state(runId).mode !== 'worktree';
			const running = tasks.filter((x) => ACTIVE.includes(x.status));
			let slots = run.definition.policies.maxConcurrency - running.length;
			let started = running.length;
			let waits = false;
			let writing = running.some(writer);
			const busy = new Set(running.map((x) => x.sessionId));
			const allowed = gate ? new Set(this.planningTasks(run).map((x) => x.id)) : null;
			for (const task of tasks.filter((x) => x.status === 'queued' && (!over || x.kind === 'message') && (!allowed || allowed.has(x.id)))) {
				if (slots <= 0) break;
				if (this.waitsForRetry(task)) continue;
				// A session runs one turn at a time, and writers never share a folder concurrently.
				if (busy.has(task.sessionId) || this.deps.runner.isBusy(task.sessionId)) continue;
				if (sharedFolder && writer(task) && writing) continue;
				if (!this.reserve(run, task)) {
					waits = true;
					continue;
				}
				started++;
				busy.add(task.sessionId);
				writing ||= writer(task);
				slots--;
				void this.dispatch(task.id);
			}
			if (!over) this.holdClock(runId, waits && !started);

			if (over) return;
			if (gate) return this.holdAtGate(runId);
			tasks = this.tasks(runId);
			if (tasks.some((x) => !TERMINAL_STATUSES.includes(x.status) && x.kind !== 'message')) {
				this.refreshStatus(runId);
				return;
			}

			run = this.row(runId);
			const stageTasks = tasks.filter((x) => x.round === run.round && stageOf(x.kind) === run.stage);
			const broken = stageTasks.filter((x) => x.status !== 'completed');
			if (broken.length) {
				const interrupted = broken.every((x) => x.status === 'interrupted');
				return this.finishRun(runId, interrupted ? 'interrupted' : 'failed', {
					blocker: broken.map((x) => `${x.title}: ${x.error ?? x.status}`).join(' | ')
				});
			}
			if (!stageTasks.length) return;

			const delegatedPlan = run.stage === 'plan' && tasks.some((x) => x.kind === 'spawned');
			if (run.stage === 'implement' || run.stage === 'solo' || delegatedPlan) {
				if (this.deps.changes.evidence(runId, run.round)?.status !== 'done') {
					const root = this.sessions(runId)[0];
					const request = { runId, projectId: run.projectId, machineId: this.project(run.projectId).machineId, title: `Checks of ${run.title}` };
					const heavy = run.definition.policies.checkCommands.length > 0;
					const verdict = heavy ? this.deps.governor.admit(request) : { ok: true as const };
					if (!verdict.ok) {
						this.hold(`checks:${runId}`, runId, verdict.reason);
						if (root) this.showWaiting(root.id, verdict.reason);
						return this.holdClock(runId, true);
					}
					this.held.delete(`checks:${runId}`);
					this.holdClock(runId, false);
					if (root) this.deps.store.updateSession(root.id, { status: 'reviewing', activity: 'Collecting changes and running checks' });
					const collect = () => this.deps.changes.collect(runId, run.round, this.project(run.projectId), run.definition);
					await (heavy ? this.deps.governor.check(request, collect) : collect());
					if (this.stopped || TERMINAL_STATUSES.includes(this.row(runId).status)) return;
				}
			}
			const { stage, results } = this.results(this.row(runId), stageTasks);
			await this.applyStep(runId, nextStep(run.definition, stage, run.round, results));
			// A finished run loops once more so that waiting follow-up messages are delivered.
		}
	}

	// Room on the computer -----------------------------------------------------

	/** Checks the limits and marks the task as running in one transaction; that mark is the reservation. */
	private reserve(run: RunRow, task: TaskRow): boolean {
		const session = this.deps.store.session(task.sessionId)!;
		const request: JobRequest = { runId: run.id, projectId: run.projectId, machineId: session.machineId, title: `${session.name}: ${task.title}` };
		const verdict = this.db.$client
			.transaction(() => {
				const answer = this.deps.governor.admit(request);
				if (answer.ok) this.updateTask(task.id, { status: 'running' });
				return answer;
			})
			.immediate();
		if (verdict.ok) {
			this.held.delete(task.id);
			return true;
		}
		this.hold(task.id, run.id, verdict.reason);
		this.showWaiting(session.id, verdict.reason);
		return false;
	}

	private hold(key: string, runId: string, reason: string) {
		this.held.set(key, { runId, reason });
		this.deps.governor.watch();
	}

	private showWaiting(sessionId: string, reason: string) {
		const activity = `Waiting for room: ${reason}`;
		if (this.deps.store.session(sessionId)?.activity !== redact(activity).slice(0, 300)) this.deps.store.updateSession(sessionId, { activity });
	}

	/** Time in which a run could not do anything is not charged to its budget. */
	private holdClock(runId: string, waiting: boolean) {
		const state = this.deps.changes.state(runId);
		if (waiting && !state.heldSince) this.deps.changes.patch(runId, { heldSince: Date.now() });
		if (waiting || !state.heldSince) return;
		const since = state.activeSince ?? this.row(runId).createdAt;
		this.deps.changes.patch(runId, { heldSince: null, activeSince: since + Date.now() - Math.max(since, state.heldSince) });
	}

	/** Looks again at everything that waits for room. */
	wakeHeld() {
		const runs = new Set([...this.held.values()].map((x) => x.runId));
		this.held.clear();
		if (this.stopped || !this.deps.store.open) return;
		for (const id of runs) void this.schedule(id);
	}

	waitingForRoom() {
		const waiting = new Map([...this.held.values()].map((x) => [x.runId, x.reason]));
		return [...waiting].map(([runId, reason]) => ({ runId, title: this.row(runId).title, reason }));
	}

	/** Stops the newest local agent when the computer is in trouble. Its step continues later. */
	private shed() {
		const reason = this.deps.governor.shedReason();
		if (!reason) return;
		const open = (x: TaskRow) => !TERMINAL_STATUSES.includes(x.status);
		const task = this.db.select().from(t.tasks).where(inArray(t.tasks.status, ACTIVE)).orderBy(desc(t.tasks.updatedAt)).all().find((x) => {
			const session = this.deps.store.session(x.sessionId)!;
			return (
				this.deps.machines.get(session.machineId).kind === 'local' && session.status === 'running' && this.deps.runner.isBusy(session.id) &&
				!x.result?.stopped && !x.result?.steered && !x.result?.paused && !x.result?.shed && !this.tasks(x.runId).some((c) => c.parentTaskId === x.id && open(c))
			);
		});
		if (!task) return;
		const session = this.deps.store.session(task.sessionId)!;
		this.updateTask(task.id, { result: { ...task.result, shed: reason } });
		const message = `${session.name} was stopped to protect the server: ${reason}`;
		this.deps.governor.shed(message, { runId: task.runId, projectId: this.row(task.runId).projectId });
		this.deps.store.addEvent({ runId: task.runId, sessionId: session.id, type: 'system', payload: { resource: 'pressure', message } });
		void this.deps.runner.stop(session.id, 'terminate').catch(() => {});
	}

	/** True while a retry is paused; the run is looked at again when the pause ends. */
	private waitsForRetry(task: TaskRow): boolean {
		const wait = Number((task.result as Record<string, unknown> | null)?.retryAt ?? 0) - Date.now();
		if (wait <= 0) return false;
		if (!this.retryTimers.has(task.id)) {
			this.retryTimers.add(task.id);
			setTimeout(() => {
				this.retryTimers.delete(task.id);
				void this.schedule(task.runId);
			}, wait).unref();
		}
		return true;
	}

	private results(run: RunRow, stageTasks: TaskRow[]): { stage: Stage; results: StageResults } {
		const all = this.tasks(run.id);
		const output = stageTasks.at(-1)?.result as Record<string, any> | null;
		const results: StageResults = {
			problems: this.deps.changes.evidence(run.id, run.round)?.problems ?? [],
			activeWorkers: [...new Set(all.filter((x) => x.kind === 'implement').map((x) => this.deps.store.session(x.sessionId)!.roleId))]
		};
		let stage = run.stage as Stage;
		if (stage === 'plan') {
			results.assignments = (output?.assignments ?? []) as Assignment[];
			// A planner may have delegated through MCP instead of returning assignments.
			if (!results.assignments.length && all.some((x) => x.kind === 'spawned')) stage = 'implement';
		}
		if (stage === 'review' || stage === 'verify') {
			results.approved = output?.verdict === 'approved' || output?.verdict === 'verified';
			results.corrections = output?.corrections ?? [];
			results.answer = output?.answer || output?.summary;
		}
		if (stage === 'solo') results.answer = String(output?.text ?? '');
		return { stage, results };
	}

	/** Messages for an idle agent become a task of their own. */
	private queueMessages(run: RunRow, gated: boolean) {
		const pending = this.db.select().from(t.messages).where(and(eq(t.messages.runId, run.id), eq(t.messages.status, 'queued'))).all();
		for (const message of pending) {
			const tasks = this.tasks(run.id);
			// Held work must not keep the lead from answering while you discuss its plan.
			const lead = gated && this.leadSession(run)?.id === message.sessionId;
			const open = tasks.some((x) => x.sessionId === message.sessionId && !TERMINAL_STATUSES.includes(x.status) && (!lead || PLANNING.includes(x.kind)));
			// Stop holds what was already waiting until the agent is given another turn.
			if (tasks.some((x) => x.sessionId === message.sessionId && x.status === 'interrupted' && Number(x.result?.stopped ?? 0) >= message.createdAt)) continue;
			if (tasks.some((x) => x.key === `message:${message.id}` && TERMINAL_STATUSES.includes(x.status))) {
				// It was already attempted once; it is not repeated on its own.
				this.db.update(t.messages).set({ status: 'delivered', deliveredAt: Date.now() }).where(eq(t.messages.id, message.id)).run();
			} else if (!open) {
				this.insertTask(run, { kind: 'message', round: run.round, sessionId: message.sessionId, title: 'Follow-up message', instructions: '', key: `message:${message.id}` });
			}
		}
	}

	private refreshStatus(runId: string) {
		const run = this.row(runId);
		const asking = this.sessions(runId).some((s) => s.status === 'waiting_permission');
		const status: Status = asking ? 'waiting_permission' : run.stage === 'review' || run.stage === 'verify' ? 'reviewing' : 'running';
		if (run.status !== status) this.updateRun(runId, { status });
	}

	// Dispatch ---------------------------------------------------------------

	private async dispatch(taskId: string): Promise<void> {
		const task = this.task(taskId)!;
		try {
			const run = this.row(task.runId);
			const session = this.deps.store.session(task.sessionId)!;
			const role = session.role!;
			const prompt = await this.prompt(run, task, session, role);
			if (this.stopped || this.task(taskId)!.status !== 'running') return;

			const token = randomBytes(24).toString('base64url');
			this.db.update(t.sessions).set({ mcpTokenHash: sha256(token) }).where(eq(t.sessions.id, session.id)).run();
			const local = this.deps.machines.get(session.machineId).kind === 'local';
			const mcp = this.mcpUrl && local ? { url: this.mcpUrl, token } : null;
			const writes = writesByRole(run, session);
			const state = this.deps.changes.state(run.id);
			const sameMachine = this.deps.machines.get(session.machineId).id === this.project(run.projectId).machineId;
			this.deps.runner.start({
				sessionId: session.id,
				taskId,
				prompt,
				// Read again: the permissions may have changed while the prompt was built.
				access: this.accessFor(this.row(run.id), this.deps.store.session(session.id)!),
				mcp,
				addDirs: !writes && sameMachine && state.integration ? [state.integration] : []
			});
		} catch (error) {
			this.updateTask(taskId, { status: 'failed', error: redact((error as Error).message) });
			this.deps.store.updateSession(task.sessionId, { status: 'failed', activity: (error as Error).message });
			void this.schedule(task.runId);
		}
	}

	private accessFor(run: RunRow, session: SessionRow): Access {
		if (isGated(run)) return 'plan';
		const writes = writesByRole(run, session) && run.definition.policies.workerAccess === 'edit';
		if (!isLead(run, session)) return writes ? 'auto' : 'review-auto';
		if (run.definition.team.mode === 'team' && session.role?.permission === 'auto') return 'coordinate-auto';
		if (!writes) return 'read-only';
		const permission = session.role?.permission;
		return permission === 'plan' ? 'read-only' : permission === 'auto' ? 'auto' : 'edit';
	}

	private async prompt(run: RunRow, task: TaskRow, session: SessionRow, role: RoleSpec): Promise<string> {
		const result = (task.result ?? {}) as Record<string, any>;
		if (result.repair && session.nativeSessionId) return REPAIR(task.kind, role.id, task.round);
		// A repeated attempt gets the messages of the attempt that was cut off as well.
		const earlier = (result.messageIds as string[] | undefined) ?? [];
		const messages = this.db
			.select()
			.from(t.messages)
			.where(and(eq(t.messages.sessionId, session.id), or(eq(t.messages.status, 'queued'), inArray(t.messages.id, earlier))))
			.orderBy(asc(t.messages.createdAt), asc(sql`rowid`))
			.all();
		if (messages.length) {
			const ids = messages.map((m) => m.id);
			this.db.update(t.messages).set({ status: 'delivered', deliveredAt: Date.now() }).where(inArray(t.messages.id, ids)).run();
			this.updateTask(task.id, { result: { ...task.result, messageIds: ids } });
		}

		const tasks = this.tasks(run.id);
		const project = this.project(run.projectId);
		const { team, policies } = run.definition;
		const state = this.deps.changes.state(run.id);
		const skills = await this.deps.skills.forSession({
			sessionId: session.id,
			machineId: session.machineId,
			provider: role.provider,
			roleId: role.id.split('.')[0],
			roleSkills: [...role.skills, ...this.deps.skills.mentioned(session.id, messages.filter(m => m.sender === 'you').map(m => m.content))],
			projectId: run.projectId,
			workflowId: run.workflowId
		});
		const intake = tasks.find((x) => x.kind === 'intake' && x.status === 'completed')?.result;
		const judging = task.kind === 'review' || task.kind === 'verify';
		const handoffs = this.db.select().from(t.handoffs).where(eq(t.handoffs.runId, run.id)).orderBy(asc(t.handoffs.createdAt)).all();
		const nameOf = (id: string) => this.deps.store.session(id)?.roleId ?? id;
		// A replacement session has no memory of its own, so it gets the saved reports.
		const fresh = Boolean(result.fellBack);

		const childResults = result.childrenDone
			? tasks
					.filter((x) => x.parentTaskId === task.id)
					.map((x) => `### ${x.title} (${x.status})\n${x.error ?? clip(JSON.stringify(x.result), 4000)}`)
					.join('\n\n')
			: '';

		let memory = '';
		if (this.deps.store.setting('memoryInPrompts', true)) {
			const sections = this.deps.store.memory(run.projectId);
			memory = clip(
				(['overview', 'architecture', 'decisions', 'pending', 'issues'] as const)
					.filter((s) => sections[s])
					.map((s) => `### ${s}\n${sections[s].slice(-1200)}`)
					.join('\n'),
				4000
			);
		}

		const latest = this.row(run.id);
		const planning = isGated(latest);
		return redact(
			buildPrompt({
				definition: run.definition,
				role,
				kind: task.kind,
				round: task.round,
				request: task.kind === 'spawned' ? '' : run.prompt,
				attachments: run.attachments,
				title: task.title,
				cutOff: String(result.cutOff ?? ''),
				instructions: task.instructions,
				files: (result.files as string[]) ?? [],
				skills,
				memory: session.nativeSessionId ? '' : memory,
				intake: intake
					? [...((intake.requirements as string[]) ?? []), ...((intake.acceptance_criteria as string[]) ?? [])].map((x) => `- ${x}`).join('\n')
					: '',
				handoffs:
					judging || fresh
						? handoffs.map((h) => `### ${nameOf(h.fromSessionId)}\n${clip(JSON.stringify(h.payload), 3000)}`).join('\n\n')
						: '',
				evidence: judging ? this.evidenceText(run, policies.contextSharing === 'summary+diff') : '',
				changesAt: judging && state.integration ? state.integration : null,
				messages: messages.map((m) => m.content),
				childResults,
				planning,
				approvedPlan: planning || task.kind === 'spawned' ? '' : (controlOf(latest)?.approved ?? ''),
				canSpawn: !planning && team.mode !== 'manual' && ['intake', 'plan', 'solo'].includes(task.kind) && Boolean(this.mcpUrl) && team.workers.length > 0 && project.machineId === session.machineId
			})
		);
	}

	private evidenceText(run: RunRow, includeDiff: boolean): string {
		const evidence: Evidence | undefined = this.deps.changes.evidence(run.id, run.round);
		const commands = this.deps.store
			.events({ runId: run.id, limit: 100_000 })
			.filter((e) => e.type === 'tool' && e.payload.command && e.payload.status !== 'started')
			.slice(-40)
			.map((e) => {
				const who = this.deps.store.session(e.sessionId!)?.roleId;
				return `- [${who}] ${clip(String(e.payload.command), 300)} → exit ${e.payload.exitCode ?? 'unknown'}`;
			});
		return [
			`Changed files: ${evidence?.files.join(', ') || 'none detected'}`,
			commands.length ? `Commands the agents actually ran:\n${commands.join('\n')}` : 'No command executions were observed.',
			evidence?.checks.length
				? `Verification commands run by the application:\n${evidence.checks.map((c) => `- ${c.command} → exit ${c.exitCode}\n${clip(c.output, 1500)}`).join('\n')}`
				: 'No verification commands are configured.',
			evidence?.problems.length ? `PROBLEMS (must be fixed before approval):\n${evidence.problems.join('\n')}` : '',
			includeDiff && evidence?.diff ? `Diff:\n\`\`\`diff\n${clip(evidence.diff, 60_000)}\n\`\`\`` : ''
		]
			.filter(Boolean)
			.join('\n\n');
	}

	// Results ----------------------------------------------------------------

	private async turnFinished(outcome: TurnOutcome): Promise<void> {
		if (this.stopped) return;
		const lostPermission = this.closePermissions(outcome);
		const stranded = this.stranded.delete(outcome.sessionId);
		if (!outcome.taskId) return;
		const task = this.task(outcome.taskId);
		if (!task || !ACTIVE.includes(task.status)) return;
		const session = this.deps.store.session(task.sessionId)!;
		const previous = (task.result ?? {}) as Record<string, any>;
		const done = () => this.schedule(task.runId);

		// Your Stop wins over every automatic repeat below.
		if (previous.stopped) {
			this.updateTask(task.id, { status: 'interrupted', error: 'Stopped by you' });
			this.deps.store.updateSession(session.id, { status: 'interrupted', activity: 'Stopped by you' });
			return done();
		}
		if (previous.steered) {
			delete previous.steered;
			delete previous.paused;
			previous.repair = false;
			const next = { ...task, result: previous };
			if (outcome.missingSession && !previous.fellBack) this.replaceSession(session, next);
			else this.repeat(next, session, 'You interrupted it to add a message. Take the message into account and continue.', { retryAt: 0 });
			return done();
		}
		if (previous.paused) {
			delete previous.paused;
			if (!outcome.ok) {
				this.repeat({ ...task, result: previous }, session, 'It was paused when you changed the permissions.', {});
				return done();
			}
		}
		if (previous.shed) {
			const reason = String(previous.shed);
			delete previous.shed;
			if (!outcome.ok) {
				const sheds = Number(previous.sheds ?? 0) + 1;
				if (sheds > this.deps.governor.settings.maxSheds) {
					const error = `Stopped ${sheds} times to protect the server (${reason}). Resume it when the server is less busy.`;
					this.updateTask(task.id, { status: 'interrupted', error, result: { ...previous, sheds } });
					this.deps.store.updateSession(session.id, { status: 'interrupted', activity: error });
					return done();
				}
				const wait = this.deps.governor.backoff(sheds);
				this.repeat({ ...task, result: previous }, session, `It was stopped because the server was short of resources: ${reason}.`, { sheds, retryAt: Date.now() + wait });
				this.deps.store.updateSession(session.id, { activity: `Stopped to protect the server; continues in ${Math.ceil(wait / 1000)}s` });
				return done();
			}
		}
		if (outcome.missingSession && !previous.fellBack) {
			this.replaceSession(session, task);
			return done();
		}
		if (lostPermission && (stranded || !outcome.interrupted)) {
			this.repeat(task, session, `The application restarted while you were waiting for permission to use ${lostPermission}. It was not denied: ask again if you still need it.`, {});
			return done();
		}
		const retries = Number(previous.retries ?? 0);
		if (!outcome.ok && !outcome.interrupted && retries < this.retryDelays.length && isTemporary(outcome.error ?? '')) {
			const wait = this.retryDelays[retries];
			this.repeat(task, session, `It stopped on a temporary error: ${clip(outcome.error ?? '', 300)}`, { retries: retries + 1, retryAt: Date.now() + wait });
			this.deps.store.updateSession(session.id, { activity: `Temporary problem; retry ${retries + 1} of ${this.retryDelays.length} in ${Math.ceil(wait / 1000)}s` });
			return done();
		}
		if (!outcome.ok && !outcome.interrupted && (await this.bringHome(task, session, outcome.error ?? ''))) return done();
		if (!outcome.ok) {
			this.updateTask(task.id, { status: outcome.interrupted ? 'interrupted' : 'failed', error: outcome.error });
			return done();
		}

		// This attempt went through, so nothing from it needs to be delivered again.
		for (const key of ['cutOff', 'messageIds', 'retries', 'retryAt']) delete previous[key];
		const children = this.tasks(task.runId).filter((x) => x.parentTaskId === task.id);
		if (children.length && !previous.childrenDone) {
			this.updateTask(task.id, { status: 'waiting_children', result: previous });
			this.deps.store.updateSession(session.id, { status: 'waiting_children', activity: `Waiting for ${children.length} agent(s)` });
			return done();
		}

		const kind = ['implement', 'correct', 'spawned'].includes(task.kind) ? 'handoff' : task.kind;
		let result: Record<string, unknown>;
		if (kind === 'intake' || kind === 'plan' || kind === 'review' || kind === 'verify' || kind === 'handoff') {
			const parsed = parseAs(kind, outcome.text);
			const delegated = kind === 'plan' && children.length > 0;
			if (!parsed && !delegated && (kind === 'plan' || kind === 'review' || kind === 'verify')) {
				if (!previous.repair) {
					this.updateTask(task.id, { status: 'queued', attempt: task.attempt + 1, result: { ...previous, repair: true } });
					return done();
				}
				this.updateTask(task.id, { status: 'failed', error: `The ${session.provider} agent did not return the required ${kind} result` });
				this.deps.store.updateSession(session.id, { status: 'failed', activity: 'Unreadable result' });
				return done();
			}
			result = (parsed as Record<string, unknown>) ?? { status: 'unstructured', summary: clip(outcome.text, 4000) };
		} else result = { text: outcome.text };

		this.updateTask(task.id, { status: 'completed', error: null, result: redactValue(result) });
		if (kind === 'handoff') this.saveHandoff(task, session, result);
		if (kind === 'plan' || kind === 'review' || kind === 'verify') {
			this.deps.store.addEvent({ runId: task.runId, sessionId: session.id, type: kind, payload: result, dedupeKey: `${outcome.turnId}:${kind}` });
		}
		if (PLANNING.includes(task.kind)) this.savePlan(task, session, outcome.text);
		if (task.kind === 'message') await this.remeasure(task.runId, session);
		return done();
	}

	private savePlan(task: TaskRow, session: SessionRow, text: string) {
		const run = this.row(task.runId);
		const control = controlOf(run);
		const plan = redact(text).trim();
		if (!control?.gate || !plan || session.roleId !== run.definition.team.orchestrator.id) return;
		const version = control.version + 1;
		this.deps.changes.patch(run.id, { control: { ...control, gate: 'approval', plan, version } });
		this.deps.store.addEvent({ runId: run.id, sessionId: session.id, type: 'system', payload: { message: `Plan version ${version} is ready for your approval` } });
	}

	/** A follow-up may have changed files after they were measured, so measure again. */
	private async remeasure(runId: string, session: SessionRow) {
		await this.locked(runId, async () => {
			const run = this.row(runId);
			if (isGated(run) || !writesByRole(run, session)) return;
			if (!this.deps.changes.evidence(runId, run.round)) return;
			await this.deps.changes.collect(runId, run.round, this.project(run.projectId), run.definition);
		}).catch((error: Error) => {
			if (this.deps.store.open) this.deps.store.addEvent({ runId, type: 'system', payload: { message: `The changes could not be measured again: ${error.message}` } });
		});
	}

	/** Queues the same step again, telling the agent that part of it may already be done. */
	private repeat(task: TaskRow, session: SessionRow, reason: string, extra: Record<string, unknown>) {
		this.updateTask(task.id, { status: 'queued', error: null, attempt: task.attempt + 1, result: { ...task.result, ...extra, cutOff: redact(reason) } });
		this.deps.store.updateSession(session.id, { status: 'queued', activity: 'Continuing after an interruption' });
		this.deps.store.addEvent({ runId: task.runId, sessionId: session.id, type: 'system', payload: { message: `Trying this step again. ${reason}` } });
	}

	/**
	 * Nobody is waiting once a turn has ended, so its open requests are closed.
	 * Returns the tool whose request was lost in a restart, unless the agent asked again since.
	 */
	private closePermissions(outcome: TurnOutcome): string | null {
		const turn = this.db.select().from(t.turns).where(eq(t.turns.id, outcome.turnId)).get();
		const rows = this.db.select().from(t.permissions).where(eq(t.permissions.sessionId, outcome.sessionId)).orderBy(asc(t.permissions.createdAt), asc(sql`rowid`)).all();
		const last = rows.filter((p) => turn && p.createdAt >= turn.createdAt).at(-1);
		for (const row of rows.filter((p) => p.status === 'pending')) this.expire(row);
		return last?.status === 'expired' ? last.tool : null;
	}

	private saveHandoff(task: TaskRow, session: SessionRow, result: Record<string, unknown>) {
		const payload = redactValue({
			task_id: task.id,
			parent_session: session.parentId,
			worker_session: session.id,
			...result
		});
		const values = { id: newId('h'), runId: task.runId, taskId: task.id, fromSessionId: session.id, toSessionId: session.parentId, payload, createdAt: Date.now() };
		this.db.insert(t.handoffs).values(values).onConflictDoUpdate({ target: t.handoffs.taskId, set: { payload, createdAt: values.createdAt } }).run();
		this.deps.store.addEvent({ runId: task.runId, sessionId: session.id, type: 'handoff', payload, dedupeKey: `${task.id}:handoff:${task.attempt}` });
	}

	/** The provider lost the conversation: start a clearly labelled new one from the handoffs. */
	private replaceSession(session: SessionRow, task: TaskRow, home?: { role: RoleSpec; cwd: string }) {
		this.deps.store.updateSession(session.id, { note: SUPERSEDED, status: 'failed', activity: home ? 'The other computer could not be used' : 'Native conversation is no longer available' });
		const { id: _id, createdAt: _created, mcpTokenHash: _hash, ...copy } = session;
		const next = this.deps.store.createSession({
			...copy,
			...(home ? { role: home.role, machineId: home.role.machineId, cwd: home.cwd } : {}),
			name: `${session.name} (new session)`,
			nativeSessionId: null,
			status: 'queued',
			note: home
				? 'Moved back to this server; the other computer could not start it.'
				: 'New session initialised from the saved handoff; the original conversation was unavailable.',
			activity: 'Queued',
			startedAt: null,
			endedAt: null
		});
		// Your messages follow the work to the new session.
		const earlier = (task.result?.messageIds as string[] | undefined) ?? [];
		this.db
			.update(t.messages)
			.set({ sessionId: next.id })
			.where(and(eq(t.messages.sessionId, session.id), or(eq(t.messages.status, 'queued'), inArray(t.messages.id, earlier))))
			.run();
		this.updateTask(task.id, { sessionId: next.id, status: 'queued', attempt: task.attempt + 1, result: { ...task.result, fellBack: true, repair: false, ...(home ? { retries: 0, retryAt: 0 } : {}) } });
		this.deps.store.addEvent({ runId: task.runId, sessionId: next.id, type: 'system', payload: { message: next.note, replaces: session.id } });
	}

	/** A moved role that never managed to start anywhere else starts here after all. */
	private async bringHome(task: TaskRow, session: SessionRow, error: string): Promise<boolean> {
		const state = this.deps.changes.state(task.runId);
		const role = state.placed?.[session.roleId];
		if (!role || session.machineId === role.machineId) return false;
		// Once a process existed there, it may have done part of the work.
		if (this.db.select().from(t.turns).where(eq(t.turns.sessionId, session.id)).all().some((turn) => turn.pid !== null)) return false;
		const run = this.row(task.runId);
		const { [role.id]: _left, ...workers } = state.workers;
		this.deps.changes.patch(run.id, { workers });
		const edits = writesByRole(run, session) && run.definition.policies.workerAccess === 'edit';
		const cwd = await this.deps.changes.directory(run.id, this.project(run.projectId), role, edits);
		const name = this.deps.machines.get(session.machineId).name;
		this.replaceSession(session, task, { role, cwd });
		const message = `${role.name} could not start on ${name} and returns to this server: ${clip(error, 300)}`;
		this.deps.governor.note('problem', message, { runId: run.id, projectId: run.projectId });
		this.deps.store.addEvent({ runId: run.id, type: 'system', payload: { resource: 'worker', message } });
		return true;
	}

	private finishRun(runId: string, status: Extract<Status, 'completed' | 'failed' | 'interrupted'>, detail: { answer?: string; blocker?: string }) {
		const run = this.row(runId);
		if (TERMINAL_STATUSES.includes(run.status)) return;
		const blocker = detail.blocker ? redact(detail.blocker) : null;
		const followUp = (task: TaskRow) => status === 'completed' && task.kind === 'message';
		for (const task of this.tasks(runId).filter((x) => !TERMINAL_STATUSES.includes(x.status) && !followUp(x))) {
			this.updateTask(task.id, { status: 'interrupted', error: blocker ?? 'The run ended' });
			void this.deps.runner.stop(task.sessionId, 'terminate').catch(() => {});
		}
		const answer = status === 'completed' ? redact(detail.answer ?? '') : this.partial(runId, blocker);
		this.updateRun(runId, { status, finalAnswer: answer, blocker, ...(status === 'completed' ? { stage: 'done' } : {}) });
		for (const session of this.sessions(runId)) {
			if (session.mode !== 'managed' || TERMINAL_STATUSES.includes(session.status)) continue;
			this.deps.store.updateSession(session.id, {
				status: status === 'completed' ? 'completed' : 'interrupted',
				activity: status === 'completed' ? 'Done' : 'Stopped with the run'
			});
		}
		this.expirePermissions(runId);
		this.deps.store.addEvent({ runId, type: 'report', payload: { status, answer, blocker } });
		this.remember(this.row(runId));
	}

	/** What was achieved before a run stopped, so nothing is presented as complete. */
	private partial(runId: string, blocker: string | null): string {
		const handoffs = this.db.select().from(t.handoffs).where(eq(t.handoffs.runId, runId)).all();
		const evidence = this.deps.changes.latestEvidence(runId);
		return [
			`This run did not finish.${blocker ? ` Blocker: ${blocker}` : ''}`,
			handoffs.length
				? `Partial results:\n${handoffs.map((h) => `- ${this.deps.store.session(h.fromSessionId)?.name}: ${String((h.payload as Record<string, unknown>).summary ?? '')}`).join('\n')}`
				: 'No worker reports were received.',
			evidence?.files.length ? `Files changed: ${evidence.files.join(', ')}` : ''
		]
			.filter(Boolean)
			.join('\n\n');
	}

	private remember(run: RunRow) {
		const memory = this.deps.store.memory(run.projectId);
		const stamp = new Date().toISOString().slice(0, 10);
		const append = (section: keyof typeof memory, line: string) => {
			const lines = [...memory[section].split('\n').filter(Boolean), line].slice(-30);
			this.deps.store.setMemory(run.projectId, section, lines.join('\n'));
		};
		const evidence = this.deps.changes.latestEvidence(run.id);
		if (run.status === 'completed') append('completed', `- ${stamp} ${run.title}: ${clip((run.finalAnswer ?? '').replace(/\s+/g, ' '), 240)}`);
		else append('issues', `- ${stamp} ${run.title}: ${clip(run.blocker ?? run.status, 240)}`);
		if (evidence?.files.length) append('files', `- ${run.title}: ${clip(evidence.files.join(', '), 240)}`);
		if (evidence?.checks.length) append('evidence', `- ${run.title}: ${evidence.checks.map((c) => `${c.command} → ${c.exitCode}`).join('; ')}`);
		for (const h of this.db.select().from(t.handoffs).where(eq(t.handoffs.runId, run.id)).all()) {
			const payload = h.payload as { pending?: string[]; decisions?: string[] };
			payload.pending?.forEach((p) => append('pending', `- ${p}`));
			payload.decisions?.forEach((d) => append('decisions', `- ${d}`));
		}
	}

	// Intervention -----------------------------------------------------------

	sendMessage(sessionId: string, content: string, sender = 'you') {
		const session = this.deps.store.session(sessionId);
		if (!session) throw fail('Unknown agent', 404);
		if (session.mode !== 'managed' || !session.runId) throw fail('Type directly into an interactive terminal instead');
		if (!content.trim()) throw fail('Write a message');
		if (this.worktreeRemoved(session)) throw fail('This agent’s worktree was deleted. Start a new task to continue.', 409);
		const busy = this.deps.runner.isBusy(sessionId);
		const id = newId('msg');
		this.db
			.insert(t.messages)
			.values({ id, runId: session.runId, sessionId, sender, content: redact(content), status: 'queued', createdAt: Date.now() })
			.run();
		this.deps.store.addEvent({ runId: session.runId, sessionId, type: 'instruction', payload: { sender, text: content, messageId: id } });
		void this.schedule(session.runId);
		return { queued: true, messageId: id, delivery: busy ? 'Queued: delivered on this agent’s next turn' : 'Starting a new turn' };
	}

	/** Interrupts only this agent's turn; the same task continues with your message. */
	steer(sessionId: string, content: string) {
		const session = this.deps.store.session(sessionId);
		if (!session) throw fail('Unknown agent', 404);
		if (session.mode !== 'managed' || !session.runId) throw fail('Type directly into an interactive terminal instead');
		const task = this.tasks(session.runId).find((x) => x.sessionId === sessionId && ACTIVE.includes(x.status));
		if (!task || task.result?.stopped || !this.deps.runner.isBusy(sessionId)) throw fail('This agent is not working right now. Send a message instead.', 409);
		const { messageId } = this.sendMessage(sessionId, content);
		this.updateTask(task.id, { result: { ...task.result, steered: true } });
		this.expireFor(session);
		void this.deps.runner.stop(sessionId, 'terminate').catch(() => {});
		return { queued: true, messageId, delivery: 'Interrupting: the same task continues with your message' };
	}

	/** Edits or cancels one of your messages that no agent has received yet. */
	changeQueued(sessionId: string, id: string, change: { content: string } | { cancel: true }) {
		const message = this.db.select().from(t.messages).where(eq(t.messages.id, id)).get();
		if (!message || message.sessionId !== sessionId || message.sender !== 'you') throw fail('Unknown message', 404);
		if (message.status !== 'queued') throw fail('This message was already delivered', 409);
		const cancel = 'cancel' in change;
		if (!cancel && !change.content.trim()) throw fail('Write a message');
		const text = redact(cancel ? message.content : change.content);
		if (cancel) this.db.delete(t.messages).where(eq(t.messages.id, id)).run();
		else this.db.update(t.messages).set({ content: text }).where(eq(t.messages.id, id)).run();

		// The history is corrected for reloads, and a new event tells open screens.
		const payload = { messageId: id, text, ...(cancel ? { cancelled: true } : { edited: true }) };
		const original = this.deps.store
			.events({ runId: message.runId!, limit: 100_000 })
			.find((e) => e.type === 'instruction' && e.payload.messageId === id);
		if (original) this.db.update(t.events).set({ payload: redactValue({ ...original.payload, ...payload }) }).where(eq(t.events.id, original.id)).run();
		this.deps.store.addEvent({ runId: message.runId, sessionId, type: 'instruction-update', payload });
		if (cancel && message.runId) this.dropEmptyFollowUp(message.runId, sessionId, id);
		return { ok: true };
	}

	/** A follow-up turn that has not started and has nothing left to say is removed. */
	private dropEmptyFollowUp(runId: string, sessionId: string, messageId: string) {
		const tasks = this.tasks(runId);
		const task = tasks.find((x) => x.key === `message:${messageId}` && x.status === 'queued' && !x.attempt && !x.result?.messageIds);
		const waiting = this.db.select().from(t.messages).where(and(eq(t.messages.sessionId, sessionId), eq(t.messages.status, 'queued'))).get();
		if (!task || waiting) return;
		this.db.delete(t.tasks).where(eq(t.tasks.id, task.id)).run();
		if (!tasks.some((x) => x.id !== task.id && x.sessionId === sessionId && !TERMINAL_STATUSES.includes(x.status))) {
			this.deps.store.updateSession(sessionId, { status: 'completed', activity: 'Queued message cancelled' });
		}
		this.deps.store.bus.publish({ topic: 'run', id: runId, runId });
		void this.schedule(runId);
	}

	/** Provider conversation IDs cannot be resumed by a different CLI. */
	async switchProvider(sessionId: string, name: string) {
		const provider = PROVIDERS.find(p => p === name);
		if (!provider) throw fail('Unknown provider');
		const found = this.deps.store.session(sessionId);
		if (!found?.runId || !found.role || found.mode !== 'managed') throw fail('Choose a managed agent');
		const runId = found.runId;
		const cli = await this.deps.machines.cli(found.machineId, provider);
		if (!cli.available) throw fail('Install this provider on the selected machine first', 409);
		return this.locked(runId, () => {
			const session = this.deps.store.session(sessionId)!;
			if (session.provider === provider) return { provider };
			if (this.deps.runner.isBusy(sessionId) || this.tasks(runId).some(t => t.sessionId === sessionId && !TERMINAL_STATUSES.includes(t.status))
				|| this.db.select().from(t.messages).where(and(eq(t.messages.sessionId, sessionId), eq(t.messages.status, 'queued'))).get())
				throw fail('Finish or interrupt this agent and clear queued messages before switching', 409);
			const run = this.row(runId);
			const definition = structuredClone(run.definition);
			const role = rolesOf(definition).find(r => r.id === session.roleId);
			if (!role || session.activity === SUPERSEDED) throw fail('Choose the active agent for this role', 409);
			if ((session.role?.permission === 'auto' || (session.roleId === definition.team.orchestrator.id && controlOf(run)?.gate && controlOf(run)?.after === 'auto'))
				&& !cli.capabilities.permissionModes?.includes('auto')) throw fail('This provider does not support Auto. Change the permission mode first.', 409);
			const next = { provider, model: '', reasoning: '' };
			Object.assign(role, next);
			this.updateRun(runId, { definition });
			this.deps.store.updateSession(sessionId, { ...next, role: { ...session.role!, ...next }, nativeSessionId: null, mcpTokenHash: null });
			this.deps.store.addEvent({ runId, sessionId, type: 'system', payload: { message: 'Switched to ' + provider + '. A new provider conversation starts on the next turn.' } });
			return { provider };
		});
	}

	/** Sets the model of one agent from its next turn on. '' is the CLI's default. */
	async setModel(sessionId: string, model: string) {
		const found = this.deps.store.session(sessionId);
		if (!found) throw fail('Unknown agent', 404);
		if (found.mode !== 'managed' || !found.runId || !found.role) throw fail('Choose the model inside the terminal CLI instead');
		const cli = await this.deps.machines.cli(found.machineId, found.provider as RoleSpec['provider']);
		const known = cli.models.find((m) => m.id === model);
		if (model && !known && (cli.modelsListed || (found.provider === 'claude' && !model.startsWith('claude-')) || !/^[A-Za-z0-9][\w.:/[\]-]{0,119}$/.test(model))) {
			throw fail(`Model ${model} is not available for ${found.provider}`);
		}
		// Read again after the wait.
		const session = this.deps.store.session(sessionId)!;
		if (session.provider !== found.provider) throw fail('The provider changed. Select a model again.', 409);
		const keeps = model ? !known?.reasoning || known.reasoning.includes(session.reasoning) : model === session.role!.model;
		const reasoning = keeps ? session.reasoning : '';
		const definition = structuredClone(this.row(session.runId!).definition);
		const role = rolesOf(definition).find((r) => r.id === session.roleId);
		if (role) {
			Object.assign(role, { model, reasoning });
			this.updateRun(session.runId!, { definition });
		}
		this.deps.store.updateSession(sessionId, { model, reasoning, role: { ...session.role!, model, reasoning } });
		this.deps.store.addEvent({ runId: session.runId, sessionId, type: 'system', payload: { message: `Model set to ${model || 'the CLI default'}; applies from the next turn` } });
		return { model, reasoning };
	}

	/** Closes what one agent is asking; its turn is about to end. */
	private expireFor(session: SessionRow) {
		const open = this.permissions().filter((p) => p.sessionId === session.id);
		for (const row of open) this.expire(row);
		if (!open.length) return;
		this.deps.store.updateSession(session.id, { status: 'running', activity: 'Interrupting' });
		if (session.runId && !TERMINAL_STATUSES.includes(this.row(session.runId).status)) this.refreshStatus(session.runId);
	}

	private worktreeRemoved(session: SessionRow): boolean {
		const removed = this.deps.changes.state(session.runId!).removed ?? [];
		return removed.some((path) => session.cwd === path || session.cwd.startsWith(`${path}/`));
	}

	async stopSession(sessionId: string, how: 'interrupt' | 'terminate') {
		const session = this.deps.store.session(sessionId);
		if (!session) throw fail('Unknown agent', 404);
		if (session.mode === 'interactive') {
			return how === 'interrupt' ? this.deps.terminals.interrupt(sessionId) : this.deps.terminals.terminate(sessionId);
		}
		this.stranded.delete(sessionId);
		for (const task of this.db.select().from(t.tasks).where(and(eq(t.tasks.sessionId, sessionId), notInArray(t.tasks.status, TERMINAL_STATUSES))).all()) {
			// A working turn keeps its task until it has exited; the mark prevents any repeat.
			const result = { ...task.result, stopped: Date.now(), steered: false };
			if (ACTIVE.includes(task.status) && this.deps.runner.isBusy(sessionId)) this.updateTask(task.id, { result });
			else this.updateTask(task.id, { result, status: 'interrupted', error: 'Stopped by you' });
		}
		this.expireFor(session);
		if (!(await this.deps.runner.stop(sessionId, how))) {
			this.deps.store.updateSession(sessionId, { status: 'interrupted', activity: 'Stopped by you' });
		}
		if (session.runId) void this.schedule(session.runId);
	}

	cancel(runId: string) {
		const run = this.row(runId);
		if (run.stage === 'manual') {
			for (const session of this.sessions(runId)) void this.deps.terminals.terminate(session.id).catch(() => {});
		}
		this.finishRun(runId, 'interrupted', { blocker: 'Stopped by you' });
	}

	/** An explicit retry of failed or interrupted work. Nothing is repeated automatically. */
	async resume(runId: string) {
		const run = this.row(runId);
		if (!TERMINAL_STATUSES.includes(run.status) || run.status === 'completed') throw fail('Only a stopped run can be resumed', 409);
		if (this.deps.changes.state(runId).cleanedAt) throw fail('The worktrees of this run were deleted. Start a new task to continue.', 409);
		const broken = this.tasks(runId).filter((x) => x.status === 'failed' || x.status === 'interrupted');
		const definition = structuredClone(run.definition);
		// An explicit resume after the correction budget ran out grants one more round.
		if (run.blocker?.startsWith('The correction budget')) definition.policies.maxCorrectionRounds += 1;
		for (const task of broken) {
			if (task.kind === 'message') continue;
			this.updateTask(task.id, { status: 'queued', attempt: task.attempt + 1, error: null, result: { ...task.result, repair: false, retries: 0, retryAt: 0, sheds: 0, stopped: 0, steered: false } });
			this.deps.store.updateSession(task.sessionId, { status: 'queued', activity: 'Queued for retry' });
		}
		this.updateRun(runId, {
			status: 'running',
			blocker: null,
			finalAnswer: null,
			definition,
			workspaceState: { ...run.workspaceState, activeSince: Date.now(), heldSince: null }
		});
		this.deps.store.addEvent({ runId, type: 'system', payload: { message: 'Resumed by you' } });
		this.watchBudgets();
		await this.schedule(runId);
		return this.get(runId);
	}

	// Delegation requested by an agent (MCP) ----------------------------------

	private checkSpawn(caller: SessionRow, roleId: string) {
		const run = this.row(caller.runId!);
		const { team, policies } = run.definition;
		if (caller.roleKind !== 'orchestrator' && caller.roleKind !== 'planner') throw fail('Only the orchestrator or planner may start agents', 403);
		if (TERMINAL_STATUSES.includes(run.status)) throw fail('This run has ended', 409);
		if (isGated(run)) throw fail('The plan is not approved yet; agents cannot be started', 403);
		const role = team.workers.find((w) => w.id === roleId) ?? (team.reviewer?.id === roleId ? team.reviewer : undefined);
		if (!role) throw fail(`Unknown role. Available: ${team.workers.map((w) => w.id).join(', ')}`);
		if (caller.depth + 1 > policies.maxDepth) throw fail(`Delegation depth limit of ${policies.maxDepth} reached`, 403);
		const all = this.sessions(run.id);
		if (all.filter((s) => s.note !== SUPERSEDED).length >= policies.maxAgents) throw fail(`Agent limit of ${policies.maxAgents} reached`, 403);
		const parentTask = this.tasks(run.id).find((x) => x.sessionId === caller.id && ACTIVE.includes(x.status));
		if (!parentTask) throw fail('There is no active task to attach this agent to', 409);
		const number = all.filter((s) => s.roleId.startsWith(`${role.id}.`)).length + 1;
		return { run, role: { ...role, id: `${role.id}.s${number}`, name: `${role.name} ${number + 1}` }, parentTask };
	}

	async spawnAgent(caller: SessionRow, input: { roleId: string; title: string; instructions: string }) {
		const spawned = await this.locked(caller.runId!, () => this.createSpawned(caller, input));
		void this.schedule(caller.runId!);
		return spawned;
	}

	private async createSpawned(caller: SessionRow, input: { roleId: string; title: string; instructions: string }) {
		const { run, role, parentTask } = this.checkSpawn(caller, input.roleId);
		const session = await this.session(run, this.project(run.projectId), role, caller);
		const task = this.insertTask(run, {
			kind: 'spawned',
			round: run.round,
			sessionId: session.id,
			title: redact(input.title),
			instructions: redact(input.instructions),
			key: `spawned:${role.id}`,
			parentTaskId: parentTask.id
		});
		return { task_id: task.id, agent_id: session.id };
	}

	// Permission requests ------------------------------------------------------

	requestPermission(session: SessionRow, tool: string, input: unknown): Promise<boolean> {
		const id = newId('perm');
		const held = this.heldBack(session.id);
		const now = Date.now();
		this.db
			.insert(t.permissions)
			.values({ id, runId: session.runId, sessionId: session.id, tool, input: redactValue(input), status: held ? 'denied' : 'pending', createdAt: now, resolvedAt: held ? now : null })
			.run();
		if (held) {
			this.deps.store.addEvent({ runId: session.runId, sessionId: session.id, type: 'system', payload: { message: `Refused ${tool}: this agent is in Plan mode` } });
			this.deps.store.bus.publish({ topic: 'permission', id, runId: session.runId });
			return Promise.resolve(false);
		}
		this.deps.store.updateSession(session.id, { status: 'waiting_permission', activity: `Permission requested: ${tool}` });
		this.deps.store.addEvent({ runId: session.runId, sessionId: session.id, type: 'permission', payload: { id, tool, input } });
		this.deps.store.bus.publish({ topic: 'permission', id, runId: session.runId });
		if (session.runId) this.refreshStatus(session.runId);
		return new Promise((resolve) => this.waiting.set(id, resolve));
	}

	permissions() {
		return this.db.select().from(t.permissions).where(eq(t.permissions.status, 'pending')).orderBy(asc(t.permissions.createdAt)).all();
	}

	/** True while this agent may not be granted anything that changes state. */
	private heldBack(sessionId: string): boolean {
		const session = this.deps.store.session(sessionId);
		if (!session?.runId || session.mode !== 'managed') return false;
		const run = this.row(session.runId);
		return isGated(run) || (isLead(run, session) && session.role?.permission === 'plan');
	}

	decide(id: string, allow: boolean) {
		const row = this.db.select().from(t.permissions).where(eq(t.permissions.id, id)).get();
		if (!row || row.status !== 'pending') throw fail('This request is no longer pending', 409);
		const held = this.heldBack(row.sessionId);
		if (allow && held) throw fail('This agent is in Plan mode. The request stays pending until the plan is approved.', 409);
		const resolve = this.waiting.get(id);
		const status = resolve ? (allow ? 'allowed' : 'denied') : 'expired';
		this.db.update(t.permissions).set({ status, resolvedAt: Date.now() }).where(eq(t.permissions.id, id)).run();
		this.waiting.delete(id);
		this.deps.store.bus.publish({ topic: 'permission', id, runId: row.runId });
		if (!resolve) throw fail('The agent that asked is no longer waiting', 409);
		this.deps.store.updateSession(row.sessionId, { status: 'running', activity: `${row.tool} ${status}` });
		if (row.runId) this.refreshStatus(row.runId);
		resolve(allow);
		if (held && row.runId) {
			// The turn that asked was started with edit access; it continues read-only instead.
			const run = this.row(row.runId);
			const task = this.tasks(run.id).find((x) => x.sessionId === row.sessionId && ACTIVE.includes(x.status));
			if (task && writesByRole(run, this.deps.store.session(row.sessionId)!)) this.pause(task);
		}
		return { status };
	}

	private expirePermissions(runId?: string) {
		for (const row of this.permissions().filter((p) => !runId || p.runId === runId)) {
			this.expire(row);
		}
	}

	private expire(row: { id: string; runId: string | null }) {
		this.db.update(t.permissions).set({ status: 'expired', resolvedAt: Date.now() }).where(eq(t.permissions.id, row.id)).run();
		this.waiting.get(row.id)?.(false);
		this.waiting.delete(row.id);
		this.deps.store.bus.publish({ topic: 'permission', id: row.id, runId: row.runId });
	}

	// Budgets and recovery -------------------------------------------------------

	private activeRuns(): RunRow[] {
		return this.db.select().from(t.runs).where(notInArray(t.runs.status, TERMINAL_STATUSES)).all();
	}

	private watchBudgets() {
		if (this.timer || this.stopped) return;
		this.timer = setInterval(() => this.enforceBudgets(), 500);
		this.timer.unref();
	}

	/** Time since `since` in which the run had an unanswered permission request. */
	private waitedForYou(runId: string, since: number): number {
		let total = 0;
		let counted = since;
		for (const row of this.db.select().from(t.permissions).where(eq(t.permissions.runId, runId)).orderBy(asc(t.permissions.createdAt)).all()) {
			const end = row.resolvedAt ?? Date.now();
			// Requests can overlap; each moment counts once.
			total += Math.max(0, end - Math.max(counted, row.createdAt));
			counted = Math.max(counted, end);
		}
		return total;
	}

	private budgetBlocker(run: RunRow): string | null {
		const { maxRuntimeMinutes, maxTotalTokens } = run.definition.policies;
		const since = Number(run.workspaceState.activeSince ?? run.createdAt);
		const until = Number(run.workspaceState.heldSince ?? Date.now());
		if (until - since - this.waitedForYou(run.id, since) > maxRuntimeMinutes * 60_000) return `The runtime budget of ${maxRuntimeMinutes} minute(s) is used up`;
		if (maxTotalTokens > 0) {
			// Only reported usage can be counted.
			const used = this.db
				.select({ total: sql<number>`coalesce(sum(${t.usageRecords.total}), 0)` })
				.from(t.usageRecords)
				.where(eq(t.usageRecords.runId, run.id))
				.get()!.total;
			if (used > maxTotalTokens) return `The token budget of ${maxTotalTokens} is used up (${used} counted)`;
		}
		return null;
	}

	private enforceBudgets() {
		if (!this.deps.store.open) return;
		const runs = this.activeRuns().filter((r) => r.stage !== 'manual' && controlOf(r)?.gate !== 'approval');
		for (const run of runs) {
			const blocker = this.budgetBlocker(run);
			if (blocker) this.finishRun(run.id, 'failed', { blocker });
		}
		if (!runs.length && this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/**
	 * After a restart: reattach to live jobs, finish bookkeeping that was cut off and
	 * queue only work that never started. Completed side effects are not repeated.
	 */
	recover() {
		const asking = new Set(this.permissions().map((p) => p.sessionId));
		this.expirePermissions();
		for (const row of this.db.select().from(t.evidence).where(eq(t.evidence.status, 'running')).all()) {
			this.db.delete(t.evidence).where(and(eq(t.evidence.runId, row.runId), eq(t.evidence.round, row.round))).run();
			if (!TERMINAL_STATUSES.includes(this.row(row.runId).status)) {
				this.finishRun(row.runId, 'interrupted', { blocker: 'The server stopped while verification was running. Resume to run it again.' });
			}
		}
		const unfinished = this.db.select().from(t.tasks).where(inArray(t.tasks.status, ACTIVE)).all();
		this.deps.runner.recover();
		// An agent does not notice that its request was lost and would wait for up to an hour.
		for (const id of asking) {
			if (!this.deps.runner.isBusy(id)) continue;
			this.stranded.add(id);
			void this.deps.runner.stop(id, 'terminate').catch(() => {});
		}
		for (const task of unfinished) {
			const turn = this.db.select().from(t.turns).where(eq(t.turns.taskId, task.id)).orderBy(desc(t.turns.createdAt), desc(sql`rowid`)).get();
			// A turn that belongs to an earlier attempt does not count as this one.
			// A paused turn is repeated unless it managed to finish first.
			const paused = Boolean(task.result?.paused || task.result?.shed) && turn?.status !== 'completed';
			// Steer and Stop mark a working task, so its newer timestamp does not mean a newer attempt.
			if (turn && (task.result?.steered || task.result?.stopped)) {
				if (turn.status !== 'running') {
					void this.turnFinished({ turnId: turn.id, sessionId: task.sessionId, taskId: task.id, ok: false, text: '', error: null, missingSession: false, interrupted: true });
				}
			} else if (!turn || (paused && turn.status !== 'running') || (!paused && turn.createdAt < task.updatedAt)) {
				this.updateTask(task.id, { status: 'queued', result: task.result?.shed ? { ...task.result, shed: null } : task.result });
			} else if (turn.status === 'completed') {
				const text = this.deps.store
					.events({ sessionId: task.sessionId, limit: 100_000 })
					.filter((e) => e.type === 'message' && this.turnOf(e.id) === turn.id)
					.at(-1)?.payload.text;
				void this.turnFinished({ turnId: turn.id, sessionId: task.sessionId, taskId: task.id, ok: true, text: String(text ?? ''), error: null, missingSession: false, interrupted: false });
			} else if (turn.status === 'failed' || turn.status === 'interrupted') {
				this.updateTask(task.id, { status: turn.status, error: 'The turn ended while the server was stopping' });
			}
		}
		const pendingMessages = this.db.select({ runId: t.messages.runId }).from(t.messages).where(eq(t.messages.status, 'queued')).all();
		const queued = this.db.select({ runId: t.tasks.runId }).from(t.tasks).where(eq(t.tasks.status, 'queued')).all();
		for (const id of new Set([...this.activeRuns().map((r) => r.id), ...queued.map((x) => x.runId), ...pendingMessages.flatMap((m) => m.runId ?? [])])) {
			void this.schedule(id);
		}
		this.watchBudgets();
	}

	private turnOf(eventId: number): string | null {
		return this.db.select({ turnId: t.events.turnId }).from(t.events).where(eq(t.events.id, eventId)).get()?.turnId ?? null;
	}

	shutdown() {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.waiting.clear();
	}
}

export function rolesOf(definition: WorkflowDefinition): RoleSpec[] {
	const { team } = definition;
	if (team.mode === 'solo') return [team.orchestrator];
	if (team.mode === 'manual') return [team.orchestrator, ...team.workers];
	// The fast path gives the whole task to the first worker.
	const workers = team.fastPath ? team.workers.slice(0, 1) : team.workers;
	return [team.orchestrator, team.fastPath ? null : team.planner, ...workers, team.reviewer].filter((r): r is RoleSpec => r !== null);
}
