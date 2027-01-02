// Where each agent works and what actually changed. Workers that could collide get their
// own worktree; their patches are combined on an integration branch for review.

import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Gate, PermissionMode, Project, RoleSpec, WorkflowDefinition, WorkspaceChoice } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import * as git from '../git/service.ts';
import type { Machines } from '../hosts/registry.ts';
import { confine } from '../security/paths.ts';
import { redact } from '../security/redact.ts';
import { newId, type Store } from '../store.ts';

const CHECK_TIMEOUT = 10 * 60_000;
const MAX_STORED_DIFF = 400_000;

export interface WorkerTree {
	machineId: string;
	repo: string;
	path: string;
	cwd: string;
	branch: string;
	base: string;
}

export interface WorkspaceState {
	mode: 'worktree' | 'shared' | 'none';
	repo: string | null;
	/** The project folder relative to the repository root. */
	subdir: string;
	base: string | null;
	head: string | null;
	integration: string | null;
	workers: Record<string, WorkerTree>;
	/** The branch the checkout was on at launch. */
	branch?: string | null;
	/** Set once the run's worktrees were deleted, with their paths. */
	cleanedAt?: number | null;
	removed?: string[];
	/** The integration commit last copied into the user's checkout. */
	applied?: string | null;
	/** Immutable integration revision measured by the current evidence. */
	measured?: { commit: string; round: number; createdAt: number };
	activeSince?: number;
	/** Since when nothing could run because the computer was busy. */
	heldSince?: number | null;
	/** Roles moved to another computer before they started, with their original settings. */
	placed?: Record<string, RoleSpec>;
	control?: PlanControl;
}

/** The plan-approval gate. It lives with the run so it survives restarts. */
export interface PlanControl {
	gate: Gate;
	plan: string;
	version: number;
	/** The lead's mode once the plan is approved. */
	after: Exclude<PermissionMode, 'plan'>;
	/** True once the workflow's first step was queued. */
	started: boolean;
	/** The text the user approved; empty until then. */
	approved: string;
}

export type Evidence = typeof t.evidence.$inferSelect;

export class Changes {
	constructor(
		private store: Store,
		private machines: Machines
	) {}

	state(runId: string): WorkspaceState {
		return this.store.db.select().from(t.runs).where(eq(t.runs.id, runId)).get()!.workspaceState as unknown as WorkspaceState;
	}

	/** Merges into the latest saved state, so work that awaited in between is not lost. */
	patch(runId: string, patch: Partial<WorkspaceState>) {
		const state = { ...this.state(runId), ...patch };
		this.store.db.update(t.runs).set({ workspaceState: state as unknown as Record<string, unknown> }).where(eq(t.runs.id, runId)).run();
		this.store.bus.publish({ topic: 'run', id: runId, runId });
	}

	/** Records the starting point of a run without touching the user's files. */
	async prepare(project: Project, definition: WorkflowDefinition, choice?: WorkspaceChoice): Promise<WorkspaceState> {
		const host = this.machines.host(project.machineId);
		const path = await confine(host, project.path);
		const none: WorkspaceState = { mode: 'none', repo: null, subdir: '', base: null, head: null, integration: null, workers: {} };
		const refuse = (message: string) => Object.assign(new Error(message), { status: 409 });
		const repo = await git.repoRoot(host, path);
		if (!repo) {
			if (await host.stat(posix.join(path, '.git'))) throw refuse('This folder has a .git entry that Git cannot read. Repair the repository first.');
			if (choice === 'worktree') throw refuse('A plain folder has no Git worktrees. Choose the project folder instead.');
			return none;
		}
		const { team, policies } = definition;
		if (team.mode === 'manual' && choice === 'worktree') throw refuse('Manual mode opens terminals in the checkout; it cannot create worktrees.');
		const wanted = choice ?? (policies.isolation === 'shared' ? 'shared' : 'worktree');
		// Nothing is isolated when nothing may write.
		const isolate = wanted === 'worktree' && team.mode !== 'manual' && policies.workerAccess === 'edit';
		return {
			...none,
			mode: isolate ? 'worktree' : 'shared',
			repo,
			subdir: posix.relative(repo, path),
			base: await git.snapshot(host, repo),
			head: await git.headCommit(host, repo),
			branch: await git.currentBranch(host, repo)
		};
	}

	/** The folder a role works in, creating its worktree on first use. */
	async directory(runId: string, project: Project, role: RoleSpec, writes: boolean): Promise<string> {
		const state = this.state(runId);
		const host = this.machines.host(role.machineId);
		const sameMachine = role.machineId === project.machineId;
		const configured = role.cwd || (sameMachine ? project.path : host.machine.defaultCwd);

		if (!writes || state.mode !== 'worktree') {
			if (writes && !sameMachine) {
				throw new Error(`${role.name} runs on another machine, which needs a git project and worktree isolation`);
			}
			return confine(host, configured);
		}
		if (state.workers[role.id]) return state.workers[role.id].cwd;

		let repo = state.repo!;
		let base = state.base!;
		if (!sameMachine) {
			if (!role.cwd) throw new Error(`${role.name} is on another machine: set its working directory to a clone of this repository`);
			const clone = await git.repoRoot(host, await confine(host, role.cwd));
			if (!clone) throw new Error(`${role.cwd} on ${host.machine.name} is not a git repository`);
			const head = await git.headCommit(host, clone);
			if (head !== state.head) {
				throw new Error(`Base revision differs: ${host.machine.name} is at ${head?.slice(0, 10)}, the project at ${state.head?.slice(0, 10)}`);
			}
			const projectHost = this.machines.host(project.machineId);
			if ((await git.diffBetween(projectHost, state.repo!, state.head!, state.base!)).files.length) {
				throw new Error('Commit or stash the project changes first: uncommitted work cannot be shared with another machine');
			}
			repo = clone;
			base = head!;
		}
		const path = posix.join(await host.dataDir(), 'worktrees', runId, role.id);
		const branch = `aw/${runId}/${role.id}`;
		await git.addWorktree(host, repo, path, branch, base);
		const cwd = posix.join(path, state.subdir);
		this.patch(runId, { workers: { ...this.state(runId).workers, [role.id]: { machineId: role.machineId, repo, path, cwd, branch, base } } });
		this.store.db
			.insert(t.worktrees)
			.values({ id: newId('wt'), runId, machineId: role.machineId, repoPath: repo, path, branch, base, createdAt: Date.now() })
			.run();
		return cwd;
	}

	evidence(runId: string, round: number): Evidence | undefined {
		return this.store.db.select().from(t.evidence).where(and(eq(t.evidence.runId, runId), eq(t.evidence.round, round))).get();
	}

	latestEvidence(runId: string): Evidence | undefined {
		return this.store.db
			.select()
			.from(t.evidence)
			.where(and(eq(t.evidence.runId, runId), eq(t.evidence.status, 'done')))
			.all()
			.sort((a, b) => b.round - a.round)[0];
	}

	private async integrate(runId: string, project: Project, problems: string[]) {
		const state = this.state(runId);
		const host = this.machines.host(project.machineId);
		const path = posix.join(await host.dataDir(), 'worktrees', runId, 'integration');
		await git.addWorktree(host, state.repo!, path, `aw/${runId}/integration`, state.base!);
		await git.resetWorktree(host, path, state.base!);
		this.patch(runId, { integration: path });
		const owners = new Map<string, string>();
		const notes: string[] = [];
		for (const [roleId, worker] of Object.entries(state.workers)) {
			const workerHost = this.machines.host(worker.machineId);
			const after = await git.snapshot(workerHost, worker.path);
			const { patch, files } = await git.diffBetween(workerHost, worker.path, worker.base, after);
			for (const file of files) {
				if (owners.has(file)) notes.push(`${roleId} and ${owners.get(file)} both changed ${file}`);
				owners.set(file, roleId);
			}
			const conflict = await git.integratePatch(host, path, patch, roleId);
			if (conflict) problems.push(`${conflict} (worker ${roleId})`);
		}
		const commit = await git.headCommit(host, path);
		if (!commit) throw new Error('Cannot identify the integration commit');
		// Review the same delta Apply will copy, including reversions of earlier edits.
		const { patch, files } = await git.diffBetween(host, path, state.applied ?? state.base!, commit);
		return { commit, patch, files, notes, dir: posix.join(path, state.subdir) };
	}

	/** Measures the round: combined diff, then the configured verification commands. */
	async collect(runId: string, round: number, project: Project, definition: WorkflowDefinition): Promise<Evidence> {
		const row = { runId, round, status: 'running' as const, diff: '', files: [] as string[], checks: [], problems: [] as string[], createdAt: Date.now() };
		this.store.db.insert(t.evidence).values(row).onConflictDoUpdate({ target: [t.evidence.runId, t.evidence.round], set: row }).run();

		const state = this.state(runId);
		const host = this.machines.host(project.machineId);
		const problems: string[] = [];
		const checks: Evidence['checks'] = [];
		let diff = '';
		let files: string[] = [];
		let directory = project.path;
		let commit: string | undefined;
		let notes: string[] = [];

		if (state.mode === 'worktree') {
			const result = await this.integrate(runId, project, problems);
			({ commit, patch: diff, files, dir: directory, notes } = result);
		} else if (state.mode === 'shared') {
			const result = await git.diffBetween(host, state.repo!, state.base!, await git.snapshot(host, state.repo!));
			diff = result.patch;
			files = result.files;
		} else {
			// Without git the best evidence is the file operations the CLIs reported.
			const paths = this.store.events({ runId, limit: 100_000 }).flatMap((e) => (e.type === 'tool' && !e.payload.command && typeof e.payload.path === 'string' ? [e.payload.path] : []));
			files = [...new Set(paths)];
		}

		for (const command of definition.policies.checkCommands) {
			const name = `orch-check-${randomUUID().slice(0, 12)}`;
			const result = await host.exec(await host.contain(['/bin/sh', '-c', command], { name }), { cwd: directory, timeoutMs: CHECK_TIMEOUT });
			await host.release(name);
			const output = redact(`${result.stdout}${result.stderr}`).slice(-4000);
			checks.push({ command, exitCode: result.code, output });
			if (result.code !== 0) problems.push(`Verification command failed (exit ${result.code}): ${command}\n${output.slice(-1200)}`);
		}

		if (commit) {
			const path = this.state(runId).integration!;
			if (definition.policies.checkCommands.length && (
				await git.headCommit(host, path) !== commit ||
				(await git.git(host, path, ['diff', '--quiet', '--no-ext-diff', commit, '--'])).code !== 0
			)) {
				problems.push('The integration commit or tracked files changed during verification. Run checks that leave the reviewed files unchanged.');
			}
			this.patch(runId, { measured: { commit, round, createdAt: row.createdAt } });
		}

		const stored = redact(diff);
		this.store.db
			.update(t.evidence)
			.set({
				status: 'done',
				diff: stored.length > MAX_STORED_DIFF ? `${stored.slice(0, MAX_STORED_DIFF)}\n…[diff truncated]` : stored,
				files,
				checks,
				problems
			})
			.where(and(eq(t.evidence.runId, runId), eq(t.evidence.round, round)))
			.run();
		this.store.addEvent({
			runId,
			type: 'evidence',
			payload: { round, files, checks: checks.map((c) => ({ command: c.command, exitCode: c.exitCode })), problems, notes },
			dedupeKey: `${runId}:evidence:${round}:${row.createdAt}`
		});
		return this.evidence(runId, round)!;
	}

	/** Copies the reviewed changes into the user's working tree; only on request. */
	async apply(runId: string, project: Project, reviewedAt?: number) {
		const state = this.state(runId);
		if (state.mode !== 'worktree' || !state.integration) {
			throw Object.assign(new Error('This run worked directly in the project folder; there is nothing to apply'), { status: 400 });
		}
		const refuse = (message: string) => Object.assign(new Error(message), { status: 409 });
		const run = this.store.db.select().from(t.runs).where(eq(t.runs.id, runId)).get()!;
		const evidence = this.evidence(runId, run.round);
		if (run.status !== 'completed' || evidence?.status !== 'done' || evidence.problems.length ||
			evidence.checks.some((check) => check.exitCode !== 0) ||
			evidence.checks.length !== run.definition.policies.checkCommands.length) {
			throw refuse('Resolve verification problems and finish the current checks before applying.');
		}
		const measured = state.measured;
		if (!measured || measured.round !== run.round || measured.createdAt !== evidence.createdAt) {
			throw refuse('No matching integration commit. Ask the writing agent to recheck the changes.');
		}
		if (reviewedAt !== undefined && reviewedAt !== measured.createdAt) {
			throw refuse('The changes were updated. Review them again before applying.');
		}
		const host = this.machines.host(project.machineId);
		if (await git.headCommit(host, state.integration) !== measured.commit) {
			throw refuse('The integration branch changed after verification. Ask the writing agent to recheck the changes.');
		}
		// Follow-ups apply only the delta from the last successful Apply.
		const { patch, files } = await git.diffBetween(host, state.integration, state.applied ?? state.base!, measured.commit);
		if (!files.length) return { files };
		if (await git.currentBranch(host, state.repo!) !== state.branch ||
			(state.branch === '(detached)' && await git.headCommit(host, state.repo!) !== state.head)) {
			throw refuse('The checkout changed branches. Return to the original branch or detached commit before applying.');
		}
		await git.applyToWorkingTree(host, state.repo!, patch);
		this.patch(runId, { applied: measured.commit });
		this.store.addEvent({ runId, type: 'system', payload: { applied: files } });
		return { files };
	}

	/** Removes only the worktrees and aw/ branches this run created. */
	async cleanup(runId: string, project: Project) {
		const state = this.state(runId);
		if (state.mode !== 'worktree') return;
		const removed = [...(state.removed ?? [])];
		for (const worker of Object.values(state.workers)) {
			await git.removeWorktree(this.machines.host(worker.machineId), worker.repo, worker.path, worker.branch);
			removed.push(worker.path);
		}
		if (state.integration) {
			await git.removeWorktree(this.machines.host(project.machineId), state.repo!, state.integration, `aw/${runId}/integration`);
			removed.push(state.integration);
		}
		if (removed.length) this.patch(runId, { workers: {}, integration: null, removed, cleanedAt: Date.now() });
	}
}
