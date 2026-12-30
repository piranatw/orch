// Types shared by the server and the UI.

export const PROVIDERS = ['codex', 'antigravity', 'claude'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const PROVIDER_LABEL: Record<Provider, string> = {
	codex: 'Codex',
	antigravity: 'Antigravity (agy)',
	claude: 'Claude Code'
};

export const PROVIDER_BINARY: Record<Provider, string> = {
	codex: 'codex',
	antigravity: 'agy',
	claude: 'claude'
};

export const ROLE_KINDS = ['orchestrator', 'planner', 'implementer', 'reviewer'] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

export const STATUSES = [
	'queued',
	'starting',
	'running',
	'waiting_input',
	'waiting_permission',
	'waiting_children',
	'reviewing',
	'completed',
	'failed',
	'interrupted',
	'disconnected'
] as const;
export type Status = (typeof STATUSES)[number];

export const TERMINAL_STATUSES: Status[] = ['completed', 'failed', 'interrupted'];

/** What one agent may do: propose only, edit files, or use the CLI's own automatic mode. */
export const PERMISSION_MODES = ['plan', 'edit', 'auto'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PERMISSION_LABEL: Record<PermissionMode, string> = { plan: 'Plan', edit: 'Accept edits', auto: 'Auto' };

export interface RoleSpec {
	id: string;
	kind: RoleKind;
	name: string;
	machineId: string;
	provider: Provider;
	/** Empty string means the CLI's configured default. */
	model: string;
	/** Empty string means the CLI's configured default. */
	reasoning: string;
	skills: string[];
	instructions: string;
	/** Working directory on the role's machine; defaults to the project folder. */
	cwd?: string;
	/** Absent means Accept edits. On the lead, Plan holds the whole team until approval. */
	permission?: PermissionMode;
}

export interface Team {
	mode: 'team' | 'solo' | 'manual';
	orchestrator: RoleSpec;
	/** null: the orchestrator plans. */
	planner: RoleSpec | null;
	workers: RoleSpec[];
	/** null: review is skipped. */
	reviewer: RoleSpec | null;
	/** Skip planning: workers receive the task directly. */
	fastPath: boolean;
}

export interface Policies {
	maxConcurrency: number;
	maxDepth: number;
	maxAgents: number;
	maxCorrectionRounds: number;
	maxRuntimeMinutes: number;
	/** 0 disables the token budget. */
	maxTotalTokens: number;
	workerAccess: 'read-only' | 'edit';
	isolation: 'auto' | 'worktree' | 'shared';
	contextSharing: 'summary' | 'summary+diff';
	delegationRules: string;
	reviewPolicy: string;
	completionCriteria: string;
	/** Commands the engine itself runs in the project after implementation. */
	checkCommands: string[];
}

export interface WorkflowDefinition {
	team: Team;
	policies: Policies;
}

export const DEFAULT_POLICIES: Policies = {
	maxConcurrency: 3,
	maxDepth: 2,
	maxAgents: 8,
	maxCorrectionRounds: 2,
	maxRuntimeMinutes: 60,
	maxTotalTokens: 0,
	workerAccess: 'edit',
	isolation: 'auto',
	contextSharing: 'summary+diff',
	delegationRules: 'Assign each worker a narrow scope and explicit files. Avoid overlapping files.',
	reviewPolicy: 'Compare the diff and test evidence with the acceptance criteria.',
	completionCriteria: 'Every acceptance criterion is met and verification commands pass.',
	checkCommands: []
};

export interface TokenUsage {
	input: number | null;
	output: number | null;
	cachedInput: number | null;
	cacheCreation: number | null;
	reasoning: number | null;
	total: number | null;
}

export interface UsageTotals extends TokenUsage {
	costUsd: number | null;
	/** True when at least one contributing turn or session has no usage data. */
	partial: boolean;
}

export interface Capabilities {
	nativeResume: boolean;
	structuredEvents: boolean;
	permissionRequests: boolean;
	liveInjection: boolean;
	mcp: 'per-session' | 'global-only' | 'none';
	reasoningSetting: boolean;
	usage: boolean;
	cost: boolean;
	quota: boolean;
	notes: string[];
	/** Absent on results cached by an older version; they are detected again when needed. */
	permissionModes?: PermissionMode[];
}

export interface ModelInfo {
	id: string;
	label: string;
	reasoning?: string[];
	/** The exact model behind a short name such as "opus". */
	resolved?: string;
}

export interface CliInfo {
	provider: Provider;
	available: boolean;
	path: string | null;
	version: string | null;
	models: ModelInfo[];
	/** False when the CLI offers no way to list models; any name may then be typed. */
	modelsListed: boolean;
	capabilities: Capabilities;
	error?: string;
}

export interface Machine {
	id: string;
	name: string;
	kind: 'local' | 'ssh';
	role: 'server' | 'remote' | 'mac';
	sshAlias: string | null;
	host: string | null;
	port: number | null;
	username: string | null;
	identityFile: string | null;
	hostKey: string | null;
	defaultCwd: string;
	roots: string[];
	cliPaths: Partial<Record<Provider, string>>;
	status: 'unknown' | 'connected' | 'disconnected';
	statusDetail: string | null;
	lastSeenAt: number | null;
	clis: CliInfo[] | null;
}

export interface Project {
	archived?: boolean;
	id: string;
	name: string;
	machineId: string;
	path: string;
	defaultWorkflowId: string | null;
	defaultDefinition: WorkflowDefinition | null;
	createdAt: number;
}

export interface Workflow {
	id: string;
	name: string;
	description: string;
	builtin: boolean;
	version: number;
	definition: WorkflowDefinition;
}

export interface Run {
	id: string;
	projectId: string;
	title: string;
	prompt: string;
	attachments: string[];
	workflowId: string | null;
	workflowVersion: number | null;
	definition: WorkflowDefinition;
	status: Status;
	stage: string;
	round: number;
	finalAnswer: string | null;
	blocker: string | null;
	/** Set while the team is held read-only: the lead is planning, or its plan awaits you. */
	gate: Gate;
	/** The latest proposed or approved plan, as Markdown. */
	plan: string;
	/** Changes with every proposal; approval must name the one you read. */
	planVersion: number;
	/** True when planning paused work already under way, so it can go on without a plan. */
	planPaused: boolean;
	/** The lead's mode once the plan is approved. */
	afterPlan: Exclude<PermissionMode, 'plan'>;
	createdAt: number;
	updatedAt: number;
}

export type Gate = 'planning' | 'approval' | null;

/** A separate copy of the project made for one run. */
export interface RunTree {
	roleId: string;
	name: string;
	kind: 'worker' | 'integration';
	machineId: string;
	path: string;
	branch: string;
}

export interface RunWorkspace {
	/** none: a folder without Git. */
	mode: 'worktree' | 'shared' | 'none';
	/** The project checkout's branch when the run started. */
	branch: string | null;
	/** Worktrees that exist now. Empty before they are first needed and after removal. */
	trees: RunTree[];
	removed: boolean;
	/** The reviewed changes have been copied into the project folder. */
	applied: boolean;
	/** False when every agent only reads. */
	writes: boolean;
}

export interface RunSummary extends Run {
	usage: UsageTotals;
	workspace: RunWorkspace;
	/** Files measured as changed in the latest round. */
	files: number;
	/** The latest verification found a problem. */
	problems: boolean;
}

/** How a task works in a Git project. Shared writes are never chosen silently. */
export type WorkspaceChoice = 'worktree' | 'shared';

export interface FolderInfo {
	machineId: string;
	path: string;
	git: boolean;
	branch: string | null;
	/** The folder looks like a repository but Git could not read it. */
	error?: string;
}

/** A task that has not been started. Kept on the server so it survives a reload. */
export interface TaskDraft {
	id: string;
	projectId: string | null;
	prompt: string;
	attachments: string[];
	execution: 'solo' | 'auto' | 'workflow';
	workflowId: string | null;
	/** null: the lead the workflow names. */
	lead: Provider | null;
	leadMode: PermissionMode;
	afterPlan: Exclude<PermissionMode, 'plan'>;
	workspace: WorkspaceChoice;
	/** Worker role id to its mode. */
	modes: Record<string, PermissionMode>;
	/** A team edited for this task only; replaces execution, workflow and lead. */
	custom: WorkflowDefinition | null;
	/** null: the limits and rules of the chosen team. */
	policies: Policies | null;
	updatedAt: number;
}

export interface Session {
	id: string;
	runId: string | null;
	projectId: string | null;
	parentId: string | null;
	roleId: string;
	roleKind: RoleKind | 'manual';
	name: string;
	provider: Provider | 'shell';
	model: string;
	reasoning: string;
	machineId: string;
	cwd: string;
	mode: 'managed' | 'interactive';
	nativeSessionId: string | null;
	tmuxName: string | null;
	/** null for terminals, whose permissions the CLI manages itself. */
	permission: PermissionMode | null;
	status: Status;
	activity: string;
	task: string;
	note: string;
	depth: number;
	startedAt: number | null;
	endedAt: number | null;
	lastEventAt: number | null;
	createdAt: number;
}

export interface EventRecord {
	id: number;
	runId: string | null;
	sessionId: string | null;
	type: string;
	payload: Record<string, unknown>;
	ts: number;
}

export interface PermissionRequest {
	id: string;
	runId: string | null;
	sessionId: string;
	tool: string;
	input: unknown;
	status: 'pending' | 'allowed' | 'denied' | 'expired';
	createdAt: number;
	resolvedAt: number | null;
}

export interface Skill {
	id: string;
	machineId: string;
	name: string;
	description: string;
	category: string;
	path: string;
	realPath: string;
	scope: 'user' | 'project' | 'registry';
	source: string;
	hash: string;
	enabled: boolean;
	compatibility: Record<Provider, { level: 'ok' | 'adapt'; notes: string[] }>;
	hasScripts: boolean;
	duplicateOf: string[];
}

export interface SkillAssignment {
	skillId: string;
	scope: 'project' | 'workflow' | 'role';
	targetId: string;
}

export interface FileEntry {
	name: string;
	path: string;
	type: 'file' | 'dir' | 'link';
	size: number;
	mtime: number;
}

export interface QuotaWindow {
	provider: Provider;
	machineId: string;
	name: string;
	usedPercent: number | null;
	remainingPercent: number | null;
	resetsAt: number | null;
	observedAt: number;
}

export interface Change {
	topic: 'run' | 'session' | 'event' | 'machine' | 'permission' | 'usage' | 'project' | 'skill' | 'workflow' | 'draft';
	id: string;
	runId?: string | null;
}
