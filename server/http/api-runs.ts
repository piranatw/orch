// Runs, agents, permissions, usage and git.

import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { PERMISSION_MODES, PROVIDERS, type Run, type RunSummary, type RunTree, type TaskDraft } from '../../shared/types.ts';
import type { App } from '../app.ts';
import * as t from '../db/schema.ts';
import { rolesOf } from '../engine/engine.ts';
import { attach, projectFiles } from '../files/chat.ts';
import * as git from '../git/service.ts';
import { confine } from '../security/paths.ts';
import { redact } from '../security/redact.ts';
import { publicSession } from '../store.ts';
import { breakdown, records, runUsage, series, sum, type Dimension } from '../usage/aggregate.ts';
import { EVENT_PAGE, nextSeq } from './live.ts';
import { httpError, type Router } from './router.ts';

const DIMENSIONS: Dimension[] = ['provider', 'model', 'machine', 'project', 'workflow', 'session', 'run'];

const MAX_DRAFTS = 200;
const mode = z.enum(PERMISSION_MODES);
/** A draft may be unfinished; the team it holds is checked in full only when it is launched. */
const draftSchema = z.object({
	projectId: z.string().max(80).nullable(),
	prompt: z.string().max(40_000),
	attachments: z.array(z.string().max(2000)).max(50),
	execution: z.enum(['solo', 'auto', 'workflow']),
	workflowId: z.string().max(80).nullable(),
	lead: z.enum(PROVIDERS).nullable(),
	leadMode: mode,
	afterPlan: z.enum(['edit', 'auto']),
	workspace: z.enum(['worktree', 'shared']),
	modes: z.record(z.string().max(60), mode),
	custom: z.object({ team: z.record(z.string(), z.unknown()), policies: z.record(z.string(), z.unknown()) }).nullable(),
	policies: z.record(z.string(), z.unknown()).nullable()
});

export function registerRuns(app: App, router: Router): void {
	const { engine, store, changes, machines } = app;
	const { db } = store;

	const project = (id: string) => {
		const row = db.select().from(t.projects).where(eq(t.projects.id, id)).get();
		if (!row) throw httpError(404, 'Unknown project');
		return { ...row, defaultDefinition: row.defaultDefinition ?? null };
	};

	const chatSession = (id: string) => {
		const session = store.session(id);
		if (!session?.runId || !session.projectId) throw httpError(404, 'Unknown task session');
		return { session, runId: session.runId, target: project(session.projectId) };
	};
	router.add('GET', '/api/sessions/:id/files', async ({ params, query }) => {
		const { session, runId, target } = chatSession(params.id);
		const worker = changes.state(runId).workers?.[session.roleId];
		const host = machines.host(target.machineId);
		await confine(host, target.path);
		return projectFiles(worker ? machines.host(worker.machineId) : host, worker?.cwd ?? target.path, Boolean(worker), query.get('q') ?? '');
	});
	router.add('POST', '/api/sessions/:id/attachments', async ({ params, query, raw }) => {
		const { session } = chatSession(params.id);
		return attach(machines.host(session.machineId), query.get('name') ?? '', raw);
	});

	/** What the overview needs about a run, without its event history. */
	function summary(run: Run): RunSummary {
		const state = changes.state(run.id);
		const names = new Map(rolesOf(run.definition).map((r) => [r.id, r.name]));
		const trees: RunTree[] = Object.entries(state.workers ?? {}).map(([roleId, w]) => ({
			roleId,
			name: names.get(roleId) ?? roleId,
			kind: 'worker',
			machineId: w.machineId,
			path: w.path,
			branch: w.branch
		}));
		if (state.integration) {
			const target = db.select().from(t.projects).where(eq(t.projects.id, run.projectId)).get();
			trees.push({ roleId: 'integration', name: 'Combined changes', kind: 'integration', machineId: target?.machineId ?? 'local', path: state.integration, branch: `aw/${run.id}/integration` });
		}
		const evidence = changes.latestEvidence(run.id);
		const created = () => Boolean(db.select({ id: t.worktrees.id }).from(t.worktrees).where(eq(t.worktrees.runId, run.id)).get());
		return {
			...run,
			usage: runUsage(store, run.id).total,
			workspace: {
				mode: state.mode ?? 'none',
				branch: state.branch ?? null,
				trees,
				removed: Boolean(state.cleanedAt) || (!trees.length && created()),
				applied: Boolean(state.applied && (state.applied === state.measured?.commit || !evidence?.files.length)),
				writes: run.definition.policies.workerAccess === 'edit'
			},
			files: evidence?.files.length ?? 0,
			problems: Boolean(evidence?.problems.length)
		};
	}

	router.add('GET', '/api/runs', () => engine.list().map(summary));
	router.add('POST', '/api/runs/preview', async ({ body }) => {
		const target = project(String(body.projectId ?? ''));
		const resolved = engine.resolve(target, body as never);
		return { ...resolved, problems: await engine.validate(target, resolved.definition) };
	});
	router.add('POST', '/api/runs', ({ req, body }) => {
		if (body.workspace != null && !['worktree', 'shared'].includes(body.workspace)) throw httpError(400, 'workspace must be worktree or shared');
		if (body.afterPlan != null && !['edit', 'auto'].includes(body.afterPlan)) throw httpError(400, 'afterPlan must be edit or auto');
		const resolved = engine.resolve(project(String(body.projectId ?? '')), body as never);
		// Manual terminals and verification commands execute on the machine.
		if ((resolved.definition.team.mode === 'manual' || resolved.definition.policies.checkCommands.length) && !app.auth.terminalUnlocked(req)) {
			throw httpError(423, 'Unlock terminals first: this workflow runs commands directly');
		}
		return engine.launch(body as never);
	});
	const detail = (id: string) => {
		const run = engine.get(id);
		return {
			run,
			sessions: db.select().from(t.sessions).where(eq(t.sessions.runId, id)).orderBy(asc(t.sessions.createdAt)).all().map(publicSession),
			tasks: engine.tasks(id),
			handoffs: db.select().from(t.handoffs).where(eq(t.handoffs.runId, id)).all(),
			evidence: db.select().from(t.evidence).where(eq(t.evidence.runId, id)).orderBy(asc(t.evidence.round)).all(),
			workspace: changes.state(id),
			summary: summary(run),
			messages: db.select({ id: t.messages.id, sessionId: t.messages.sessionId, status: t.messages.status }).from(t.messages).where(eq(t.messages.runId, id)).all(),
			usage: runUsage(store, id),
			// When each agent was working, for the timeline. Prompts and process details stay on the server.
			turns: db
				.select({ sessionId: t.turns.sessionId, kind: t.tasks.kind, round: t.tasks.round, status: t.turns.status, startedAt: t.turns.startedAt, endedAt: t.turns.endedAt })
				.from(t.turns)
				.innerJoin(t.tasks, eq(t.turns.taskId, t.tasks.id))
				.where(eq(t.tasks.runId, id))
				.orderBy(asc(t.turns.createdAt))
				.all()
		};
	};
	router.add('GET', '/api/runs/:id', ({ params }) => detail(params.id));
	// Everything an open task needs, in one answer.
	router.add('GET', '/api/runs/:id/view', ({ params, query }) => ({
		seq: nextSeq(),
		detail: detail(params.id),
		events: store.events({ runId: params.id, after: Number(query.get('after')) || 0, limit: EVENT_PAGE })
	}));
	router.add('POST', '/api/runs/:id/cancel', ({ params }) => (engine.cancel(params.id), engine.get(params.id)));
	router.add('POST', '/api/runs/:id/resume', ({ params }) => engine.resume(params.id));
	router.add('POST', '/api/runs/:id/approve', ({ params, body }) => {
		if (!Number.isInteger(body.version)) throw httpError(400, 'version of the approved plan is required');
		if (body.permission != null && !['edit', 'auto'].includes(body.permission)) throw httpError(400, 'permission must be edit or auto');
		return engine.approve(params.id, body.version, body.permission ?? undefined);
	});
	router.add('POST', '/api/runs/:id/resume-without-plan', ({ params }) => engine.resumeWithoutPlan(params.id));
	router.add('POST', '/api/runs/:id/apply', ({ params, body }) => {
		if (body.confirm !== true) throw httpError(400, 'Applying changes must be confirmed');
		if (engine.get(params.id).status !== 'completed') throw httpError(409, 'Only a verified run can be applied');
		return engine.apply(params.id, body.reviewedAt);
	});
	router.add('POST', '/api/runs/:id/cleanup', async ({ params, body }) => {
		if (body.confirm !== true) throw httpError(400, 'Removing worktrees must be confirmed');
		const run = engine.get(params.id);
		if (!['completed', 'failed', 'interrupted'].includes(run.status)) throw httpError(409, 'The run is still active');
		await engine.cleanup(params.id);
		return { ok: true };
	});
	router.add('POST', '/api/sessions/:id/permission', ({ params, body }) => {
		if (!PERMISSION_MODES.includes(body.permission)) throw httpError(400, `permission must be one of ${PERMISSION_MODES.join(', ')}`);
		return engine.setPermission(params.id, body.permission);
	});

	// Tasks that are not started yet. Stored on the server so a reload keeps them.
	const drafts = () => store.setting<TaskDraft[]>('taskDrafts', []);
	const saveDrafts = (next: TaskDraft[], id: string) => {
		store.setSetting('taskDrafts', next);
		store.bus.publish({ topic: 'draft', id });
	};
	router.add('GET', '/api/drafts', () => drafts());
	router.add('PUT', '/api/drafts/:id', ({ params, body }) => {
		const parsed = draftSchema.safeParse(body);
		if (!parsed.success) throw httpError(400, `Draft: ${parsed.error.issues[0].path.join('.')}: ${parsed.error.issues[0].message}`);
		const others = drafts().filter((d) => d.id !== params.id);
		if (others.length >= MAX_DRAFTS) throw httpError(409, `There are already ${MAX_DRAFTS} drafts. Delete some first.`);
		const draft = { ...parsed.data, id: params.id, prompt: redact(parsed.data.prompt), updatedAt: Date.now() } as TaskDraft;
		saveDrafts([draft, ...others], params.id);
		return draft;
	});
	router.add('DELETE', '/api/drafts/:id', ({ params }) => {
		saveDrafts(drafts().filter((d) => d.id !== params.id), params.id);
		return { ok: true };
	});

	router.add('GET', '/api/events', ({ query }) =>
		store.events({
			runId: query.get('run') ?? undefined,
			sessionId: query.get('session') ?? undefined,
			after: Number(query.get('after')) || 0
		}));
	router.add('POST', '/api/sessions/:id/message', ({ params, body }) => engine.sendMessage(params.id, String(body.content ?? '')));
	router.add('POST', '/api/sessions/:id/steer', ({ params, body }) => engine.steer(params.id, String(body.content ?? '')));
	router.add('POST', '/api/sessions/:id/queue', ({ params, body }) => {
		if (typeof body.id !== 'string') throw httpError(400, 'id of the queued message is required');
		if (body.cancel !== true && typeof body.content !== 'string') throw httpError(400, 'content or cancel: true is required');
		return engine.changeQueued(params.id, body.id, body.cancel === true ? { cancel: true } : { content: body.content });
	});
	router.add('POST', '/api/sessions/:id/provider', ({ params, body }) => {
		if (body.confirm !== true) throw httpError(400, 'Confirm the new provider first');
		return engine.switchProvider(params.id, body.provider);
	});
	router.add('POST', '/api/sessions/:id/model', ({ params, body }) => {
		if (typeof body.model !== 'string') throw httpError(400, "model must be a model id, or '' for the default");
		return engine.setModel(params.id, body.model);
	});
	router.add('POST', '/api/sessions/:id/stop', async ({ params, body }) => {
		await engine.stopSession(params.id, body.how === 'terminate' ? 'terminate' : 'interrupt');
		return { ok: true };
	});
	router.add('GET', '/api/permissions', () => engine.permissions());
	router.add('POST', '/api/permissions/:id', ({ params, body }) => {
		if (typeof body.allow !== 'boolean') throw httpError(400, 'allow must be true or false');
		return engine.decide(params.id, body.allow);
	});

	router.add('GET', '/api/usage', ({ query }) => {
		const number = (name: string) => (query.get(name) ? Number(query.get(name)) : undefined);
		const rows = records(store, { from: number('from'), to: number('to') });
		return {
			total: sum(rows),
			breakdowns: Object.fromEntries(DIMENSIONS.map((d) => [d, breakdown(rows, d)])),
			series: series(rows, query.get('bucket') === 'hour' ? 'hour' : 'day', Number(query.get('offset')) || 0),
			quotas: machines.quotas()
		};
	});

	// Git, read-only except for switching branches.
	async function repository(machineId: string | null, path: string | null) {
		if (!machineId || !path) throw httpError(400, 'machine and path are required');
		const host = machines.host(machineId);
		const dir = await confine(host, path);
		return { host, dir };
	}
	router.add('GET', '/api/git/status', async ({ query }) => {
		const { host, dir } = await repository(query.get('machine'), query.get('path'));
		return git.status(host, dir);
	});
	router.add('GET', '/api/git/log', async ({ query }) => {
		const { host, dir } = await repository(query.get('machine'), query.get('path'));
		const repo = await git.repoRoot(host, dir);
		return repo ? git.log(host, repo) : [];
	});
	router.add('GET', '/api/git/diff', async ({ query }) => {
		const { host, dir } = await repository(query.get('machine'), query.get('path'));
		const repo = await git.repoRoot(host, dir);
		const file = query.get('file');
		if (!repo || !file) throw httpError(400, 'file is required');
		const real = await confine(host, `${repo}/${file}`);
		return git.fileVersions(host, repo, real.slice(repo.length + 1));
	});
	router.add('POST', '/api/git/switch', async ({ body }) => {
		const { host, dir } = await repository(body.machine, body.path);
		const repo = await git.repoRoot(host, dir);
		if (!repo) throw httpError(400, 'Not a git repository');
		await git.switchBranch(host, repo, String(body.branch ?? ''));
		return git.status(host, repo);
	});
}
