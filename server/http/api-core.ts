// Authentication, machines, files, projects and terminals.

import { and, desc, eq } from 'drizzle-orm';
import { posix } from 'node:path';
import { hostname } from 'node:os';
import { statusArgs } from '../../shared/login.ts';
import { PROVIDERS, PROVIDER_LABEL, TERMINAL_STATUSES, type FolderInfo } from '../../shared/types.ts';
import type { App } from '../app.ts';
import * as t from '../db/schema.ts';
import * as git from '../git/service.ts';
import { parseDefinition } from '../harness/workflows.ts';
import { confine } from '../security/paths.ts';
import { newId, publicSession } from '../store.ts';
import { httpError, type Router } from './router.ts';

const need = (value: unknown, name: string): string => {
	if (typeof value !== 'string' || !value) throw httpError(400, `${name} is required`);
	return value;
};

export function registerCore(app: App, router: Router): void {
	const { auth, machines, files, terminals, store } = app;
	const { db, bus } = store;

	router.add('GET', '/api/auth/me', ({ req }) => ({
		tokenRequired: auth.tokenRequired,
		authenticated: auth.isAuthenticated(req),
		terminalUnlocked: auth.terminalUnlocked(req)
	}), { public: true });
	router.add('POST', '/api/auth/login', ({ body, res }) => {
		if (!auth.login(String(body.token ?? ''), res)) throw httpError(401, 'That access token is not valid');
		return { ok: true };
	}, { public: true });
	router.add('POST', '/api/auth/logout', ({ req, res }) => (auth.logout(req, res), { ok: true }));
	router.add('POST', '/api/auth/unlock-terminal', ({ req, body }) => {
		if (!auth.unlockTerminal(req, String(body.token ?? ''))) throw httpError(401, 'That access token is not valid');
		return { ok: true };
	});

	// Machines
	router.add('GET', '/api/machines', () => {
		machines.refresh();
		return machines.list();
	});
	router.add('GET', '/api/machines/aliases', () => machines.aliases());
	// A machine profile names executables and opens folders, so it needs the same unlock as a shell.
	router.add('POST', '/api/machines', ({ body }) => machines.create(body as never), { terminal: true });
	router.add('PUT', '/api/machines/:id', ({ params, body }) => machines.update(params.id, body as never), { terminal: true });
	router.add('DELETE', '/api/machines/:id', ({ params }) => (machines.delete(params.id), { ok: true }));
	router.add('POST', '/api/machines/:id/test', ({ params }) => machines.test(params.id));
	router.add('POST', '/api/machines/:id/detect', ({ params }) => machines.detect(params.id));
	router.add('POST', '/api/machines/:id/trust', ({ params, body }) => {
		machines.trustHostKey(params.id, need(body.hostKey, 'hostKey'));
		return machines.test(params.id);
	});
	router.add('POST', '/api/machines/:id/quota', ({ params }) => machines.refreshQuota(params.id));

	// Authentication output can contain account details. Only return the exit status.
	router.add('POST', '/api/machines/:id/provider/:provider/:action', async ({ params }) => {
		const provider = PROVIDERS.find((p) => p === params.provider);
		if (!provider) throw httpError(400, 'Unknown provider');
		const host = machines.host(params.id);
		if (params.action === 'login') {
			return publicSession(await terminals.create({
				machineId: params.id, cwd: host.machine.roots[0] || host.machine.defaultCwd,
				name: 'Sign in · ' + PROVIDER_LABEL[provider], provider, login: true
			}));
		}
		if (params.action !== 'status') throw httpError(404, 'Unknown action');
		const cli = await machines.cli(params.id, provider);
		if (!cli.available || !cli.path) throw httpError(409, cli.error || 'CLI unavailable');
		const result = await host.exec([cli.path, ...statusArgs[provider]], { timeoutMs: 15000 });
		return { signedIn: result.code === 0, hostname: host.machine.kind === 'local' ? hostname() : null };
	}, { terminal: true });

	router.add('POST', '/api/projects/prepare', async ({ body }) => {
		const host = machines.host(need(body.machineId, 'machineId'));
		const parent = await confine(host, need(body.parent, 'parent'));
		const name = need(body.name, 'name').trim();
		if (!/^[\w][\w .-]{0,127}$/.test(name)) throw httpError(400, 'Choose a simple folder name without slashes');
		const path = posix.join(parent, name);
		if (await confine(host, path) !== path || await host.stat(path)) throw httpError(409, 'Choose a new folder name');
		const url = body.url ? need(body.url, 'url').trim() : '';
		if (url && !/^(?:https:\/\/[\w.-]+\/|git@[\w.-]+:)[\w.-]+(?:\/[\w.-]+)+$/.test(url)) {
			throw httpError(400, 'Use an HTTPS or git@host:owner/repo URL without credentials');
		}
		const made = await host.exec(['mkdir', path]);
		if (made.code !== 0) throw httpError(409, 'Cannot create folder here');
		if (url) {
			const cloned = await host.exec(['git', 'clone', '--', url, path], {
				env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes' }, timeoutMs: 180000
			});
			if (cloned.code !== 0) throw httpError(409, 'Clone failed. Check repository access on this computer. The new folder remains on disk.');
		}
		return { path };
	}, { terminal: true });

	// Files
	router.add('GET', '/api/files', ({ query }) => files.list(need(query.get('machine'), 'machine'), need(query.get('path'), 'path')));
	router.add('GET', '/api/files/content', ({ query }) => files.read(need(query.get('machine'), 'machine'), need(query.get('path'), 'path')));
	router.add('PUT', '/api/files/content', ({ body }) =>
		files.write(need(body.machine, 'machine'), need(body.path, 'path'), String(body.content ?? ''), body.expectedMtime));
	router.add('POST', '/api/files/create', ({ body }) => files.create(need(body.machine, 'machine'), need(body.path, 'path'), body.type === 'dir' ? 'dir' : 'file'));
	router.add('POST', '/api/files/rename', ({ body }) => files.rename(need(body.machine, 'machine'), need(body.from, 'from'), need(body.to, 'to')));
	router.add('POST', '/api/files/delete', ({ body }) => files.remove(need(body.machine, 'machine'), need(body.path, 'path'), body.confirm === true));
	router.add('POST', '/api/files/upload', ({ query, raw }) =>
		files.upload(need(query.get('machine'), 'machine'), need(query.get('dir'), 'dir'), need(query.get('name'), 'name'), raw, query.get('overwrite') === '1'));
	router.add('GET', '/api/files/download', async ({ query, res }) => {
		const file = await files.download(need(query.get('machine'), 'machine'), need(query.get('path'), 'path'));
		res.writeHead(200, {
			'Content-Type': 'application/octet-stream',
			'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`
		});
		res.end(file.data);
	});
	router.add('POST', '/api/files/transfer', ({ body }) => {
		if (body.confirm !== true) throw httpError(400, 'Cross-machine transfers must be confirmed');
		return files.transfer(need(body.fromMachine, 'fromMachine'), need(body.fromPath, 'fromPath'), need(body.toMachine, 'toMachine'), need(body.toDir, 'toDir'), body.overwrite === true);
	});
	router.add('GET', '/api/files/search', ({ query }) =>
		files.search(need(query.get('machine'), 'machine'), need(query.get('path'), 'path'), query.get('q') ?? '', query.get('mode') === 'content' ? 'content' : 'name'));

	// Workspaces (opened folders) and projects
	async function folder(machineId: string, path: string): Promise<string> {
		const host = machines.host(machineId);
		const real = await confine(host, path);
		if ((await host.stat(real))?.type !== 'dir') throw httpError(400, 'That folder does not exist');
		return real;
	}
	/** One project per machine and real folder, however its path was written. */
	async function projectAt(machineId: string, real: string) {
		const rows = db.select().from(t.projects).where(eq(t.projects.machineId, machineId)).all();
		const exact = rows.find((p) => p.path === real);
		if (exact) return exact;
		const host = machines.host(machineId);
		for (const row of rows) {
			// An older project may have been saved through a link; it is the same folder.
			if ((await confine(host, row.path).catch(() => null)) === real) return row;
		}
		return undefined;
	}
	async function describeFolder(machineId: string, path: string): Promise<FolderInfo> {
		const real = await folder(machineId, path);
		const host = machines.host(machineId);
		const info: FolderInfo = { machineId, path: real, git: false, branch: null };
		if (await git.repoRoot(host, real)) return { ...info, git: true, branch: await git.currentBranch(host, real) };
		if (await host.stat(posix.join(real, '.git'))) info.error = 'This folder has a .git entry that Git cannot read';
		return info;
	}
	router.add('GET', '/api/folders', ({ query }) => describeFolder(need(query.get('machine'), 'machine'), need(query.get('path'), 'path')));
	router.add('GET', '/api/projects/:id/folder', ({ params }) => {
		const row = db.select().from(t.projects).where(eq(t.projects.id, params.id)).get();
		if (!row) throw httpError(404, 'Unknown project');
		return describeFolder(row.machineId, row.path);
	});
	router.add('GET', '/api/workspaces', () => db.select().from(t.workspaces).all());
	router.add('POST', '/api/workspaces', async ({ body }) => {
		const machineId = need(body.machineId, 'machineId');
		const path = await folder(machineId, need(body.path, 'path'));
		db.insert(t.workspaces)
			.values({ id: newId('w'), machineId, path, name: body.name || posix.basename(path), createdAt: Date.now() })
			.onConflictDoNothing()
			.run();
		return db.select().from(t.workspaces).where(and(eq(t.workspaces.machineId, machineId), eq(t.workspaces.path, path))).get();
	});
	router.add('DELETE', '/api/workspaces/:id', ({ params }) => (db.delete(t.workspaces).where(eq(t.workspaces.id, params.id)).run(), { ok: true }));

	// Keep project IDs for run history and worktrees, even after removal from the workspace.
	router.add('GET', '/api/projects', ({ query }) => db.select().from(t.projects).all().flatMap((project) => {
		const visibility = store.projectVisibility(project.id);
		if (visibility === 'removed' || (visibility === 'archived' && query.get('includeArchived') !== '1')) return [];
		return [{ ...project, archived: visibility === 'archived' }];
	}));
	router.add('POST', '/api/projects/:id/visibility', ({ params, body }) => {
		const id = params.id;
		const row = db.select().from(t.projects).where(eq(t.projects.id, id)).get();
		if (!row || store.projectVisibility(id) === 'removed') throw httpError(404, 'Unknown project');
		const state = body.visibility;
		if (state !== 'active' && state !== 'archived' && state !== 'removed') throw httpError(400, 'Invalid project visibility');
		if (state === 'removed' && body.confirm !== true) throw httpError(400, 'Confirm project removal first');
		if (state !== 'active') {
			const runs = db.select({ status: t.runs.status }).from(t.runs).where(eq(t.runs.projectId, id)).all();
			const sessions = db.select({ status: t.sessions.status }).from(t.sessions).where(eq(t.sessions.projectId, id)).all();
			if ([...runs, ...sessions].some((r) => !TERMINAL_STATUSES.includes(r.status))) {
				throw httpError(409, 'Finish or stop active tasks and terminals in this project first.');
			}
			db.delete(t.workspaces).where(and(eq(t.workspaces.machineId, row.machineId), eq(t.workspaces.path, row.path))).run();
		}
		store.setProjectVisibility(id, state);
		return { ok: true };
	});
	router.add('POST', '/api/projects', async ({ body }) => {
		const machineId = need(body.machineId, 'machineId');
		const path = await folder(machineId, need(body.path, 'path'));
		const existing = await projectAt(machineId, path);
		if (existing) {
			if (store.projectVisibility(existing.id) !== 'active') store.setProjectVisibility(existing.id, 'active');
			return existing;
		}
		const id = newId('p');
		db.insert(t.projects).values({ id, machineId, path, name: body.name || posix.basename(path), createdAt: Date.now() }).run();
		bus.publish({ topic: 'project', id });
		return db.select().from(t.projects).where(eq(t.projects.id, id)).get();
	});
	router.add('PUT', '/api/projects/:id', ({ req, params, body }) => {
		if (body.defaultDefinition) {
			const definition = parseDefinition(body.defaultDefinition);
			if (definition.policies.checkCommands.length && !auth.terminalUnlocked(req)) {
				throw httpError(423, 'Unlock terminals first: verification commands run on the machine');
			}
		}
		db.update(t.projects)
			.set({
				...(typeof body.name === 'string' && body.name ? { name: body.name } : {}),
				...('defaultWorkflowId' in body ? { defaultWorkflowId: body.defaultWorkflowId } : {}),
				...('defaultDefinition' in body ? { defaultDefinition: body.defaultDefinition } : {})
			})
			.where(eq(t.projects.id, params.id))
			.run();
		bus.publish({ topic: 'project', id: params.id });
		return db.select().from(t.projects).where(eq(t.projects.id, params.id)).get();
	});
	router.add('GET', '/api/projects/:id/memory', ({ params }) => store.memory(params.id));
	router.add('PUT', '/api/projects/:id/memory', ({ params, body }) => {
		store.setMemory(params.id, need(body.section, 'section'), String(body.content ?? ''));
		return store.memory(params.id);
	});

	// Sessions and terminals
	router.add('GET', '/api/sessions', async ({ query }) => {
		if (query.get('refresh') === '1') await terminals.refreshAll();
		const runId = query.get('run');
		return db
			.select()
			.from(t.sessions)
			.where(runId ? eq(t.sessions.runId, runId) : undefined)
			.orderBy(desc(t.sessions.createdAt))
			.limit(500)
			.all()
			.map(publicSession);
	});
	router.add('POST', '/api/terminals', async ({ body }) =>
		publicSession(
			await terminals.create({
				machineId: need(body.machineId, 'machineId'),
				cwd: need(body.cwd, 'cwd'),
				name: body.name,
				provider: body.provider ?? 'shell',
				model: body.model,
				reasoning: body.reasoning,
				projectId: body.projectId,
				resumeSessionId: body.resumeSessionId,
				cols: body.cols,
				rows: body.rows
			})
		), { terminal: true });
	router.add('POST', '/api/terminals/:id/interrupt', async ({ params }) => (await terminals.interrupt(params.id), { ok: true }), { terminal: true });
	router.add('POST', '/api/terminals/:id/terminate', async ({ params }) => (await terminals.terminate(params.id), { ok: true }), { terminal: true });
	router.add('GET', '/api/terminals/:id/attach-command', ({ params }) => ({ command: terminals.attachHint(params.id) }), { terminal: true });
	router.add('PUT', '/api/sessions/:id/name', ({ params, body }) => {
		store.updateSession(params.id, { name: need(body.name, 'name') });
		return { ok: true };
	});
}
