import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { HostSample, ResourceReport, ResourceSettings } from '../../shared/resources.ts';
import * as t from '../../server/db/schema.ts';
import { BUILTIN_WORKFLOWS, role } from '../../server/harness/presets.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';
import { startSshd } from '../sshd.ts';

// The computer's state is scripted, so nothing here puts real load on it.
const calm: Omit<HostSample, 'at'> = {
	cpus: 8, cpuPercent: 10, load1: 1, memTotalMb: 32_000, memAvailableMb: 24_000, diskTotalMb: 100_000, diskFreeMb: 60_000,
	psi: { cpuSome60: 0, memSome10: 0, memFull10: 0, ioFull10: 0 }, workers: null
};
let now: Omit<HostSample, 'at'> = calm;
const sampler = { read: async () => ({ ...now, at: Date.now() }) };
const busy = { ...calm, memAvailableMb: 200 };

const base: Partial<ResourceSettings> = {
	isolation: 'off', maxGlobal: 6, maxPerHost: 4, maxPerProject: 3, reserveMb: 100, minAvailableMb: 1000, cooldownSeconds: 0,
	shedAfterSeconds: 0, maxSheds: 3, backoffSeconds: 1, diskElevatedPercent: 2, diskCriticalPercent: 1, projects: {}
};

let s: TestServer;
let sshd: Awaited<ReturnType<typeof startSshd>>;
let fixtures: Fixtures;
let projects: string[] = [];
let repo = '';
let repoProject = '';
let clone = '';
let remoteId = '';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });
const configure = async (change: Partial<ResourceSettings>) => {
	const response = await s.api('PUT', '/api/resources/settings', { ...base, ...change });
	expect(response.status, JSON.stringify(response.data)).toBe(200);
};
const report = async () => (await s.api<ResourceReport>('GET', '/api/resources')).data;
const detail = async (id: string) => (await s.api('GET', `/api/runs/${id}`)).data;
const over = (status: string) => ['completed', 'failed', 'interrupted'].includes(status);
const finished = (id: string) => until(async () => ((d) => over(d.run.status) && d)(await detail(id)), 40_000, 'the run to finish');
/** As the timer would do it, without waiting for the timer. */
const tick = async () => {
	s.app.governor.sample = null;
	await s.app.governor.tick();
};
const working = () => s.app.store.db.select().from(t.turns).all().filter((x) => ['starting', 'running'].includes(x.status)).length;

async function solo(projectId: string, policies = {}) {
	const definition = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'claude-codex-gemini')!.definition);
	definition.team = { ...definition.team, mode: 'solo', orchestrator: role('orchestrator', 'orchestrator', 'claude'), workers: [], reviewer: null, planner: null };
	Object.assign(definition.policies, { checkCommands: [] }, policies);
	const response = await s.api('POST', '/api/runs', { projectId, prompt: 'Make the change', definition });
	expect(response.status, JSON.stringify(response.data)).toBe(200);
	return response.data.id as string;
}

beforeAll(async () => {
	s = await startServer(0, { AW_RESOURCE_GUARD: 'on' }, sampler);
	process.env.AW_REMOTE_DIR = join(s.dir, 'remote data');
	// Before anything starts, so this server never creates a cgroup of its own.
	s.app.store.setSetting('resources', { isolation: 'off' });
	fixtures = await useFixtures(s);
	for (const name of ['one', 'two', 'three']) {
		mkdirSync(join(s.root, name));
		projects.push((await s.api('POST', '/api/projects', { machineId: 'local', path: join(s.root, name) })).data.id);
	}
	repo = join(s.root, 'repo');
	mkdirSync(repo);
	git(repo, 'init', '-q');
	writeFileSync(join(repo, 'README.md'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	repoProject = (await s.api('POST', '/api/projects', { machineId: 'local', path: repo })).data.id;
	mkdirSync(join(s.dir, 'remote root'));
	clone = join(s.dir, 'remote root', 'clone');
	execFileSync('git', ['clone', '-q', repo, clone]);
	sshd = await startSshd(join(s.dir, 'sshd'));
	remoteId = (await s.api('POST', '/api/machines', {
		name: 'Build host', kind: 'ssh', role: 'remote', host: '127.0.0.1', port: sshd.port, username: sshd.username, identityFile: sshd.identityFile,
		defaultCwd: join(s.dir, 'remote root'), roots: [join(s.dir, 'remote root')], cliPaths: fixtures.cliPaths
	})).data.id;
	const first = await s.api('POST', `/api/machines/${remoteId}/test`);
	await s.api('POST', `/api/machines/${remoteId}/trust`, { hostKey: first.data.hostKey });
});
afterAll(async () => {
	sshd?.stop();
	await s?.close();
	delete process.env.AW_REMOTE_DIR;
});
beforeEach(async () => {
	now = calm;
	fixtures.control({});
	s.app.engine.retryDelays = [100];
	await configure({});
	await tick();
});

describe('admission', () => {
	it('never exceeds the limit, however many tasks arrive at once, and finishes them all', async () => {
		await configure({ maxGlobal: 2, maxPerProject: 1 });
		fixtures.control({ delayMs: { solo: 600 } });
		const ids = await Promise.all([...projects, ...projects].map((p) => solo(p)));
		let most = 0;
		const watch = setInterval(() => (most = Math.max(most, working())), 20);
		await until(() => working() === 2, 10_000, 'two agents');
		const seen = await report();
		expect(seen.waiting).toHaveLength(4);
		expect(seen.waiting[0].reason).toMatch(/already/);
		for (const id of ids) expect((await finished(id)).run.status).toBe('completed');
		clearInterval(watch);
		expect(most).toBe(2);
		expect((await report()).waiting).toEqual([]);
	});

	it('limits one project without holding back another', async () => {
		await configure({ projects: { [projects[0]]: { maxConcurrent: 1, keepDays: 0, removeAppliedAfterDays: 0, workers: [] } } });
		fixtures.control({ delayMs: { solo: 1500 } });
		const ids = [await solo(projects[0]), await solo(projects[0]), await solo(projects[1])];
		await until(() => working() === 2, 10_000, 'two agents');
		expect((await report()).waiting.map((w) => w.runId)).toEqual([ids[1]]);
		for (const id of ids) expect((await finished(id)).run.status).toBe('completed');
	});

	it('does not let a lead that waits for its agents block them', async () => {
		await configure({ maxGlobal: 1, maxPerHost: 1, maxPerProject: 1 });
		const definition = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'claude-codex-gemini')!.definition);
		definition.team.orchestrator = role('orchestrator', 'orchestrator', 'claude');
		definition.team.workers = [role('worker-1', 'implementer', 'claude', 'Implementer')];
		definition.team.reviewer = null;
		definition.team.planner = null;
		fixtures.control({ mcp: { plan: [{ name: 'spawn_agent', arguments: { role_id: 'worker-1', title: 'Part', instructions: 'Do it' } }] }, delayMs: { plan: 3000 } });
		const { data } = await s.api('POST', '/api/runs', { projectId: projects[0], prompt: 'Delegate', definition });
		await until(async () => (await detail(data.id)).sessions.some((x: any) => x.roleId.startsWith('worker-1.') && x.status !== 'queued'), 2900, 'the child to start beside its parent');
		expect((await finished(data.id)).run.status).toBe('completed');
	});

	it('holds work while the server is short of memory, and the wait costs no run time', async () => {
		now = busy;
		await tick();
		const id = await solo(projects[0], { maxRuntimeMinutes: 0.03 });
		await until(async () => (await report()).waiting.length === 1, 5000, 'the task to wait');
		const waiting = await detail(id);
		expect(waiting.sessions[0]).toMatchObject({ status: 'queued', activity: expect.stringContaining('Waiting for room: only 0.2 GB of memory') });
		await new Promise((r) => setTimeout(r, 2500));
		expect(working()).toBe(0);
		now = calm;
		await tick();
		await tick();
		const done = await finished(id);
		expect(done.run.status, done.run.blocker).toBe('completed');
	});

	it('picks up waiting work after a restart', async () => {
		now = busy;
		await tick();
		const id = await solo(projects[0]);
		await until(async () => (await report()).waiting.length === 1, 5000, 'the task to wait');
		await s.restart();
		await until(async () => (await report()).waiting.length === 1, 5000, 'the task to wait again');
		now = calm;
		await tick();
		await tick();
		expect((await finished(id)).run.status).toBe('completed');
	});

	it('makes verification commands wait as well', async () => {
		fixtures.control({ delayMs: { solo: 800 } });
		const id = await solo(projects[0], { checkCommands: ['true'] });
		await until(() => working() === 1, 5000, 'the agent');
		await configure({ shedAfterSeconds: 3600 });
		now = busy;
		await tick();
		await until(async () => (await report()).waiting.length === 1, 10_000, 'the checks to wait');
		expect(s.app.changes.evidence(id, 0)).toBeUndefined();
		now = calm;
		await tick();
		await tick();
		expect((await finished(id)).run.status).toBe('completed');
	});
});

describe('relief', () => {
	it('stops an agent under critical pressure and later continues its conversation', async () => {
		fixtures.control({ delayMs: { solo: 1500 } });
		const before = fixtures.invocations().length;
		const id = await solo(projects[0]);
		await until(async () => (await detail(id)).sessions[0].nativeSessionId, 10_000, 'a conversation');
		now = busy;
		await tick();
		await until(async () => (await detail(id)).tasks[0].status === 'queued', 10_000, 'the agent to stop');
		expect((await detail(id)).run.status).toBe('running');
		now = calm;
		await tick();
		await tick();
		const done = await finished(id);
		expect(done.run.status, done.run.blocker).toBe('completed');
		const calls = fixtures.invocations().slice(before);
		expect(calls).toHaveLength(2);
		expect(calls[1].resume).toBe(done.sessions[0].nativeSessionId);
		expect(calls[1].prompt).toContain('short of resources');
		expect((await report()).failures[0].message).toContain('stopped to protect the server');
	});

	it('gives up after the allowed number of stops instead of starting over for ever', async () => {
		await configure({ maxSheds: 1 });
		fixtures.control({ delayMs: { solo: 3000 } });
		const before = fixtures.invocations().length;
		const id = await solo(projects[0]);
		for (let round = 1; round <= 2; round++) {
			await until(() => fixtures.invocations().length === before + round && working() === 1, 15_000, `attempt ${round}`);
			await until(async () => (await detail(id)).sessions[0].status === 'running', 5000, 'it to run');
			now = busy;
			await tick();
			await until(() => working() === 0, 10_000, 'it to stop');
			now = calm;
			await tick();
			await tick();
		}
		const done = await finished(id);
		expect(done.run.status).toBe('interrupted');
		expect(done.run.blocker).toContain('Stopped 2 times to protect the server');
		expect(fixtures.invocations().length).toBe(before + 2);
	});
});

describe('other computers', () => {
	const team = () => {
		const definition = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'claude-codex-gemini')!.definition);
		definition.team.orchestrator = role('orchestrator', 'orchestrator', 'codex');
		definition.team.workers = [role('worker-1', 'implementer', 'claude', 'Implementer')];
		definition.team.reviewer = null;
		definition.policies.checkCommands = [];
		return definition;
	};
	const launch = async () => (await s.api('POST', '/api/runs', { projectId: repoProject, prompt: 'Make the change', definition: team() })).data.id as string;
	const allow = (cwd = clone) => ({ [repoProject]: { maxConcurrent: 0, keepDays: 0, removeAppliedAfterDays: 0, workers: [{ machineId: remoteId, cwd }] } });
	// Busy enough to prefer another computer, but not to hold the lead back.
	const strained = { ...calm, cpuPercent: 95 };

	it('moves a worker only when allowed, and brings its changes back', async () => {
		now = strained;
		await tick();
		const stayed = await finished(await launch());
		expect(stayed.sessions.find((x: any) => x.roleId === 'worker-1').machineId).toBe('local');

		await configure({ projects: allow() });
		const done = await finished(await launch());
		expect(done.run.status, done.run.blocker).toBe('completed');
		expect(done.sessions.find((x: any) => x.roleId === 'worker-1').machineId).toBe(remoteId);
		expect(done.sessions.find((x: any) => x.roleId === 'orchestrator').machineId).toBe('local');
		expect(done.evidence[0].files).toEqual(['worker-1.txt']);
		const host = (await report()).hosts.find((h) => h.machineId === remoteId)!;
		expect(host).toMatchObject({ healthy: true, providers: expect.arrayContaining(['claude']) });
		expect(host.sample!.memTotalMb).toBeGreaterThan(0);
	});

	it('stays here when the other computer has no matching copy', async () => {
		await configure({ projects: allow(join(s.dir, 'remote root')) });
		now = strained;
		await tick();
		const done = await finished(await launch());
		expect(done.run.status, done.run.blocker).toBe('completed');
		expect(done.sessions.find((x: any) => x.roleId === 'worker-1').machineId).toBe('local');
		expect((await report()).decisions.some((d) => d.kind === 'problem' && d.message.includes('could not be used'))).toBe(true);
	});

	it('returns a worker that could not start elsewhere, after a bounded number of tries', async () => {
		await configure({ projects: allow() });
		now = strained;
		await tick();
		// The connection is lost after the worker was assigned, before it could start.
		const host = s.app.machines.host(remoteId);
		const real = host.startDetached.bind(host);
		let tries = 0;
		host.startDetached = async () => {
			tries++;
			throw new Error('connect ECONNREFUSED 127.0.0.1');
		};
		const done = await finished(await launch()).finally(() => (host.startDetached = real));
		expect(done.run.status, done.run.blocker).toBe('completed');
		expect(tries).toBe(2);
		expect(done.sessions.filter((x: any) => x.roleId === 'worker-1').map((x: any) => x.machineId)).toEqual([remoteId, 'local']);
		expect(done.evidence[0].files).toEqual(['worker-1.txt']);
	});

	it('does not use a computer that is switched off', async () => {
		await configure({ projects: allow() });
		sshd.stop();
		s.app.machines.disconnectAll();
		await s.app.governor.probe(remoteId, 0);
		now = strained;
		await tick();
		const done = await finished(await launch());
		expect(done.run.status, done.run.blocker).toBe('completed');
		expect(done.sessions.find((x: any) => x.roleId === 'worker-1').machineId).toBe('local');
	});
});

describe('settings and clean-up', () => {
	it('rejects limits that make no sense, and saves nothing', async () => {
		for (const bad of [{ maxGlobal: 0 }, { nonsense: 1 }, { hiddenPaths: ['relative'] }, { memoryHighMb: 9000, memoryMaxMb: 8000 }, { diskCriticalPercent: 50 }]) {
			expect((await s.api('PUT', '/api/resources/settings', bad)).status, JSON.stringify(bad)).toBe(400);
		}
		expect((await report()).settings.maxGlobal).toBe(6);
	});

	it('drops old detail but keeps answers and recent or unapplied work', async () => {
		const recent = await finished(await solo(repoProject));
		const old = await finished(await solo(repoProject));
		const { db } = s.app.store;
		db.update(t.runs).set({ updatedAt: Date.now() - 100 * 86_400_000 }).where(eq(t.runs.id, old.run.id)).run();
		const sessionId = old.sessions[0].id;
		const turn = db.select().from(t.turns).where(eq(t.turns.sessionId, sessionId)).get()!;
		mkdirSync(join(s.app.config.home, 'sessions', sessionId, turn.id), { recursive: true });
		const types = (id: string) => new Set(s.app.store.events({ runId: id }).map((e) => e.type));
		expect(types(old.run.id)).toContain('tool');

		const result = (await s.api('POST', '/api/resources/cleanup')).data;
		expect(result.problems).toEqual([]);
		expect(result.removedRows).toBeGreaterThan(0);
		expect(types(old.run.id)).not.toContain('tool');
		expect(types(old.run.id)).toContain('message');
		expect(types(recent.run.id)).toContain('tool');
		expect((await detail(old.run.id)).run.finalAnswer).toBe(old.run.finalAnswer);
		expect(existsSync(join(s.app.config.home, 'sessions', sessionId))).toBe(false);
		expect(existsSync(s.app.changes.state(old.run.id).integration!)).toBe(true);

		// Once its changes are in the checkout, the project's own rule may delete the worktree.
		expect((await s.api('POST', `/api/runs/${old.run.id}/apply`, { confirm: true })).status).toBe(200);
		db.update(t.runs).set({ updatedAt: Date.now() - 100 * 86_400_000 }).where(eq(t.runs.id, old.run.id)).run();
		await configure({ projects: { [repoProject]: { maxConcurrent: 0, keepDays: 0, removeAppliedAfterDays: 7, workers: [] } } });
		const path = s.app.changes.state(old.run.id).integration!;
		expect((await s.api('POST', '/api/resources/cleanup')).data.removedWorktrees).toBe(1);
		expect(existsSync(path)).toBe(false);
		expect(existsSync(s.app.changes.state(recent.run.id).integration!)).toBe(true);
	});
});
