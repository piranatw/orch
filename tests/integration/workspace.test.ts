// The workspace screens rely on these server rules: one project per folder, worktrees
// by default, a plan gate that only you can pass, private conversations and drafts.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Provider, Run, WorkflowDefinition } from '../../shared/types.ts';
import { BUILTIN_WORKFLOWS, role } from '../../server/harness/presets.ts';
import { threadOf } from '../../src/lib/domain/chat.ts';
import { locationOf } from '../../src/lib/domain/tasks.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;

const git = (dir: string, ...args: string[]) =>
	execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });

function makeRepo(name: string) {
	const dir = join(s.root, name);
	mkdirSync(dir);
	git(dir, 'init', '-q', '-b', 'main');
	writeFileSync(join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
}

async function project(path: string, machineId = 'local'): Promise<string> {
	const response = await s.api('POST', '/api/projects', { machineId, path });
	expect(response.status, JSON.stringify(response.data)).toBe(200);
	return response.data.id;
}

beforeAll(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
});
afterAll(() => s.close());
beforeEach(() => fixtures.control({}));

const preset = (id: string) => structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === id)!.definition);

function solo(change: (definition: WorkflowDefinition) => void = () => {}) {
	const definition = preset('solo-claude');
	change(definition);
	return definition;
}

function team(orchestrator: Provider, implementer: Provider, reviewer: Provider | null = null) {
	const definition = preset('claude-codex-gemini');
	definition.team.orchestrator = role('orchestrator', 'orchestrator', orchestrator);
	definition.team.workers = [role('worker-1', 'implementer', implementer, 'Implementer')];
	definition.team.reviewer = reviewer ? role('reviewer', 'reviewer', reviewer) : null;
	return definition;
}

async function launch(projectId: string, body: Record<string, unknown> = {}): Promise<Run> {
	const response = await s.api('POST', '/api/runs', { projectId, prompt: 'Make the change', definition: solo(), ...body });
	expect(response.status, JSON.stringify(response.data)).toBe(200);
	return response.data;
}

const detail = async (id: string) => (await s.api('GET', `/api/runs/${id}`)).data;
const runIs = (id: string, check: (data: any) => unknown, what: string) =>
	until(
		async () => {
			const data = await detail(id);
			return check(data) ? data : null;
		},
		45_000,
		what
	);
const finished = (id: string) => runIs(id, (d) => ['completed', 'failed', 'interrupted'].includes(d.run.status), `run ${id} to finish`);
const atGate = (id: string, version: number) =>
	runIs(id, (d) => d.summary.gate === 'approval' && d.summary.planVersion === version && d.run.status === 'waiting_input', `plan version ${version}`);
const settled = (id: string) => runIs(id, (d) => d.tasks.every((x: any) => ['completed', 'failed', 'interrupted'].includes(x.status)), 'all tasks to finish');
const pendingPermission = () =>
	until(async () => (await s.api('GET', '/api/permissions')).data.find((p: any) => p.status === 'pending'), 30_000, 'a permission request');
const callsSince = (n: number) => fixtures.invocations().slice(n);
const lead = (data: any) => data.sessions.find((x: any) => x.roleId === 'orchestrator');

describe('folder identity', () => {
	it('reuses a project for the same folder however it is written, and keeps machines apart', async () => {
		const repo = makeRepo('identity');
		symlinkSync(repo, join(s.root, 'identity-link'));
		const id = await project(repo);
		for (const other of [`${repo}/`, join(s.root, 'identity-link'), `${s.root}/identity-link/../identity`]) {
			expect(await project(other), other).toBe(id);
		}

		const local = (await s.api('GET', '/api/machines')).data.find((m: any) => m.id === 'local');
		const second = await s.api('POST', '/api/machines', { ...local, name: 'Second', defaultCwd: s.root, roots: [s.root] });
		expect(second.status, JSON.stringify(second.data)).toBe(200);
		expect(await project(repo, second.data.id)).not.toBe(id);
	});

	it('tells a Git repository from a plain folder', async () => {
		const repo = makeRepo('kind-git');
		mkdirSync(join(s.root, 'kind-plain'));
		const info = async (path: string) => (await s.api('GET', `/api/folders?machine=local&path=${encodeURIComponent(path)}`)).data;
		expect(await info(repo)).toMatchObject({ git: true, branch: 'main', path: repo });
		expect(await info(join(s.root, 'kind-plain'))).toMatchObject({ git: false, branch: null });
		expect((await s.api('GET', '/api/folders?machine=local&path=/etc')).status).not.toBe(200);

		const plain = await project(join(s.root, 'kind-plain'));
		const refused = await s.api('POST', '/api/runs', { projectId: plain, prompt: 'x', definition: solo(), workspace: 'worktree' });
		expect(refused.status).toBe(409);
		expect(refused.data.error).toContain('plain folder');
	});
});

describe('project visibility', () => {
	it('guards active work, preserves worktrees and reopens the same project after removal', async () => {
		const repo = makeRepo('visibility');
		const id = await project(repo);
		const change = (visibility: string, confirm = false) => s.api('POST', `/api/projects/${id}/visibility`, { visibility, confirm });
		const listed = async (all = false) => (await s.api('GET', '/api/projects' + (all ? '?includeArchived=1' : ''))).data.find((p: { id: string }) => p.id === id);
		const run = await launch(id);
		expect((await change('archived')).status).toBe(409);
		expect((await change('removed', true)).status).toBe(409);
		const data = await finished(run.id);
		expect((await change('archived')).status).toBe(200);
		expect(await listed()).toBeUndefined();
		expect(await listed(true)).toMatchObject({ archived: true });
		expect((await change('active')).status).toBe(200);
		expect((await change('removed')).status).toBe(400);
		expect(await listed()).toBeDefined();
		expect((await change('removed', true)).status).toBe(200);
		expect(await listed(true)).toBeUndefined();
		expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('base\n');
		expect(existsSync(data.summary.workspace.trees[0].path)).toBe(true);
		expect(await project(repo)).toBe(id);
		expect((await detail(run.id)).run.status).toBe('completed');
	});
});

describe('working location', () => {
	it('rejects stale reviews, a different target branch and unreviewed integration commits', async () => {
		const repo = makeRepo('changed-branches');
		const run = await launch(await project(repo));
		const data = await finished(run.id);
		const reviewedAt = data.evidence.at(-1).createdAt;
		const apply = (stamp = reviewedAt) => s.api('POST', `/api/runs/${run.id}/apply`, { confirm: true, reviewedAt: stamp });
		expect((await apply(reviewedAt - 1)).status).toBe(409);
		git(repo, 'switch', '-q', '-c', 'other');
		expect((await apply()).status).toBe(409);
		git(repo, 'switch', '-q', 'main');
		const path = data.summary.workspace.trees.find((tree: any) => tree.branch.endsWith('/integration')).path;
		writeFileSync(join(path, 'extra.txt'), 'unreviewed');
		git(path, 'add', 'extra.txt');
		git(path, 'commit', '-qm', 'after review');
		expect((await apply()).status).toBe(409);
		expect(git(repo, 'status', '--porcelain')).toBe('');
	});

	it('blocks failed follow-up checks even when the original run completed', async () => {
		const repo = makeRepo('failed-followup');
		const definition = solo((d) => { d.policies.checkCommands = ['test ! -e broken.txt']; });
		const run = await launch(await project(repo), { definition });
		const data = await finished(run.id);
		expect(data.run.status).toBe('completed');
		fixtures.control({ write: { orchestrator: { 'broken.txt': 'broken' } } });
		await s.api('POST', `/api/sessions/${lead(data).id}/message`, { content: 'Add broken.txt' });
		const updated = await runIs(run.id, (d) => d.evidence.at(-1)?.problems.length, 'the failed check');
		expect(updated.run.status).toBe('completed');
		expect((await s.api('POST', `/api/runs/${run.id}/apply`, { confirm: true })).status).toBe(409);
		expect(git(repo, 'status', '--porcelain')).toBe('');
	});

	it('reports a successful command that changed tracked files during verification', async () => {
		const repo = makeRepo('mutating-check');
		const definition = solo((d) => { d.policies.checkCommands = ['echo edited >> README.md']; });
		const run = await launch(await project(repo), { definition });
		const data = await finished(run.id);
		expect(data.evidence.at(-1).problems.join(' ')).toContain('changed during verification');
		expect(git(repo, 'status', '--porcelain')).toBe('');
	});

	it('searches only project files and stores device uploads outside the checkout', async () => {
		const repo = makeRepo('chat-files');
		const run = await launch(await project(repo));
		const data = await finished(run.id);
		const url = `/api/sessions/${lead(data).id}`;
		const cwd = data.summary.workspace.trees.find((t: any) => t.kind === 'worker').path;
		for (const name of ['.env.local', '.npmrc', 'read me.txt']) writeFileSync(join(cwd, name), 'private');
		symlinkSync(join(repo, 'README.md'), join(cwd, 'link.txt'));
		const listed = await s.api('GET', url + '/files?q=');
		expect(listed.data).toEqual(expect.arrayContaining(['README.md', 'solo.txt', 'read me.txt']));
		expect(listed.data).toHaveLength(3);
		expect((await s.api('GET', url + '/files?q=READ%20ME')).data).toEqual(['read me.txt']);
		const upload = (name: string) => s.api('POST', url + '/attachments?name=' + encodeURIComponent(name), Buffer.from('hello'));
		expect((await upload('../bad')).status).toBe(400);
		expect((await upload('.npmrc')).status).toBe(400);
		const first = await upload('my image.png');
		expect(first.status).toBe(200);
		expect(first.data.path.startsWith(join(s.dir, 'home', 'attachments') + '/')).toBe(true);
		expect(readFileSync(first.data.path, 'utf8')).toBe('hello');
		expect((await upload('my image.png')).data.path).not.toBe(first.data.path);
		expect(git(repo, 'status', '--porcelain')).toBe('');
	});

	it('isolates a solo task by default, applies only what is new, then forgets removed worktrees', async () => {
		const repo = makeRepo('isolated');
		const run = await launch(await project(repo));
		let data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(data.summary.workspace).toMatchObject({ mode: 'worktree', branch: 'main', applied: false, removed: false });
		expect(data.summary.workspace.trees.map((t: any) => t.branch)).toContain(`aw/${run.id}/integration`);
		expect(locationOf(data.summary)).toMatchObject({ kind: 'branch', text: `aw/${run.id.slice(4, 10)}/integration`, extra: 1 });
		expect(existsSync(join(repo, 'solo.txt')), 'the checkout is untouched before Apply').toBe(false);

		expect((await s.api('POST', `/api/runs/${run.id}/apply`, {})).status).toBe(400);
		expect((await s.api('POST', `/api/runs/${run.id}/apply`, { confirm: true })).data.files).toEqual(['solo.txt']);
		expect(readFileSync(join(repo, 'solo.txt'), 'utf8')).toBe('round 0\n');
		expect((await s.api('POST', `/api/runs/${run.id}/apply`, { confirm: true })).data.files).toEqual([]);

		fixtures.control({ write: { orchestrator: { 'more.txt': 'more\n' } } });
		const sessionId = lead(data).id;
		expect((await s.api('POST', `/api/sessions/${sessionId}/message`, { content: 'Also add more.txt' })).status).toBe(200);
		data = await runIs(run.id, (d) => d.evidence.at(-1)?.files.some((f: any) => (f.path ?? f) === 'more.txt'), 'the follow-up to be measured');
		expect(data.summary.workspace.applied).toBe(false);
		expect(data.evidence.at(-1).files).toEqual(['more.txt']);
		expect((await s.api('POST', `/api/runs/${run.id}/apply`, { confirm: true })).data.files).toEqual(['more.txt']);
		expect((await detail(run.id)).summary.workspace.applied).toBe(true);

		const paths: string[] = data.summary.workspace.trees.map((t: any) => t.path);
		expect((await s.api('POST', `/api/runs/${run.id}/cleanup`, { confirm: true })).status).toBe(200);
		data = await detail(run.id);
		expect(data.summary.workspace).toMatchObject({ removed: true, trees: [] });
		expect(locationOf(data.summary).text).toBe('Worktrees removed');
		expect(paths.filter((path) => existsSync(path))).toEqual([]);
		expect((await s.api('POST', `/api/sessions/${sessionId}/message`, { content: 'again' })).status).toBe(409);
		expect((await s.api('POST', `/api/runs/${run.id}/resume`)).status).toBe(409);
	}, 90_000);

	it('writes in the checkout only when the shared one is chosen', async () => {
		const repo = makeRepo('shared');
		const run = await launch(await project(repo), { workspace: 'shared' });
		const data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(data.summary.workspace).toMatchObject({ mode: 'shared', branch: 'main', trees: [] });
		expect(locationOf(data.summary).text).toBe('main · shared');
		expect(existsSync(join(repo, 'solo.txt'))).toBe(true);
		expect((await s.api('POST', `/api/runs/${run.id}/apply`, { confirm: true })).status).toBe(400);
	});

	it('creates team worktrees when an agent first needs one', async () => {
		fixtures.control({ delayMs: { intake: 2000 } });
		const run = await launch(await project(makeRepo('lazy')), { definition: team('codex', 'claude') });
		let data = await detail(run.id);
		expect(data.summary.workspace).toMatchObject({ mode: 'worktree', trees: [] });
		expect(locationOf(data.summary).text).toBe('Worktree pending');
		data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(data.summary.workspace.trees.map((t: any) => [t.kind, t.roleId])).toEqual([
			['worker', 'worker-1'],
			['integration', 'integration']
		]);
	}, 60_000);
});

describe('the plan gate', () => {
	it('keeps the lead and every worker read-only until you approve the plan you read', async () => {
		const spawn = { name: 'spawn_agent', arguments: { role_id: 'worker-1', title: 'Helper', instructions: 'Make helper.txt' } };
		const command = { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'rm -rf build' } } };
		fixtures.control({ mcp: { propose: [command, spawn] }, replies: { propose: ['Plan A'], message: ['Plan B'] } });
		const repo = makeRepo('gated');
		const before = fixtures.invocations().length;
		const definition = solo((d) => {
			d.team.orchestrator.permission = 'plan';
			d.team.workers = [role('worker-1', 'implementer', 'codex', 'Helper')];
		});
		const run = await launch(await project(repo), { definition });
		let data = await atGate(run.id, 1);
		expect(data.summary).toMatchObject({ plan: 'Plan A', stage: 'approval' });

		const results = fixtures.mcpResults().at(-1)!.results;
		expect(JSON.parse(results[0].text)).toMatchObject({ behavior: 'deny' });
		expect(results[1]).toMatchObject({ isError: true, text: expect.stringContaining('not approved') });
		expect((await s.api('GET', '/api/permissions')).data.filter((p: any) => p.status === 'pending')).toEqual([]);
		expect(callsSince(before).map((c) => `${c.stage}:${c.access}`)).toEqual(['propose:read-only']);
		expect(callsSince(before)[0].args.join(' ')).toMatch(/--permission-mode manual --disallowedTools=\S*Edit/);
		expect((await s.api('POST', `/api/sessions/${lead(data).id}/permission`, { permission: 'edit' })).status).toBe(409);

		await s.api('POST', `/api/sessions/${lead(data).id}/message`, { content: 'Change the plan' });
		data = await atGate(run.id, 2);
		expect(data.summary.plan).toBe('Plan B');
		expect(callsSince(before).every((c) => c.access === 'read-only')).toBe(true);
		expect((await s.api('POST', `/api/runs/${run.id}/approve`, { version: 1 })).status).toBe(409);
		expect((await s.api('POST', `/api/runs/${run.id}/approve`, {})).status).toBe(400);
		expect(existsSync(join(repo, 'solo.txt'))).toBe(false);

		expect((await s.api('POST', `/api/runs/${run.id}/approve`, { version: 2 })).status).toBe(200);
		data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		const work = callsSince(before).at(-1)!;
		expect(work).toMatchObject({ stage: 'solo', access: 'edit' });
		expect(work.prompt).toContain('Plan approved by the user');
		expect(work.prompt).toContain('Plan B');
	}, 90_000);

	it('offers Auto only where the CLI has it and refuses planning for manual terminals', async () => {
		const projectId = await project(makeRepo('modes'));
		const post = (body: Record<string, unknown>) => s.api('POST', '/api/runs', { projectId, prompt: 'x', ...body });
		const manual = solo((d) => {
			d.team.mode = 'manual';
			d.team.orchestrator.permission = 'plan';
		});
		expect((await post({ definition: manual })).status).toBe(400);
		for (const provider of ['codex', 'antigravity'] as const) {
			const definition = solo(d => { d.team.orchestrator = role('orchestrator', 'orchestrator', provider); });
			definition.team.orchestrator.permission = 'plan';
			const before = fixtures.invocations().length;
			const run = await launch(projectId, { definition, afterPlan: 'auto' });
			await atGate(run.id, 1);
			expect(callsSince(before)[0].access).toBe('read-only');
			expect((await s.api('POST', `/api/runs/${run.id}/approve`, {version:1})).status).toBe(200);
			expect((await finished(run.id)).run.status).toBe('completed');
			const work = callsSince(before).at(-1)!;
			expect(work.access).toBe('edit');
			expect(work.args).toContain(provider === 'codex' ? 'approval_policy="never"' : 'auto');
			expect(work.args.filter((arg: string) => !arg.startsWith('--print=')).join(' ')).not.toMatch(/bypass|danger|skip-permissions/);
		}

		const before = fixtures.invocations().length;
		const run = await launch(projectId, { definition: solo((d) => (d.team.orchestrator.permission = 'auto')) });
		await finished(run.id);
		const args = callsSince(before)[0].args;
		expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto');
		expect(args.join(' ')).not.toMatch(/dangerously|bypass/i);
	});

	it('leaves a pending command for you to decide, but not to allow, while re-planning', async () => {
		fixtures.control({ mcp: { solo: [{ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'npm test' } } }] } });
		const run = await launch(await project(makeRepo('midrun')));
		const request = await pendingPermission();
		const sessionId = lead(await detail(run.id)).id;
		expect((await s.api('POST', `/api/sessions/${sessionId}/permission`, { permission: 'plan' })).status).toBe(200);

		const allowed = await s.api('POST', `/api/permissions/${request.id}`, { allow: true });
		expect(allowed.status).toBe(409);
		expect((await s.api('GET', '/api/permissions')).data.find((p: any) => p.id === request.id).status).toBe('pending');
		expect((await s.api('POST', `/api/permissions/${request.id}`, { allow: false })).status).toBe(200);
		await atGate(run.id, 1);

		expect((await s.api('POST', `/api/runs/${run.id}/resume-without-plan`)).status).toBe(200);
		const data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(lead(data).permission).toBe('edit');
		expect((await s.api('POST', `/api/runs/${run.id}/resume-without-plan`)).status).toBe(409);
	}, 90_000);

	it('lets a Claude team lead coordinate in Auto after approval and change modes in chat', async () => {
		const definition = team('claude', 'codex');
		definition.team.orchestrator.permission = 'plan';
		const before = fixtures.invocations().length;
		const run = await launch(await project(makeRepo('lead-auto')), { definition, afterPlan: 'auto' });
		const waiting = await atGate(run.id, 1);
		const set = (permission: string) => s.api('POST', `/api/sessions/${lead(waiting).id}/permission`, { permission });
		expect((await set('auto')).status).toBe(409);
		expect(callsSince(before)[0].args).not.toContain('auto');
		expect((await s.api('POST', `/api/runs/${run.id}/approve`, { version: 1 })).status).toBe(200);
		const data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(lead(data).permission).toBe('auto');
		const args = callsSince(before)[1].args;
		expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto');
		expect(args).toContain('--disallowedTools=Edit,Write,NotebookEdit,Bash,Monitor');
		expect((await set('edit')).status).toBe(200);
		expect((await set('auto')).status).toBe(200);
	}, 60_000);

	it('runs everyone but the lead in Auto, read-only for a reviewer, whatever was asked', async () => {
		const definition = team('codex', 'claude', 'claude');
		definition.team.workers[0].permission = 'plan';
		const before = fixtures.invocations().length;
		const run = await launch(await project(makeRepo('roles')), { definition });
		const data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		for (const [stage, access] of [['implement', 'edit'], ['review', 'read-only']]) {
			const call = callsSince(before).find((c) => c.stage === stage)!;
			expect(call.args[call.args.indexOf('--permission-mode') + 1], stage).toBe('auto');
			expect(call.access, stage).toBe(access);
		}
		const set = (roleId: string, permission: string) => s.api('POST', `/api/sessions/${data.sessions.find((x: any) => x.roleId === roleId).id}/permission`, { permission });
		expect((await set('reviewer', 'edit')).status).toBe(409);
		expect((await set('orchestrator', 'auto')).status).toBe(200);
		expect((await set('worker-1', 'edit')).status).toBe(409);
		expect((await set('worker-1', 'everything')).status).toBe(400);
	}, 60_000);
});

describe('model lists', () => {
	it('shows the versions Claude Code reports and keeps the short names', async () => {
		const clis = (await s.api('POST', '/api/machines/local/detect')).data;
		expect(clis.find((c: any) => c.provider === 'claude').models.map((m: any) => [m.id, m.label])).toEqual([
			['opus', 'Opus (latest: Opus 5.6)'],
			['sonnet', 'Sonnet (latest)'],
			['haiku', 'Haiku (latest)'],
			['fable', 'Fable (latest)'],
			['claude-opus-5-5', 'Opus 5.5']
		]);
	});
});

describe('private conversations', () => {
	it('sends a message to one agent and keeps it out of the others', async () => {
		const run = await launch(await project(makeRepo('private')), { definition: team('codex', 'claude') });
		let data = await finished(run.id);
		const session = (roleId: string) => data.sessions.find((x: any) => x.roleId === roleId).id;
		const before = fixtures.invocations().length;
		await s.api('POST', `/api/sessions/${session('worker-1')}/message`, { content: 'ONLY-FOR-WORKER' });
		await s.api('POST', `/api/sessions/${session('orchestrator')}/message`, { content: 'ONLY-FOR-LEAD' });
		await until(() => callsSince(before).filter((c) => c.stage === 'message').length >= 2, 45_000, 'both follow-ups');
		data = await settled(run.id);

		const rolesThatSaw = (text: string) => callsSince(before).filter((c) => c.prompt.includes(text)).map((c) => c.role);
		expect(rolesThatSaw('ONLY-FOR-WORKER')).toEqual(['worker-1']);
		expect(rolesThatSaw('ONLY-FOR-LEAD')).toEqual(['orchestrator']);

		const events = (await s.api('GET', `/api/events?run=${run.id}`)).data;
		const thread = (roleId: string) =>
			JSON.stringify(threadOf({ events, sessions: data.sessions, roleId, lead: roleId === 'orchestrator', queued: new Set() }));
		expect(thread('worker-1')).toContain('ONLY-FOR-WORKER');
		expect(thread('worker-1')).not.toContain('ONLY-FOR-LEAD');
		expect(thread('orchestrator')).toContain('ONLY-FOR-LEAD');
		expect(thread('orchestrator')).not.toContain('ONLY-FOR-WORKER');
	}, 90_000);
});

describe('drafts', () => {
	it('keeps an unfinished task across a restart', async () => {
		const draft = {
			projectId: null,
			prompt: 'Half written',
			attachments: [],
			execution: 'solo',
			workflowId: null,
			lead: null,
			leadMode: 'plan',
			afterPlan: 'edit',
			workspace: 'worktree',
			modes: {},
			custom: null,
			policies: null
		};
		expect((await s.api('PUT', '/api/drafts/d1', { ...draft, leadMode: 'everything' })).status).toBe(400);
		expect((await s.api('PUT', '/api/drafts/d1', draft)).status).toBe(200);
		await s.restart();
		expect((await s.api('GET', '/api/drafts')).data).toMatchObject([{ id: 'd1', prompt: 'Half written', leadMode: 'plan' }]);
		await s.api('DELETE', '/api/drafts/d1');
		expect((await s.api('GET', '/api/drafts')).data).toEqual([]);
	});
});
