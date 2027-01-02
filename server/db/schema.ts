import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type {
	CliInfo,
	Machine,
	Provider,
	RoleKind,
	RoleSpec,
	Session,
	Status,
	WorkflowDefinition
} from '../../shared/types.ts';

const id = () => text('id').primaryKey();
const time = (name: string) => integer(name).notNull();

export const settings = sqliteTable('settings', {
	key: text('key').primaryKey(),
	value: text('value', { mode: 'json' }).$type<unknown>().notNull()
});

export const machines = sqliteTable('machines', {
	id: id(),
	name: text('name').notNull(),
	kind: text('kind').$type<Machine['kind']>().notNull(),
	role: text('role').$type<Machine['role']>().notNull(),
	sshAlias: text('ssh_alias'),
	host: text('host'),
	port: integer('port'),
	username: text('username'),
	identityFile: text('identity_file'),
	hostKey: text('host_key'),
	defaultCwd: text('default_cwd').notNull(),
	roots: text('roots', { mode: 'json' }).$type<string[]>().notNull(),
	cliPaths: text('cli_paths', { mode: 'json' }).$type<Partial<Record<Provider, string>>>().notNull(),
	status: text('status').$type<Machine['status']>().notNull().default('unknown'),
	statusDetail: text('status_detail'),
	lastSeenAt: integer('last_seen_at'),
	clis: text('clis', { mode: 'json' }).$type<CliInfo[] | null>()
});

export const projects = sqliteTable('projects', {
	id: id(),
	name: text('name').notNull(),
	machineId: text('machine_id')
		.notNull()
		.references(() => machines.id),
	path: text('path').notNull(),
	defaultWorkflowId: text('default_workflow_id'),
	defaultDefinition: text('default_definition', { mode: 'json' }).$type<WorkflowDefinition | null>(),
	createdAt: time('created_at')
});

export const workspaces = sqliteTable(
	'workspaces',
	{
		id: id(),
		name: text('name').notNull(),
		machineId: text('machine_id')
			.notNull()
			.references(() => machines.id),
		path: text('path').notNull(),
		createdAt: time('created_at')
	},
	(t) => [uniqueIndex('workspaces_path').on(t.machineId, t.path)]
);

export const workflows = sqliteTable('workflows', {
	id: id(),
	name: text('name').notNull(),
	description: text('description').notNull().default(''),
	builtin: integer('builtin', { mode: 'boolean' }).notNull().default(false),
	version: integer('version').notNull()
});

export const workflowVersions = sqliteTable(
	'workflow_versions',
	{
		workflowId: text('workflow_id')
			.notNull()
			.references(() => workflows.id, { onDelete: 'cascade' }),
		version: integer('version').notNull(),
		definition: text('definition', { mode: 'json' }).$type<WorkflowDefinition>().notNull(),
		createdAt: time('created_at')
	},
	(t) => [primaryKey({ columns: [t.workflowId, t.version] })]
);

export const runs = sqliteTable('runs', {
	id: id(),
	projectId: text('project_id')
		.notNull()
		.references(() => projects.id),
	title: text('title').notNull(),
	prompt: text('prompt').notNull(),
	attachments: text('attachments', { mode: 'json' }).$type<string[]>().notNull(),
	workflowId: text('workflow_id'),
	workflowVersion: integer('workflow_version'),
	definition: text('definition', { mode: 'json' }).$type<WorkflowDefinition>().notNull(),
	status: text('status').$type<Status>().notNull(),
	stage: text('stage').notNull(),
	round: integer('round').notNull(),
	finalAnswer: text('final_answer'),
	blocker: text('blocker'),
	/** Git state captured at launch: repository root, base tree, integration worktree. */
	workspaceState: text('workspace_state', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
	createdAt: time('created_at'),
	updatedAt: time('updated_at')
});

export const sessions = sqliteTable(
	'sessions',
	{
		id: id(),
		runId: text('run_id').references(() => runs.id, { onDelete: 'cascade' }),
		projectId: text('project_id'),
		parentId: text('parent_id'),
		roleId: text('role_id').notNull(),
		roleKind: text('role_kind').$type<RoleKind | 'manual'>().notNull(),
		role: text('role', { mode: 'json' }).$type<RoleSpec | null>(),
		name: text('name').notNull(),
		provider: text('provider').$type<Session['provider']>().notNull(),
		model: text('model').notNull().default(''),
		reasoning: text('reasoning').notNull().default(''),
		machineId: text('machine_id').notNull(),
		cwd: text('cwd').notNull(),
		mode: text('mode').$type<Session['mode']>().notNull(),
		nativeSessionId: text('native_session_id'),
		tmuxName: text('tmux_name'),
		status: text('status').$type<Status>().notNull(),
		activity: text('activity').notNull().default(''),
		task: text('task').notNull().default(''),
		note: text('note').notNull().default(''),
		depth: integer('depth').notNull().default(0),
		/** Hash of the per-session MCP bearer token. */
		mcpTokenHash: text('mcp_token_hash'),
		startedAt: integer('started_at'),
		endedAt: integer('ended_at'),
		lastEventAt: integer('last_event_at'),
		createdAt: time('created_at')
	},
	(t) => [index('sessions_run').on(t.runId)]
);

export const tasks = sqliteTable(
	'tasks',
	{
		id: id(),
		runId: text('run_id')
			.notNull()
			.references(() => runs.id, { onDelete: 'cascade' }),
		/** Stable identity of a unit of work, so scheduling it twice is impossible. */
		key: text('key').notNull(),
		kind: text('kind').notNull(),
		round: integer('round').notNull(),
		sessionId: text('session_id')
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		parentTaskId: text('parent_task_id'),
		title: text('title').notNull(),
		instructions: text('instructions').notNull(),
		status: text('status').$type<Status>().notNull(),
		attempt: integer('attempt').notNull().default(1),
		result: text('result', { mode: 'json' }).$type<Record<string, unknown> | null>(),
		error: text('error'),
		createdAt: time('created_at'),
		updatedAt: time('updated_at')
	},
	(t) => [uniqueIndex('tasks_key').on(t.runId, t.key), index('tasks_session').on(t.sessionId), index('tasks_status').on(t.status), index('tasks_parent').on(t.parentTaskId)]
);

export const turns = sqliteTable(
	'turns',
	{
		id: id(),
		taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
		sessionId: text('session_id')
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		prompt: text('prompt').notNull(),
		status: text('status').$type<Status>().notNull(),
		jobDir: text('job_dir').notNull(),
		pid: integer('pid'),
		offset: integer('offset').notNull().default(0),
		exitCode: integer('exit_code'),
		/** Cumulative provider counters before this turn, for turn-level differences. */
		baseline: text('baseline', { mode: 'json' }).$type<Record<string, unknown> | null>(),
		startedAt: integer('started_at'),
		endedAt: integer('ended_at'),
		createdAt: time('created_at')
	},
	(t) => [index('turns_session').on(t.sessionId), index('turns_status').on(t.status), index('turns_task').on(t.taskId)]
);

export const messages = sqliteTable('messages', {
	id: id(),
	runId: text('run_id'),
	sessionId: text('session_id')
		.notNull()
		.references(() => sessions.id, { onDelete: 'cascade' }),
	sender: text('sender').notNull(),
	content: text('content').notNull(),
	status: text('status').$type<'queued' | 'delivered'>().notNull(),
	createdAt: time('created_at'),
	deliveredAt: integer('delivered_at')
}, (t) => [index('messages_run').on(t.runId, t.status)]);

export const events = sqliteTable(
	'events',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		runId: text('run_id').references(() => runs.id, { onDelete: 'cascade' }),
		sessionId: text('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
		turnId: text('turn_id'),
		type: text('type').notNull(),
		payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
		dedupeKey: text('dedupe_key'),
		ts: time('ts')
	},
	(t) => [uniqueIndex('events_dedupe').on(t.dedupeKey), index('events_run').on(t.runId), index('events_session').on(t.sessionId)]
);

export const handoffs = sqliteTable(
	'handoffs',
	{
		id: id(),
		runId: text('run_id')
			.notNull()
			.references(() => runs.id, { onDelete: 'cascade' }),
		taskId: text('task_id').notNull(),
		fromSessionId: text('from_session_id').notNull(),
		toSessionId: text('to_session_id'),
		payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
		createdAt: time('created_at')
	},
	(t) => [uniqueIndex('handoffs_task').on(t.taskId)]
);

export const evidence = sqliteTable(
	'evidence',
	{
		runId: text('run_id')
			.notNull()
			.references(() => runs.id, { onDelete: 'cascade' }),
		round: integer('round').notNull(),
		status: text('status').$type<'running' | 'done' | 'failed'>().notNull(),
		diff: text('diff').notNull().default(''),
		files: text('files', { mode: 'json' }).$type<string[]>().notNull(),
		checks: text('checks', { mode: 'json' }).$type<{ command: string; exitCode: number; output: string }[]>().notNull(),
		problems: text('problems', { mode: 'json' }).$type<string[]>().notNull(),
		createdAt: time('created_at')
	},
	(t) => [primaryKey({ columns: [t.runId, t.round] })]
);

export const usageRecords = sqliteTable(
	'usage_records',
	{
		/** Provider-specific deduplication key; replaying an event updates the same row. */
		key: text('key').primaryKey(),
		sessionId: text('session_id')
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		runId: text('run_id'),
		turnId: text('turn_id'),
		provider: text('provider').$type<Provider>().notNull(),
		model: text('model').notNull(),
		machineId: text('machine_id').notNull(),
		projectId: text('project_id'),
		workflowId: text('workflow_id'),
		input: integer('input'),
		output: integer('output'),
		cachedInput: integer('cached_input'),
		cacheCreation: integer('cache_creation'),
		reasoning: integer('reasoning'),
		total: integer('total'),
		costUsd: real('cost_usd'),
		contextUsed: integer('context_used'),
		contextWindow: integer('context_window'),
		/** False while a turn is still streaming. */
		final: integer('final', { mode: 'boolean' }).notNull(),
		ts: time('ts')
	},
	(t) => [index('usage_session').on(t.sessionId), index('usage_run').on(t.runId), index('usage_ts').on(t.ts)]
);

export const usageRaw = sqliteTable('usage_raw', {
	key: text('key').primaryKey(),
	sessionId: text('session_id')
		.notNull()
		.references(() => sessions.id, { onDelete: 'cascade' }),
	payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
	ts: time('ts')
});

export const quotas = sqliteTable(
	'quotas',
	{
		provider: text('provider').$type<Provider>().notNull(),
		machineId: text('machine_id').notNull(),
		name: text('name').notNull(),
		usedPercent: real('used_percent'),
		remainingPercent: real('remaining_percent'),
		resetsAt: integer('resets_at'),
		observedAt: time('observed_at')
	},
	(t) => [primaryKey({ columns: [t.provider, t.machineId, t.name] })]
);

export const permissions = sqliteTable('permissions', {
	id: id(),
	runId: text('run_id'),
	sessionId: text('session_id')
		.notNull()
		.references(() => sessions.id, { onDelete: 'cascade' }),
	tool: text('tool').notNull(),
	input: text('input', { mode: 'json' }).$type<unknown>(),
	status: text('status').$type<'pending' | 'allowed' | 'denied' | 'expired'>().notNull(),
	createdAt: time('created_at'),
	resolvedAt: integer('resolved_at')
}, (t) => [index('permissions_run').on(t.runId)]);

export const skills = sqliteTable(
	'skills',
	{
		id: id(),
		machineId: text('machine_id').notNull(),
		name: text('name').notNull(),
		description: text('description').notNull(),
		category: text('category').notNull().default(''),
		path: text('path').notNull(),
		realPath: text('real_path').notNull(),
		scope: text('scope').$type<'user' | 'project' | 'registry'>().notNull(),
		source: text('source').notNull(),
		hash: text('hash').notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		hasScripts: integer('has_scripts', { mode: 'boolean' }).notNull().default(false),
		compatibility: text('compatibility', { mode: 'json' }).$type<Record<string, unknown>>().notNull()
	},
	(t) => [uniqueIndex('skills_path').on(t.machineId, t.path)]
);

export const skillAssignments = sqliteTable(
	'skill_assignments',
	{
		skillId: text('skill_id')
			.notNull()
			.references(() => skills.id, { onDelete: 'cascade' }),
		scope: text('scope').$type<'project' | 'workflow' | 'role'>().notNull(),
		targetId: text('target_id').notNull()
	},
	(t) => [primaryKey({ columns: [t.skillId, t.scope, t.targetId] })]
);

export const sessionSkills = sqliteTable(
	'session_skills',
	{
		sessionId: text('session_id')
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		skillId: text('skill_id').notNull(),
		name: text('name').notNull(),
		hash: text('hash').notNull(),
		delivery: text('delivery').notNull(),
		ts: time('ts')
	},
	(t) => [primaryKey({ columns: [t.sessionId, t.skillId] })]
);

export const worktrees = sqliteTable('worktrees', {
	id: id(),
	runId: text('run_id')
		.notNull()
		.references(() => runs.id, { onDelete: 'cascade' }),
	sessionId: text('session_id'),
	machineId: text('machine_id').notNull(),
	repoPath: text('repo_path').notNull(),
	path: text('path').notNull(),
	branch: text('branch').notNull(),
	base: text('base').notNull(),
	createdAt: time('created_at')
});

export const memory = sqliteTable(
	'memory',
	{
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		section: text('section').notNull(),
		content: text('content').notNull(),
		updatedAt: time('updated_at')
	},
	(t) => [primaryKey({ columns: [t.projectId, t.section] })]
);
