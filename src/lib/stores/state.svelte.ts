// Shared UI state. The server is the source of truth; change notices trigger reloads.

import type { Change, Machine, PermissionRequest, Project, RunSummary, Session, Skill, TaskDraft, Workflow } from '$shared/types.ts';
import { api, attempt } from '../api.ts';
import type { Activity } from '../domain/tasks.ts';
import type { TaskPush } from '../components/tools/activity/run.svelte.ts';

export interface FolderPick {
	machineId: string;
	path: string;
}

const WORKING = ['starting', 'running', 'reviewing', 'waiting_permission', 'waiting_children'];

type Topic = Change['topic'];

export interface Toast {
	id: number;
	text: string;
	error: boolean;
}

/** Screens drawn over the workspace (which stays mounted), then the full-width views. */
export const PANELS = ['home', 'draft', 'team', 'task'] as const;
export const VIEWS = ['files', 'terminals', 'git', 'activity', 'agents', 'workflows', 'skills', 'harness', 'usage', 'resources', 'machines', 'settings'] as const;
export type Screen = (typeof PANELS)[number] | (typeof VIEWS)[number];

export const isPanel = (screen: Screen) => (PANELS as readonly string[]).includes(screen);

/** How a task's conversation is drawn. What it can do is the same in each. */
export const CHAT_MODES = ['desktop', 'terminal'] as const;
export type ChatMode = (typeof CHAT_MODES)[number];
const isChatMode = (value: unknown): value is ChatMode => (CHAT_MODES as readonly unknown[]).includes(value);
export const normalizeChatMode = (value: unknown): ChatMode => (isChatMode(value) ? value : 'desktop');

const CHAT_MODE_KEY = 'aw.chatMode';
/** This browser's copy, so the first paint is already right. */
function storedChatMode(): ChatMode {
	try {
		return normalizeChatMode(localStorage.getItem(CHAT_MODE_KEY));
	} catch {
		return 'desktop';
	}
}

/** A command offered in Actions by the screen that is showing. */
export interface Command {
	id: string;
	label: string;
	hint?: string;
	shortcut?: string;
	run: () => void;
}

export interface Question {
	title: string;
	message?: string;
	/** Present when a text answer is wanted. */
	value?: string;
	confirm?: string;
	danger?: boolean;
	resolve: (answer: string | null) => void;
}

export interface OpenFile {
	machineId: string;
	path: string;
	/** Show the committed version beside the current one. */
	diff?: boolean;
	dirty?: boolean;
}

/** Lists by topic. A higher number was read later. */
interface Snapshot {
	seq: number;
	data: {
		machine?: Machine[];
		project?: Project[];
		run?: RunSummary[];
		draft?: TaskDraft[];
		session?: Session[];
		permission?: PermissionRequest[];
		workflow?: Workflow[];
		skill?: { skills: Skill[] };
		event?: undefined;
		usage?: undefined;
	};
}

const SLOW_AFTER = 8000;

class Ui {
	authenticated = $state<boolean | null>(null);
	/** False in normal local use, where there is no sign-in or terminal unlock. */
	tokenRequired = $state(false);
	terminalUnlocked = $state(false);
	connected = $state(false);
	lastSync = $state(0);
	/** The first full answer has arrived, so an empty list really is empty. */
	ready = $derived(this.lastSync > 0);
	toasts = $state<Toast[]>([]);
	/** What you asked for and the server has not answered yet. */
	waiting = $state<{ id: number; label: string; slow: boolean }[]>([]);
	unlockOpen = $state(false);
	question = $state<Question | null>(null);
	screen = $state<Screen>('home');
	private trail: Screen[] = [];
	setupOpen = $state(false);
	actionsOpen = $state(false);
	helpOpen = $state(false);
	/** Set by the screen on show; listed first in Actions. */
	screenCommands = $state<Command[]>([]);
	folderRequest = $state<{ machineId: string; resolve: (pick: FolderPick | null) => void } | null>(null);
	/** 'overview', 'inbox' or a project id. */
	scope = $state('overview');
	search = $state('');
	/** The project's worktree list is showing instead of its tasks. */
	worktreesOpen = $state(false);
	/** The navigation drawer on narrow screens. */
	navOpen = $state(false);
	inspectorFull = $state(false);
	executionOpen = $state(false);
	/** Where the task list was scrolled to before a full-width view replaced it. */
	listScroll = 0;
	/** Where the activity view starts, and which task the usage view breaks down. */
	activityTab = $state<'summary' | 'timeline' | 'evidence'>('summary');
	usageRun = $state('');
	chatMode = $state<ChatMode>(storedChatMode());
	/** Counts your choices, so a slower answer from the server never undoes one. */
	private chatModeChoices = 0;
	private chatModeSaved: Promise<unknown> = Promise.resolve();

	machines = $state<Machine[]>([]);
	private projectList = $state<Project[]>([]);
	projects = $derived(this.projectList.filter((p) => !p.archived));
	projectIds = $derived(new Set(this.projects.map((p) => p.id)));
	archivedProjects = $derived(this.projectList.filter((p) => p.archived));
	runs = $state<RunSummary[]>([]);
	drafts = $state<TaskDraft[]>([]);
	sessions = $state<Session[]>([]);
	permissions = $state<PermissionRequest[]>([]);
	workflows = $state<Workflow[]>([]);
	skills = $state<Skill[]>([]);

	machineId = $state('local');
	revealFolder = $state<string | null>(null);
	projectId = $state<string | null>(null);
	runId = $state<string | null>(null);
	sessionId = $state<string | null>(null);
	attachments = $state<string[]>([]);

	files = $state<OpenFile[]>([]);
	activeFile = $state<string | null>(null);
	terminalIds = $state<string[]>([]);

	/** Bumped per topic when the server reports a change. */
	version = $state<Record<Topic, number>>({ run: 0, session: 0, event: 0, machine: 0, permission: 0, usage: 0, project: 0, skill: 0, workflow: 0, draft: 0 });

	private unlockResolve: ((ok: boolean) => void) | null = null;
	private socket: WebSocket | null = null;
	/** The newest answer shown for each list. */
	private seen: Partial<Record<Topic, number>> = {};
	private watched: { run: string; after: () => number } | null = null;
	private taskListeners = new Set<(push: TaskPush) => void>();

	get project() {
		return this.projects.find((p) => p.id === this.projectId) ?? null;
	}
	get machine() {
		return this.machines.find((m) => m.id === this.machineId) ?? null;
	}
	get run() {
		return this.runs.find((r) => r.id === this.runId) ?? null;
	}
	get pendingPermissions() {
		return this.permissions.filter((p) => p.status === 'pending');
	}
	get previousScreen(): Screen | null {
		return this.trail.at(-1) ?? null;
	}
	machineName = (id: string) => this.machines.find((m) => m.id === id)?.name ?? id;

	/** Resolves with null when cancelled. Used instead of blocking browser dialogs. */
	ask(question: Omit<Question, 'resolve'>): Promise<string | null> {
		this.question?.resolve(null);
		return new Promise((resolve) => (this.question = { ...question, resolve }));
	}
	confirm(title: string, message: string, confirm = 'Confirm') {
		return this.ask({ title, message, confirm, danger: true }).then((a) => a !== null);
	}
	answer(value: string | null) {
		this.question?.resolve(value);
		this.question = null;
	}

	/** Choose a computer, then a folder on it. */
	pickFolder(machineId = this.machineId): Promise<FolderPick | null> {
		this.folderRequest?.resolve(null);
		return new Promise((resolve) => (this.folderRequest = { machineId, resolve }));
	}
	finishFolder(pick: FolderPick | null) {
		this.folderRequest?.resolve(pick);
		this.folderRequest = null;
	}

	/** Choose a folder and make it the current project. */
	async openProject(initial = this.machineId) {
		const pick = await this.pickFolder(initial);
		if (!pick) return null;
		const opening = async () => {
			await api('POST', '/api/workspaces', pick);
			// The server returns the existing project for a folder that is already open.
			const project: Project = await api('POST', '/api/projects', pick);
			await this.reload();
			return project;
		};
		try {
			const project = await this.track(opening(), 'Opening the folder…');
			this.version.project++;
			this.selectProject(project.id);
			this.scope = project.id;
			this.worktreesOpen = false;
			this.navOpen = false;
			this.remember();
			return project;
		} catch (error) {
			this.notify((error as Error).message, true);
			return null;
		}
	}

	private syncSelection() {
		if (!this.project) {
			this.projectId = this.projects[0]?.id ?? null;
			if (this.projects[0]) this.machineId = this.projects[0].machineId;
		}
		const hidden = (id: string) => !this.projects.some((p) => p.id === id);
		if (this.run && hidden(this.run.projectId)) {
			this.runId = null;
			this.sessionId = null;
			if (this.screen === 'task' || this.screen === 'activity') this.home();
		}
		if (this.scope !== 'overview' && this.scope !== 'inbox' && hidden(this.scope)) this.show('overview');
	}

	async changeVisibility(project: Project, visibility: 'active' | 'archived' | 'removed') {
		if (visibility === 'removed' && !(await this.confirm(
			`Remove ${project.name} from Orch?`,
			`${this.machineName(project.machineId)} · ${project.path}\n\nFiles and worktrees stay on disk. Reopen this folder to recover its tasks and settings.`,
			'Remove project'
		))) return;
		await api('POST', `/api/projects/${project.id}/visibility`, { visibility, confirm: visibility === 'removed' });
		await this.reload();
		this.notify(visibility === 'active' ? 'Project restored' : visibility === 'archived' ? 'Project archived. Restore it in Settings.' : 'Project removed from Orch');
	}

	async renameProject(project: Project) {
		const name = (await this.ask({ title: 'Rename project', value: project.name, confirm: 'Rename' }))?.trim();
		if (!name || name === project.name) return;
		await api('PUT', `/api/projects/${project.id}`, { name });
		await this.reload();
	}

	selectProject(id: string | null) {
		this.projectId = id;
		if (this.project) this.machineId = this.project.machineId;
		this.remember();
	}

	selectMachine(id: string) {
		this.machineId = id;
		const matching = this.projects.find((p) => p.machineId === id);
		if (matching && this.project?.machineId !== id) this.projectId = matching.id;
		this.remember();
	}

	open(screen: Screen) {
		if (screen === this.screen) return;
		// Going somewhere already on the trail returns to it instead of stacking it twice.
		const at = this.trail.indexOf(screen);
		if (at >= 0) this.trail.length = at;
		else this.trail.push(this.screen);
		this.screen = screen;
		this.remember();
	}
	back() {
		this.screen = this.trail.pop() ?? 'home';
		this.remember();
	}
	home() {
		this.trail = [];
		this.screen = 'home';
		this.remember();
	}

	/** Shows a part of the workspace: the overview, the inbox or one project. */
	show(scope: string) {
		this.scope = scope;
		this.search = '';
		this.worktreesOpen = false;
		this.navOpen = false;
		this.listScroll = 0;
		if (this.projects.some((p) => p.id === scope)) this.selectProject(scope);
		this.home();
	}

	activity(runId: string): Activity {
		return {
			asking: this.pendingPermissions.some((p) => p.runId === runId),
			busy: this.sessions.some((s) => s.runId === runId && s.mode === 'managed' && WORKING.includes(s.status))
		};
	}

	openRun(runId: string, sessionId: string | null = null, projectId?: string) {
		if (projectId && projectId !== this.projectId) this.selectProject(projectId);
		if (runId !== this.runId) this.executionOpen = false;
		this.runId = runId;
		this.sessionId = sessionId;
		this.navOpen = false;
		this.open('task');
		this.remember();
	}

	openTerminal(sessionId?: string | null) {
		if (sessionId) {
			if (!this.terminalIds.includes(sessionId)) this.terminalIds.push(sessionId);
			this.sessionId = sessionId;
		}
		this.open('terminals');
	}

	openActivity(tab: 'summary' | 'timeline' | 'evidence' = 'summary', sessionId?: string | null) {
		this.activityTab = tab;
		if (sessionId !== undefined) this.sessionId = sessionId;
		this.open('activity');
	}

	openUsage(runId = '') {
		this.usageRun = runId;
		this.open('usage');
	}

	/** So a reload comes back to the same place. */
	private remember() {
		history.replaceState(null, '', this.screen === 'home' ? location.pathname : `#${this.screen}`);
		try {
			localStorage.setItem('aw.where', JSON.stringify({ projectId: this.projectId, runId: this.runId, machineId: this.machineId, scope: this.scope }));
		} catch {
			// Ignore storage failures in private browsing.
		}
	}

	notify(text: string, error = false) {
		const id = Date.now() + Math.random();
		this.toasts.push({ id, text, error });
		setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), error ? 9000 : 4000);
	}

	/** Shows that something is under way until it has finished or failed. */
	async track<T>(work: Promise<T>, label = ''): Promise<T> {
		const id = Date.now() + Math.random();
		this.waiting.push({ id, label, slow: false });
		const timer = setTimeout(() => {
			const entry = this.waiting.find((w) => w.id === id);
			if (entry) entry.slow = true;
		}, SLOW_AFTER);
		try {
			return await work;
		} finally {
			clearTimeout(timer);
			this.waiting = this.waiting.filter((w) => w.id !== id);
		}
	}

	private showChatMode(mode: ChatMode) {
		this.chatMode = mode;
		try {
			localStorage.setItem(CHAT_MODE_KEY, mode);
		} catch {
			// Ignore storage failures in private browsing.
		}
	}

	/** Switches at once, then saves. Saves run in order, so the last choice is the one kept. */
	async setChatMode(mode: ChatMode) {
		this.chatModeChoices++;
		this.showChatMode(mode);
		const saved = this.chatModeSaved.then(() => attempt(() => api('PUT', '/api/settings', { chatMode: mode })));
		this.chatModeSaved = saved;
		await saved;
	}

	requestUnlock(): Promise<boolean> {
		this.unlockOpen = true;
		return new Promise((resolve) => (this.unlockResolve = resolve));
	}
	finishUnlock(ok: boolean) {
		this.unlockOpen = false;
		if (ok) this.terminalUnlocked = true;
		this.unlockResolve?.(ok);
		this.unlockResolve = null;
	}

	openFile(machineId: string, path: string, diff = false) {
		const key = `${machineId}:${path}:${diff}`;
		if (!this.files.some((f) => `${f.machineId}:${f.path}:${!!f.diff}` === key)) this.files.push({ machineId, path, diff });
		this.activeFile = key;
		this.open('files');
	}

	async boot() {
		const wanted = location.hash.slice(1) as Screen;
		// Asked together, so opening the app takes one trip to the server instead of two.
		const first = api<Snapshot>('GET', '/api/snapshot').catch(() => null);
		const choices = this.chatModeChoices;
		const settings = api<{ chatMode?: unknown }>('GET', '/api/settings').catch(() => null);
		const me = await api('GET', '/api/auth/me');
		this.tokenRequired = me.tokenRequired;
		this.authenticated = me.authenticated;
		this.terminalUnlocked = me.terminalUnlocked;
		if (!me.authenticated) return;
		// Not waited for: this browser's copy is shown until the server answers.
		void settings.then((saved) => {
			if (isChatMode(saved?.chatMode) && choices === this.chatModeChoices) this.showChatMode(saved.chatMode);
		});
		const where = JSON.parse(localStorage.getItem('aw.where') ?? '{}');
		await this.reload(await first);
		if (this.projects.some((p) => p.id === where.projectId)) this.selectProject(where.projectId);
		else if (this.project) this.machineId = this.project.machineId;
		else if (where.machineId && this.machines.some((m) => m.id === where.machineId)) this.machineId = where.machineId;
		this.runId = this.runs.some((r) => r.id === where.runId && this.projectIds.has(r.projectId)) ? where.runId : null;
		if (where.scope === 'inbox' || this.projects.some((p) => p.id === where.scope)) this.scope = where.scope;
		const needsRun = wanted === 'task' || wanted === 'activity';
		if ((VIEWS as readonly string[]).includes(wanted) || wanted === 'draft' || wanted === 'team' || wanted === 'task') {
			if (!needsRun || this.runId) this.open(wanted);
		}
		this.connect(this.seen.run);
	}

	/** Shows newer lists; an answer that was overtaken on the way is left out. */
	private accept({ seq, data }: Snapshot) {
		const take = (topic: Topic) => {
			if (data[topic] === undefined || seq < (this.seen[topic] ?? 0)) return false;
			this.seen[topic] = seq;
			return true;
		};
		if (take('machine')) this.machines = data.machine!;
		if (take('run')) this.runs = data.run!;
		if (take('draft')) this.drafts = data.draft!;
		if (take('session')) this.sessions = data.session!;
		if (take('permission')) this.permissions = data.permission!;
		if (take('workflow')) this.workflows = data.workflow!;
		if (take('skill')) this.skills = data.skill!.skills;
		if (take('project')) {
			this.projectList = data.project!;
			this.syncSelection();
		}
		this.lastSync = Date.now();
	}

	/** Follows the open task: its changes are sent as they happen. */
	watch(run: string | null, after: () => number) {
		this.watched = run ? { run, after } : null;
		this.sendWatch();
	}
	private sendWatch() {
		if (this.socket?.readyState !== WebSocket.OPEN) return;
		this.socket.send(JSON.stringify({ type: 'watch', run: this.watched?.run ?? null, after: this.watched?.after() ?? 0 }));
	}
	onTask(listener: (push: TaskPush) => void): () => void {
		this.taskListeners.add(listener);
		return () => this.taskListeners.delete(listener);
	}

	async reload(found?: Snapshot | null) {
		this.accept(found ?? (await api<Snapshot>('GET', '/api/snapshot')));
		if (this.project && !this.machines.some((m) => m.id === this.machineId)) this.machineId = this.project.machineId;
	}

	private connect(initialSnapshot?: number) {
		if (this.socket) return;
		const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
		this.socket = socket;
		socket.onopen = () => {
			this.connected = true;
			this.sendWatch();
			if (initialSnapshot !== undefined) {
				socket.send(JSON.stringify({ type: 'sync', after: initialSnapshot }));
				return;
			}
			// Anything may have changed while we were away.
			void this.reload()
				.then(() => {
					for (const topic of Object.keys(this.version) as Topic[]) this.version[topic]++;
				})
				// The connection indicator already shows the problem.
				.catch(() => {});
		};
		socket.onmessage = (message) => {
			const update = JSON.parse(message.data) as Snapshot & { topics: Topic[]; task: TaskPush | null };
			this.accept(update);
			if (update.task) for (const listener of this.taskListeners) listener(update.task);
			for (const topic of update.topics) this.version[topic]++;
		};
		socket.onclose = () => {
			this.socket = null;
			this.connected = false;
			setTimeout(() => this.authenticated && this.connect(), 2000);
		};
	}
}

export const ui = new Ui();
