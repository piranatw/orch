import { and, eq } from 'drizzle-orm';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { PERMISSION_MODES, PROVIDERS, ROLE_KINDS, type RoleKind, type Workflow, type WorkflowDefinition } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import { newId, type Store } from '../store.ts';
import { BUILTIN_WORKFLOWS, ROLE_INSTRUCTIONS } from './presets.ts';

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

const roleSchema = z.object({
	id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/i, 'Role ids use letters, digits and hyphens'),
	kind: z.enum(ROLE_KINDS),
	name: z.string().min(1).max(60),
	machineId: z.string().min(1),
	provider: z.enum(PROVIDERS),
	model: z.string().max(80),
	reasoning: z.string().max(20),
	skills: z.array(z.string()).max(30),
	instructions: z.string().max(8000),
	permission: z.enum(PERMISSION_MODES).optional(),
	cwd: z.string().refine((p) => !p || posix.isAbsolute(p), 'Working directory must be absolute').optional()
});

const definitionSchema = z.object({
	team: z.object({
		mode: z.enum(['team', 'solo', 'manual']),
		orchestrator: roleSchema,
		planner: roleSchema.nullable(),
		workers: z.array(roleSchema).max(12),
		reviewer: roleSchema.nullable(),
		fastPath: z.boolean()
	}),
	policies: z.object({
		maxConcurrency: z.number().int().min(1).max(8),
		maxDepth: z.number().int().min(1).max(4),
		maxAgents: z.number().int().min(1).max(30),
		maxCorrectionRounds: z.number().int().min(0).max(5),
		maxRuntimeMinutes: z.number().min(0.01).max(1440),
		maxTotalTokens: z.number().int().min(0),
		workerAccess: z.enum(['read-only', 'edit']),
		isolation: z.enum(['auto', 'worktree', 'shared']),
		contextSharing: z.enum(['summary', 'summary+diff']),
		delegationRules: z.string().max(4000),
		reviewPolicy: z.string().max(4000),
		completionCriteria: z.string().max(4000),
		checkCommands: z.array(z.string().min(1).max(500)).max(10)
	})
});

/** Checks shape and internal consistency, and fixes each role's kind to its slot. */
export function parseDefinition(input: unknown): WorkflowDefinition {
	const parsed = definitionSchema.safeParse(input);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw fail(`${issue.path.join('.')}: ${issue.message}`);
	}
	const { team, policies } = parsed.data;
	if (team.mode === 'team' && !team.workers.length) throw fail('Add at least one implementer, or use solo mode');
	team.orchestrator.kind = 'orchestrator';
	if (team.planner) team.planner.kind = 'planner';
	if (team.reviewer) team.reviewer.kind = 'reviewer';
	team.workers.forEach((w) => (w.kind = 'implementer'));
	const ids = [team.orchestrator, team.planner, ...team.workers, team.reviewer].flatMap((r) => (r ? [r.id] : []));
	if (new Set(ids).size !== ids.length) throw fail('Each role needs its own id');
	return { team, policies };
}

export class Workflows {
	constructor(
		private store: Store,
		private home: string
	) {}

	/** Instructions given to newly added roles. */
	roleDefaults(): Record<RoleKind, string> {
		return { ...ROLE_INSTRUCTIONS, ...this.store.setting<Partial<Record<RoleKind, string>>>('roleInstructions', {}) };
	}

	setRoleDefaults(input: Record<string, unknown>): Record<RoleKind, string> {
		const next = this.roleDefaults();
		for (const kind of ROLE_KINDS) {
			const value = input[kind];
			if (typeof value === 'string') next[kind] = value.slice(0, 8000);
		}
		this.store.setSetting('roleInstructions', next);
		this.snapshotRoles();
		return next;
	}

	/** Readable copies under harness/; SQLite holds the live values. */
	private snapshotRoles(): void {
		const dir = join(this.home, 'harness');
		mkdirSync(dir, { recursive: true });
		for (const [kind, text] of Object.entries(this.roleDefaults())) writeFileSync(join(dir, `${kind}.md`), `${text}\n`);
	}

	seed(): void {
		this.snapshotRoles();
		for (const preset of BUILTIN_WORKFLOWS) {
			if (this.store.db.select().from(t.workflows).where(eq(t.workflows.id, preset.id)).get()) continue;
			this.insert(preset.id, preset.name, preset.description, preset.definition, true);
		}
	}

	private insert(id: string, name: string, description: string, definition: WorkflowDefinition, builtin: boolean) {
		this.store.db.transaction((tx) => {
			tx.insert(t.workflows).values({ id, name, description, builtin, version: 1 }).run();
			tx.insert(t.workflowVersions).values({ workflowId: id, version: 1, definition, createdAt: Date.now() }).run();
		});
	}

	get(id: string, version?: number): Workflow {
		const row = this.store.db.select().from(t.workflows).where(eq(t.workflows.id, id)).get();
		if (!row) throw fail('Unknown workflow', 404);
		const wanted = version ?? row.version;
		const found = this.store.db
			.select()
			.from(t.workflowVersions)
			.where(and(eq(t.workflowVersions.workflowId, id), eq(t.workflowVersions.version, wanted)))
			.get();
		if (!found) throw fail('Unknown workflow version', 404);
		// Refresh display names only for untouched built-ins. Saved versions and edits stay intact.
		const preset = row.builtin && row.version === 1 ? BUILTIN_WORKFLOWS.find(p => p.id === id) : undefined;
		return { ...row, name: preset?.name ?? row.name, description: preset?.description ?? row.description, version: wanted, definition: found.definition };
	}

	list(): Workflow[] {
		return this.store.db.select().from(t.workflows).all().map((w) => this.get(w.id));
	}

	create(name: string, description: string, definition: unknown): Workflow {
		if (!name?.trim()) throw fail('A name is required');
		const id = newId('wf');
		this.insert(id, name.trim(), description ?? '', parseDefinition(definition), false);
		this.changed(id);
		return this.get(id);
	}

	/** Every save is a new version, so runs that already started keep theirs. */
	save(id: string, patch: { name?: string; description?: string; definition: unknown }): Workflow {
		const current = this.get(id);
		const definition = parseDefinition(patch.definition);
		const version = current.version + 1;
		this.store.db.transaction((tx) => {
			tx.insert(t.workflowVersions).values({ workflowId: id, version, definition, createdAt: Date.now() }).run();
			tx.update(t.workflows)
				.set({ version, name: patch.name?.trim() || current.name, description: patch.description ?? current.description })
				.where(eq(t.workflows.id, id))
				.run();
		});
		this.changed(id);
		return this.get(id);
	}

	delete(id: string): void {
		if (this.get(id).builtin) throw fail('Built-in examples can be edited but not deleted');
		this.store.db.delete(t.workflows).where(eq(t.workflows.id, id)).run();
		this.changed(id);
	}

	export() {
		return {
			format: 'agent-workspace.workflows',
			version: 1,
			workflows: this.list().map((w) => ({ name: w.name, description: w.description, definition: w.definition }))
		};
	}

	import(data: unknown): Workflow[] {
		const parsed = z
			.object({
				format: z.literal('agent-workspace.workflows'),
				workflows: z.array(z.object({ name: z.string().min(1), description: z.string().default(''), definition: z.unknown() })).max(50)
			})
			.safeParse(data);
		if (!parsed.success) throw fail('This is not a workflow export');
		// Validate everything first so a bad entry imports nothing.
		parsed.data.workflows.forEach((w) => parseDefinition(w.definition));
		return parsed.data.workflows.map((w) => this.create(w.name, w.description, w.definition));
	}

	/** SQLite owns the live state; these files are readable snapshots without secrets. */
	private changed(id: string): void {
		writeFileSync(join(this.home, 'config', 'workflows.json'), JSON.stringify(this.export(), null, 2), { mode: 0o600 });
		this.store.bus.publish({ topic: 'workflow', id });
	}
}
