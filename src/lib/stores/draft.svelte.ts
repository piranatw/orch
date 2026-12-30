// The task being written. Kept while you move around; saved on the server when you ask.

import {
	DEFAULT_POLICIES,
	PROVIDERS,
	type FolderInfo,
	type Provider,
	type RoleSpec,
	type TaskDraft,
	type Workflow,
	type WorkflowDefinition
} from '$shared/types';
import { api, ApiError, attempt } from '../api';
import { PROVIDER_NAME } from '../format';
import { projectFolders } from '../folders.ts';
import { ui } from './state.svelte';

export interface ValidationProblem {
	roleId: string;
	name: string;
	message: string;
}

/** The team a project uses when neither you nor the project chose one. */
const FALLBACK_PRESET = 'codex-gemini-claude';
const storageKey = (projectId: string) => `aw.draft.team.${projectId}`;

type Choice = Pick<TaskDraft, 'execution' | 'workflowId' | 'lead' | 'custom'>;

const newId = () => `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const blank = (projectId: string | null): TaskDraft => ({
	id: newId(),
	projectId,
	prompt: '',
	attachments: [],
	execution: 'solo',
	workflowId: null,
	lead: null,
	leadMode: 'plan',
	afterPlan: 'edit',
	workspace: 'worktree',
	modes: {},
	custom: null,
	policies: null,
	updatedAt: 0
});

const role = (id: string, kind: RoleSpec['kind'], name: string, provider: Provider, machineId: string, instructions: string): RoleSpec => ({
	id,
	kind,
	name,
	machineId,
	provider,
	model: '',
	reasoning: '',
	skills: [],
	instructions
});

const rolesIn = (definition: WorkflowDefinition) =>
	[definition.team.orchestrator, definition.team.planner, ...definition.team.workers, definition.team.reviewer].filter((r): r is RoleSpec => r !== null);

export function providersOf(definition: WorkflowDefinition | null): Provider[] {
	return definition ? [...new Set(rolesIn(definition).map((r) => r.provider))] : [];
}

export function providerSummary(definition: WorkflowDefinition | null): string {
	const list = providersOf(definition);
	return list.length ? list.map((p) => PROVIDER_NAME[p] ?? p).join(', ') : 'No assistant';
}

class DraftStore {
	current = $state<TaskDraft>(blank(null));
	/** True once the draft exists on the server. */
	saved = $state(false);
	problems = $state<ValidationProblem[]>([]);
	checking = $state(false);
	launching = $state(false);
	folder = $state<FolderInfo | null>(null);
	private validateTimer: ReturnType<typeof setTimeout> | null = null;
	private checkNumber = 0;

	/** The team that would run: the chosen shape with this draft's permissions and limits. */
	definition = $derived.by((): WorkflowDefinition | null => {
		const draft = this.current;
		const base = this.base(draft);
		if (!base) return null;
		const team = base.team;
		if (team.mode !== 'manual') {
			team.orchestrator.permission = draft.leadMode;
			// Only the lead has a choice; the server runs everyone else in Auto.
		} else {
			// Manual mode only opens terminals; permissions are chosen inside each CLI.
			for (const r of rolesIn(base)) delete r.permission;
		}
		if (draft.policies) base.policies = structuredClone($state.snapshot(draft.policies));
		return base;
	});

	private machineFor(draft: TaskDraft): string {
		return ui.projects.find((p) => p.id === draft.projectId)?.machineId ?? ui.machineId;
	}

	private base(draft: TaskDraft): WorkflowDefinition | null {
		const machineId = this.machineFor(draft);
		if (draft.custom) return structuredClone($state.snapshot(draft.custom));
		const lead = draft.lead ?? this.firstAvailable(machineId);
		const orchestrator = role('orchestrator', 'orchestrator', 'Lead', lead, machineId, 'Complete the task directly and report verified results.');
		const policies = () => structuredClone(DEFAULT_POLICIES);
		if (draft.execution === 'solo') {
			return { team: { mode: 'solo', orchestrator, planner: null, workers: [], reviewer: null, fastPath: true }, policies: policies() };
		}
		if (draft.execution === 'auto') {
			// One builder for each installed assistant; the lead decides who gets what.
			const available = PROVIDERS.filter((p) => this.installed(machineId, p));
			const workers = (available.length ? available : [lead]).map((p) =>
				role(`worker-${p}`, 'implementer', `${PROVIDER_NAME[p]} builder`, p, machineId, 'Implement the assigned changes cleanly and run relevant checks.')
			);
			orchestrator.instructions = 'Coordinate the task: split it between the workers only as far as it helps, then verify and report.';
			return { team: { mode: 'team', orchestrator, planner: null, workers, reviewer: null, fastPath: false }, policies: policies() };
		}
		const project = ui.projects.find((p) => p.id === draft.projectId);
		const source =
			!draft.workflowId && project?.defaultDefinition
				? project.defaultDefinition
				: ui.workflows.find((w) => w.id === (draft.workflowId ?? project?.defaultWorkflowId ?? FALLBACK_PRESET))?.definition;
		if (!source) return null;
		const definition = structuredClone($state.snapshot(source));
		for (const r of rolesIn(definition)) {
			if (!r.machineId || r.machineId === 'local') r.machineId = machineId;
		}
		if (draft.lead && draft.lead !== definition.team.orchestrator.provider) {
			Object.assign(definition.team.orchestrator, { provider: draft.lead, model: '', reasoning: '' });
		}
		return definition;
	}

	private installed(machineId: string, provider: Provider): boolean {
		return Boolean(ui.machines.find((m) => m.id === machineId)?.clis?.find((c) => c.provider === provider)?.available);
	}

	/** The first installed CLI on a machine, or Claude Code. */
	firstAvailable(machineId: string): Provider {
		return PROVIDERS.find((p) => this.installed(machineId, p)) ?? 'claude';
	}

	get prompt() {
		return this.current.prompt;
	}
	set prompt(value: string) {
		this.current.prompt = value;
	}
	get projectId() {
		return this.current.projectId;
	}
	get workflowId() {
		return this.current.workflowId;
	}
	get customized() {
		return this.current.custom !== null;
	}
	get workflowName(): string {
		const draft = this.current;
		if (draft.execution === 'auto' && !draft.custom) return 'Auto team';
		if (draft.execution === 'solo') return 'One assistant';
		const id = draft.workflowId ?? ui.projects.find((p) => p.id === draft.projectId)?.defaultWorkflowId ?? (draft.custom ? null : FALLBACK_PRESET);
		return ui.workflows.find((w) => w.id === id)?.name ?? 'Custom team';
	}
	get title(): string {
		const first = this.current.prompt.trim().split('\n')[0]?.trim() ?? '';
		return first ? (first.length > 72 ? `${first.slice(0, 71)}…` : first) : 'New task';
	}
	get teamLabel(): string {
		return this.workflowName;
	}
	get summary(): string {
		return providerSummary(this.definition);
	}

	/** Continues the unsaved draft, or starts an empty one. */
	startDraft(initialPrompt?: string) {
		const scoped = ui.projects.some((p) => p.id === ui.scope) ? ui.scope : ui.projectId;
		if (this.saved || initialPrompt !== undefined) this.reset(scoped);
		if (initialPrompt !== undefined) this.current.prompt = initialPrompt;
		// A project picked in the sidebar wins; otherwise the draft keeps its own.
		if (!this.current.projectId || !ui.projectIds.has(this.current.projectId) || ui.projectIds.has(ui.scope)) this.setProject(scoped);
		else this.refresh();
		ui.navOpen = false;
		ui.open('draft');
	}

	openSaved(draft: TaskDraft) {
		this.current = structuredClone($state.snapshot(draft));
		this.saved = true;
		ui.attachments = [...draft.attachments];
		this.refresh();
		ui.open('draft');
	}

	private reset(projectId: string | null) {
		this.current = blank(null);
		this.saved = false;
		this.problems = [];
		this.folder = null;
		ui.attachments = [];
		this.setProject(projectId);
	}

	async ensureForProject(projectId: string | null) {
		if (projectId !== this.current.projectId) this.setProject(projectId);
	}

	setProject(projectId: string | null) {
		const changed = projectId !== this.current.projectId;
		this.current.projectId = projectId;
		if (changed) {
			this.folder = null;
			Object.assign(this.current, this.remembered(projectId), { modes: {}, policies: null });
			const mode = localStorage.getItem('orch.mode');
			if (mode === 'edit' || mode === 'plan' || mode === 'auto') {
				const lead = this.definition?.team.orchestrator;
				const cli = ui.machines.find(m => m.id === lead?.machineId)?.clis?.find(c => c.provider === lead?.provider);
				this.current.leadMode = mode === 'auto' && !cli?.capabilities.permissionModes?.includes('auto') ? 'plan' : mode;
			}
			const location = localStorage.getItem('orch.workspace');
			if (location === 'shared' || location === 'worktree') this.current.workspace = location;
		}
		this.refresh();
	}

	/** The team last used for this project, else its default, else one assistant. */
	private remembered(projectId: string | null): Choice {
		const project = ui.projects.find((p) => p.id === projectId);
		const fallback: Choice = {
			execution: project?.defaultDefinition || project?.defaultWorkflowId ? 'workflow' : 'solo',
			workflowId: null,
			lead: null,
			custom: null
		};
		if (!projectId) return fallback;
		const preferred = PROVIDERS.find(p => p === localStorage.getItem('orch.lead'));
		if (preferred && project && fallback.execution === 'solo' && this.installed(project.machineId, preferred)) fallback.lead = preferred;
		try {
			const saved = JSON.parse(localStorage.getItem(storageKey(projectId)) ?? 'null');
			if (saved?.execution) return { ...fallback, ...saved };
			// The earlier format kept the whole team.
			if (saved?.definition?.team?.orchestrator) {
				if (saved.customized) return { ...fallback, execution: 'workflow', workflowId: saved.workflowId ?? null, custom: saved.definition };
				if (saved.workflowId) return { ...fallback, execution: 'workflow', workflowId: saved.workflowId };
				return { ...fallback, execution: 'solo', lead: saved.definition.team.orchestrator.provider };
			}
		} catch {
			// Ignore malformed saved state.
		}
		return fallback;
	}

	rememberChoice() {
		const { projectId, execution, workflowId, lead, custom } = $state.snapshot(this.current);
		if (!projectId) return;
		try {
			localStorage.setItem(storageKey(projectId), JSON.stringify({ execution, workflowId, lead, custom }));
		} catch {
			// Ignore storage failures.
		}
	}

	private refresh() {
		void this.loadFolder();
		this.scheduleValidate();
	}

	async loadFolder() {
		const id = this.current.projectId;
		if (!id) return void (this.folder = null);
		this.folder ??= projectFolders.get(id) ?? null;
		const found = await api<FolderInfo>('GET', `/api/projects/${id}/folder`).catch(
			(error: Error): FolderInfo => ({ machineId: '', path: '', git: false, branch: null, error: error.message })
		);
		if (!found.error) projectFolders.set(id, found);
		if (id === this.current.projectId) this.folder = found;
	}

	/** Changes who does the task; a team edited for this task is dropped. */
	choose(patch: Partial<Pick<TaskDraft, 'execution' | 'workflowId' | 'lead'>>) {
		Object.assign(this.current, patch, { custom: null, modes: {}, policies: null });
		this.rememberChoice();
		this.scheduleValidate();
	}

	/** Applies a team edited in the team sheet to this draft. */
	applyTeam(definition: WorkflowDefinition, workflowId: string | null, _name: string, customized = true) {
		const team = structuredClone($state.snapshot(definition));
		const solo = team.team.mode === 'solo';
		if (!customized && workflowId) return this.choose({ execution: 'workflow', workflowId, lead: null });
		Object.assign(this.current, {
			custom: team,
			execution: solo ? 'solo' : 'workflow',
			workflowId,
			lead: team.team.orchestrator.provider,
			modes: {},
			policies: null
		});
		this.rememberChoice();
		this.scheduleValidate();
	}

	scheduleValidate() {
		if (this.validateTimer) clearTimeout(this.validateTimer);
		this.checking = true;
		this.validateTimer = setTimeout(() => void this.validate(), 250);
	}

	async validate() {
		const projectId = this.current.projectId;
		const number = ++this.checkNumber;
		if (!projectId || !this.definition) {
			this.problems = [];
			this.checking = false;
			return;
		}
		this.checking = true;
		let problems: ValidationProblem[];
		try {
			problems = (await api('POST', '/api/runs/preview', { projectId, definition: $state.snapshot(this.definition) })).problems ?? [];
		} catch (error) {
			problems = [{ roleId: '', name: 'Team', message: (error as Error).message }];
		}
		if (number !== this.checkNumber) return;
		this.problems = problems;
		this.checking = false;
	}

	async savePreset(definition: WorkflowDefinition) {
		const name = await ui.ask({ title: 'Save team as preset', value: this.workflowName === 'One assistant' ? '' : this.workflowName, confirm: 'Save' });
		if (!name) return null;
		return attempt(async () => {
			const saved: Workflow = await api('POST', '/api/workflows', { name, description: '', definition: $state.snapshot(definition) });
			await ui.reload();
			this.applyTeam(definition, saved.id, saved.name, false);
			ui.notify(`Saved preset “${saved.name}”`);
			return saved;
		});
	}

	async setProjectDefault(definition: WorkflowDefinition, workflowId: string | null) {
		const projectId = this.current.projectId ?? ui.projectId;
		if (!projectId) return ui.notify('Choose a project folder first', true);
		await attempt(async () => {
			await api('PUT', `/api/projects/${projectId}`, { defaultDefinition: $state.snapshot(definition), defaultWorkflowId: workflowId });
			await ui.reload();
			this.rememberChoice();
			ui.notify('Saved as this project’s default team');
		});
	}

	saving = $state(false);

	async save(): Promise<boolean> {
		if (!this.current.prompt.trim()) {
			ui.notify('Describe the task before saving the draft', true);
			return false;
		}
		if (this.saving) return false;
		this.current.attachments = [...ui.attachments];
		this.saving = true;
		const done = Boolean(
			await attempt(async () => {
				const stored: TaskDraft = await api('PUT', `/api/drafts/${this.current.id}`, $state.snapshot(this.current));
				this.saved = true;
				ui.drafts = [stored, ...ui.drafts.filter((d) => d.id !== stored.id)];
				ui.notify('Draft saved');
				return true;
			})
		);
		this.saving = false;
		return done;
	}

	async remove() {
		if (!(await ui.confirm('Delete this draft?', 'The unstarted task is removed. No files are touched.', 'Delete'))) return;
		await attempt(async () => {
			const { id } = this.current;
			await api('DELETE', `/api/drafts/${id}`);
			ui.drafts = ui.drafts.filter((d) => d.id !== id);
			this.reset(this.current.projectId);
			ui.home();
		});
	}

	async launch(): Promise<boolean> {
		const draft = this.current;
		const definition = this.definition;
		if (!draft.projectId || !definition || !draft.prompt.trim() || this.launching) return false;
		this.launching = true;
		try {
			const manual = definition.team.mode === 'manual';
			const created = await api('POST', '/api/runs', {
				projectId: draft.projectId,
				prompt: draft.prompt.trim(),
				attachments: ui.attachments,
				workflowId: draft.execution === 'workflow' ? draft.workflowId : null,
				definition: $state.snapshot(definition),
				// A plain folder has no choice to make.
				workspace: this.folder?.git && !manual ? draft.workspace : undefined,
				afterPlan: manual ? 'edit' : draft.afterPlan
			});
			this.rememberChoice();
			const projectId = draft.projectId;
			const cleared = this.saved ? api('DELETE', `/api/drafts/${draft.id}`).catch(() => {}) : null;
			this.reset(projectId);
			// The task opens at once; the lists around it follow.
			ui.home();
			ui.openRun(created.id, null, projectId);
			void attempt(async () => {
				await cleared;
				await ui.reload();
			});
			return true;
		} catch (error) {
			if (error instanceof ApiError && error.problems) this.problems = error.problems;
			ui.notify((error as Error).message, true);
			return false;
		} finally {
			this.launching = false;
		}
	}
}

export const draft = new DraftStore();
