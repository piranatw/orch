import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROVIDERS, type Provider, type RoleSpec, type Run, type WorkflowDefinition } from '../../shared/types.ts';
import { BUILTIN_WORKFLOWS, role } from '../../server/harness/presets.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;
let repo = '';
let repoProject = '';
let plainProject = '';

const git = (dir: string, ...args: string[]) =>
	execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });

function makeRepo(name: string) {
	const dir = join(s.root, name);
	mkdirSync(dir);
	git(dir, 'init', '-q');
	writeFileSync(join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
}

beforeAll(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
	repo = makeRepo('repo');
	mkdirSync(join(s.root, 'plain'));
	repoProject = (await s.api('POST', '/api/projects', { machineId: 'local', path: repo })).data.id;
	plainProject = (await s.api('POST', '/api/projects', { machineId: 'local', path: join(s.root, 'plain') })).data.id;
});
afterAll(() => s.close());
beforeEach(() => fixtures.control({}));

const preset = (id: string) => structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === id)!.definition);

function team(orchestrator: Provider, implementer: Provider, reviewer: Provider | null, policies: Partial<WorkflowDefinition['policies']> = {}): WorkflowDefinition {
	const definition = preset('claude-codex-gemini');
	definition.team.orchestrator = role('orchestrator', 'orchestrator', orchestrator);
	definition.team.workers = [role('worker-1', 'implementer', implementer, 'Implementer')];
	definition.team.reviewer = reviewer ? role('reviewer', 'reviewer', reviewer) : null;
	Object.assign(definition.policies, policies);
	return definition;
}

async function launch(body: { projectId?: string; prompt?: string; workflowId?: string; definition?: WorkflowDefinition }): Promise<Run> {
	const response = await s.api('POST', '/api/runs', { projectId: plainProject, prompt: 'Make the change', ...body });
	expect(response.status, JSON.stringify(response.data)).toBe(200);
	return response.data;
}

const finished = (id: string, timeout = 45_000) =>
	until(async () => {
		const { data } = await s.api('GET', `/api/runs/${id}`);
		return ['completed', 'failed', 'interrupted'].includes(data.run.status) && data;
	}, timeout, `run ${id} to finish`);

const calls = () => fixtures.invocations();
const callsSince = (n: number) => calls().slice(n).map((c) => `${c.stage}:${c.role}:${c.provider}`);

describe('default chain', () => {
	let result: any;
	let before = 0;

	beforeAll(async () => {
		fixtures.control({});
		before = calls().length;
		const run = await launch({ projectId: repoProject, workflowId: 'codex-gemini-claude' });
		result = await finished(run.id);
	}, 60_000);

	it('delegates Codex → Gemini → two Claude workers → Gemini → Codex', () => {
		expect(result.run.status, result.run.blocker).toBe('completed');
		const order = callsSince(before);
		expect(order[0]).toBe('intake:orchestrator:codex');
		expect(order[1]).toBe('plan:planner:antigravity');
		expect(order.slice(2, 4).sort()).toEqual(['implement:worker-1:claude', 'implement:worker-2:claude']);
		expect(order.slice(4)).toEqual(['review:reviewer:antigravity', 'verify:orchestrator:codex']);
		expect(result.run.finalAnswer).toContain('All criteria are met');
	});

	it('records the tree, reuses the orchestrator session and keeps native ids distinct', () => {
		const by = Object.fromEntries(result.sessions.map((x: any) => [x.roleId, x]));
		expect(by.planner.parentId).toBe(by.orchestrator.id);
		expect(by['worker-1'].parentId).toBe(by.planner.id);
		expect(by['worker-2'].parentId).toBe(by.planner.id);
		expect(result.sessions.every((x: any) => x.status === 'completed' && x.nativeSessionId && x.nativeSessionId !== x.id)).toBe(true);
		const verify = calls().slice(before).find((c) => c.stage === 'verify')!;
		expect(verify.resume).toBe(by.orchestrator.nativeSessionId);
		expect(result.handoffs).toHaveLength(2);
		expect(result.handoffs[0].payload).toMatchObject({ status: 'ready_for_review', worker_session: expect.any(String) });
	});

	it('gives reviewer and orchestrator measured evidence from isolated worktrees', async () => {
		expect(result.workspace.mode).toBe('worktree');
		expect(result.evidence[0].files.sort()).toEqual(['worker-1.txt', 'worker-2.txt']);
		const review = calls().slice(before).find((c) => c.stage === 'review')!;
		expect(review.prompt).toContain('+round 0');
		expect(review.prompt).toContain('echo checked → exit 0');
		expect(review.access).toBe('read-only');
		// The user's folder is untouched until the changes are applied explicitly.
		expect(existsSync(join(repo, 'worker-1.txt'))).toBe(false);
		expect((await s.api('POST', `/api/runs/${result.run.id}/apply`, {})).status).toBe(400);
		const applied = await s.api('POST', `/api/runs/${result.run.id}/apply`, { confirm: true });
		expect(applied.status, JSON.stringify(applied.data)).toBe(200);
		expect(readFileSync(join(repo, 'worker-2.txt'), 'utf8')).toBe('round 0\n');
		expect(git(repo, 'log', '--oneline').trim().split('\n')).toHaveLength(1);
		await s.api('POST', `/api/runs/${result.run.id}/cleanup`, { confirm: true });
		expect(git(repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
		git(repo, 'clean', '-fdq');
	});

	it('adds to project memory', async () => {
		const memory = (await s.api('GET', `/api/projects/${repoProject}/memory`)).data;
		expect(memory.completed).toContain('Make the change');
		expect(memory.files).toContain('worker-1.txt');
	});
});

describe('any provider in any role', () => {
	const combos = PROVIDERS.flatMap((o) => PROVIDERS.flatMap((i) => PROVIDERS.map((r) => [o, i, r] as const)));
	it('covers 27 combinations', () => expect(combos).toHaveLength(27));

	it.each(combos)('orchestrator %s, implementer %s, reviewer %s', async (o, i, r) => {
		const before = calls().length;
		const run = await launch({ definition: team(o, i, r) });
		const result = await finished(run.id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		expect(callsSince(before)).toEqual([`plan:orchestrator:${o}`, `implement:worker-1:${i}`, `review:reviewer:${r}`, `verify:orchestrator:${o}`]);
		expect(result.sessions.map((x: any) => [x.roleKind, x.provider])).toEqual([['orchestrator', o], ['implementer', i], ['reviewer', r]]);
	});

	it('supports mixed parallel workers, a repeated provider and a skipped reviewer', async () => {
		const definition = team('claude', 'codex', null);
		definition.team.workers = [role('a', 'implementer', 'codex'), role('b', 'implementer', 'antigravity'), role('c', 'implementer', 'claude')];
		const before = calls().length;
		const result = await finished((await launch({ definition })).id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		const order = callsSince(before);
		expect(order.at(-1)).toBe('verify:orchestrator:claude');
		expect(order.filter((c) => c.startsWith('review'))).toEqual([]);
		expect(order.filter((c) => c.startsWith('implement'))).toHaveLength(3);
		// Claude as orchestrator and as worker are separate conversations.
		const claude = result.sessions.filter((x: any) => x.provider === 'claude').map((x: any) => x.nativeSessionId);
		expect(new Set(claude).size).toBe(2);
	});

	it.each(['fast-path', 'solo-codex', 'solo-antigravity', 'solo-claude', 'blank'])('runs the %s preset', async (id) => {
		const result = await finished((await launch({ workflowId: id })).id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		expect(result.run.finalAnswer).toBeTruthy();
	});
});

describe('selection rules', () => {
	it('refuses unavailable models and hosts without substituting', async () => {
		const definition = team('codex', 'antigravity', null);
		definition.team.workers[0].model = 'gemini-not-there';
		const refused = await s.api('POST', '/api/runs', { projectId: plainProject, prompt: 'x', definition });
		expect(refused.status).toBe(409);
		expect(refused.data.problems[0]).toMatchObject({ roleId: 'worker-1', message: expect.stringContaining('none is substituted') });
		definition.team.workers[0].model = '';
		definition.team.workers[0].machineId = 'no-such-machine';
		const preview = await s.api('POST', '/api/runs/preview', { projectId: plainProject, definition });
		expect(preview.data.problems.map((p: any) => p.message).join()).toContain('Unknown machine');
	});

	it('resolves per-run overrides first, keeps presets and restores saved assignments', async () => {
		await s.api('PUT', `/api/projects/${plainProject}`, { defaultDefinition: team('antigravity', 'claude', null) });
		const preview = async (body: object) => (await s.api('POST', '/api/runs/preview', { projectId: plainProject, ...body })).data.definition.team.orchestrator.provider;
		expect(await preview({})).toBe('antigravity');
		expect(await preview({ workflowId: 'fast-path' })).toBe('codex');
		expect(await preview({ workflowId: 'fast-path', definition: team('claude', 'claude', null) })).toBe('claude');

		const first = await finished((await launch({ definition: team('claude', 'codex', 'codex') })).id);
		await s.api('PUT', `/api/projects/${plainProject}`, { defaultDefinition: null });
		const again = (await s.api('GET', `/api/runs/${first.run.id}`)).data.run;
		expect(again.definition.team.orchestrator.provider).toBe('claude');
		expect(again.definition.team.workers[0].provider).toBe('codex');
		expect((await s.api('GET', '/api/workflows/fast-path')).data).toMatchObject({ version: 1 });
	});
});

describe('correction cycles and budgets', () => {
	it('corrects a failed verification command in the same worker session, then passes', async () => {
		fixtures.control({ write: { 'worker-1': { 'value.txt': ['bad\n', 'good\n'] } } });
		const before = calls().length;
		const result = await finished((await launch({ definition: team('codex', 'claude', 'antigravity', { checkCommands: ['grep -q good value.txt'] }) })).id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		expect(callsSince(before)).toEqual([
			'plan:orchestrator:codex',
			'implement:worker-1:claude',
			'review:reviewer:antigravity',
			'correct:worker-1:claude',
			'review:reviewer:antigravity',
			'verify:orchestrator:codex'
		]);
		// The fixture reviewer approved the first time; the failed check overruled it.
		expect(result.evidence.map((e: any) => e.checks[0].exitCode)).toEqual([1, 0]);
		const correction = calls().slice(before).find((c) => c.stage === 'correct')!;
		const worker = result.sessions.find((x: any) => x.roleId === 'worker-1');
		expect(correction.resume).toBe(worker.nativeSessionId);
		expect(correction.prompt).toContain('grep -q good value.txt');
	});

	it('stops with partial results and the exact blocker when rounds run out', async () => {
		const result = await finished((await launch({ definition: team('codex', 'codex', 'claude', { checkCommands: ['false'], maxCorrectionRounds: 1 }) })).id);
		expect(result.run.status).toBe('failed');
		expect(result.run.blocker).toContain('correction budget of 1');
		expect(result.run.blocker).toContain('false');
		expect(result.run.finalAnswer).toContain('Partial results');
		const resumed = await s.api('POST', `/api/runs/${result.run.id}/resume`);
		expect(resumed.status).toBe(200);
		expect((await finished(result.run.id)).run.definition.policies.maxCorrectionRounds).toBe(2);
	});

	it('applies reviewer corrections and repairs an unreadable verdict once', async () => {
		fixtures.control({
			replies: {
				review: ['I think it is fine.', { verdict: 'changes_requested', summary: 'no', corrections: [{ worker: 'worker-1', instructions: 'rename it' }] }, { verdict: 'approved', summary: 'ok', corrections: [] }]
			}
		});
		const before = calls().length;
		const result = await finished((await launch({ definition: team('claude', 'antigravity', 'codex') })).id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		const stages = callsSince(before).map((c) => c.split(':')[0]);
		expect(stages.filter((x) => x === 'correct')).toHaveLength(1);
		expect(calls().slice(before).find((c) => c.stage === 'correct')!.prompt).toContain('rename it');
	});

	it('stops on the token budget', async () => {
		const result = await finished((await launch({ definition: team('codex', 'claude', null, { maxTotalTokens: 1500 }) })).id);
		expect(result.run.status).toBe('failed');
		expect(result.run.blocker).toContain('token budget of 1500');
	});

	it('stops on the runtime budget', async () => {
		fixtures.control({ delayMs: { plan: 20_000 } });
		const result = await finished((await launch({ definition: team('codex', 'claude', null, { maxRuntimeMinutes: 0.02 }) })).id);
		expect(result.run.status).toBe('failed');
		expect(result.run.blocker).toContain('runtime budget');
	});
});

describe('recovery and intervention', () => {
	it('survives a server restart without duplicating jobs or usage', async () => {
		fixtures.control({ delayMs: { implement: 2500 } });
		const before = calls().length;
		const run = await launch({ definition: team('codex', 'claude', 'antigravity') });
		await until(() => calls().length >= before + 2, 30_000, 'the worker to start');
		const sessionsBefore = (await s.api('GET', `/api/runs/${run.id}`)).data.sessions.map((x: any) => x.id);
		await s.restart();
		const result = await finished(run.id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		expect(callsSince(before).map((c) => c.split(':')[0])).toEqual(['plan', 'implement', 'review', 'verify']);
		expect(result.sessions.map((x: any) => x.id).slice(0, 2)).toEqual(sessionsBefore);
		expect(result.usage.total.total).toBe(4 * 1100);
		await s.restart();
		expect((await s.api('GET', `/api/runs/${run.id}`)).data.usage.total.total).toBe(4400);
		expect(calls().length).toBe(before + 4);
	});

	it('starts a labelled new session from the handoff when the native one is gone', async () => {
		const result = await finished((await launch({ definition: team('codex', 'claude', null) })).id);
		const worker = result.sessions.find((x: any) => x.roleId === 'worker-1');
		s.app.store.updateSession(worker.id, { nativeSessionId: '11111111-1111-1111-1111-111111111111' });
		const sent = await s.api('POST', `/api/sessions/${worker.id}/message`, { content: 'Add one more line' });
		expect(sent.status).toBe(200);
		const after = await until(async () => {
			const { data } = await s.api('GET', `/api/runs/${result.run.id}`);
			const next = data.sessions.find((x: any) => x.name.includes('new session'));
			return next?.status === 'completed' && data;
		}, 30_000, 'the replacement session');
		const next = after.sessions.find((x: any) => x.name.includes('new session'));
		expect(next.note).toContain('saved handoff');
		expect(next.nativeSessionId).not.toBe(worker.nativeSessionId);
		expect(calls().at(-1)!.prompt).toContain('worker-1 finished round 0');
		expect(after.run.status).toBe('completed');
	});

	it('delivers follow-up messages in the original conversation', async () => {
		const result = await finished((await launch({ workflowId: 'solo-claude' })).id);
		const [agent] = result.sessions;
		const before = calls().length;
		await s.api('POST', `/api/sessions/${agent.id}/message`, { content: 'What did you change?' });
		await until(async () => (await s.api('GET', `/api/runs/${result.run.id}`)).data.tasks.find((t: any) => t.kind === 'message' && t.status === 'completed'));
		expect(calls()[before]).toMatchObject({ resume: agent.nativeSessionId, stage: 'message' });
		expect(calls()[before].prompt).toContain('What did you change?');
	});

	it('interrupts an agent and resumes on request', async () => {
		fixtures.control({ delayMs: { 'implement:worker-1': 30_000 } });
		const run = await launch({ definition: team('codex', 'claude', null) });
		const worker = await until(async () => (await s.api('GET', `/api/runs/${run.id}`)).data.sessions.find((x: any) => x.roleId === 'worker-1' && x.status === 'running' && x.nativeSessionId), 30_000);
		await s.api('POST', `/api/sessions/${worker.id}/stop`, { how: 'interrupt' });
		const stopped = await finished(run.id);
		expect(stopped.run.status).toBe('interrupted');
		fixtures.control({});
		await s.api('POST', `/api/runs/${run.id}/resume`);
		const result = await finished(run.id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		expect(result.sessions.filter((x: any) => x.roleId === 'worker-1')).toHaveLength(1);
	});
});

describe('MCP delegation and permissions', () => {
	it('lets the orchestrator spawn a worker, yields, and resumes it with the result', async () => {
		fixtures.control({
			mcp: { solo: [{ name: 'spawn_agent', arguments: { role_id: 'worker-1', title: 'Helper', instructions: 'Make helper.txt' } }, { name: 'list_agents' }] }
		});
		const definition = preset('solo-claude');
		definition.team.workers = [role('worker-1', 'implementer', 'codex', 'Helper')];
		const before = calls().length;
		const result = await finished((await launch({ definition })).id);
		expect(result.run.status, result.run.blocker).toBe('completed');
		expect(callsSince(before)).toEqual(['solo:orchestrator:claude', 'spawned:worker-1.s1:codex', 'solo:orchestrator:claude']);
		const child = result.sessions[1];
		expect(child).toMatchObject({ parentId: result.sessions[0].id, depth: 1 });
		expect(calls().at(-1)!.prompt).toContain('Results from agents you started');
		expect(fixtures.mcpResults().at(-1)!.results.every((r) => !r.isError)).toBe(true);
	});

	it('enforces role, ownership, depth and agent limits', async () => {
		const spawn = { name: 'spawn_agent', arguments: { role_id: 'worker-1', title: 't', instructions: 'i' } };
		fixtures.control({ mcp: { implement: [spawn, { name: 'stop_agent', arguments: { agent_id: 'someone-else' } }] } });
		await finished((await launch({ definition: team('codex', 'claude', null) })).id);
		const worker = fixtures.mcpResults().at(-1)!.results;
		expect(worker[0]).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator or planner') });
		expect(worker[1].isError).toBe(true);

		fixtures.control({ mcp: { plan: [spawn, spawn, spawn] } });
		await finished((await launch({ definition: team('claude', 'codex', null, { maxAgents: 3 }) })).id);
		const lead = fixtures.mcpResults().at(-1)!.results;
		expect(lead.map((r) => r.isError)).toEqual([false, false, true]);
		expect(lead[2].text).toContain('Agent limit');
		expect((await fetch(`${s.url}/mcp`, { method: 'POST', body: '{}' })).status).toBe(401);
	});

	it('forwards tools through the Antigravity bridge with the session token only', async () => {
		const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
		const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
		const result = await finished((await launch({ workflowId: 'solo-antigravity' })).id);
		const token = 'bridge-test-token';
		s.app.store.updateSession(result.sessions[0].id, { mcpTokenHash: createHash('sha256').update(token).digest('hex') });
		const open = async (env: Record<string, string>) => {
			const client = new Client({ name: 'test', version: '1' });
			await client.connect(new StdioClientTransport({ command: process.execPath, args: ['scripts/agy-mcp-bridge.mjs'], env }));
			return client;
		};
		const bridged = await open({ AGENT_WORKSPACE_URL: `${s.url}/mcp`, AGENT_WORKSPACE_TOKEN: token });
		expect((await bridged.listTools()).tools.map((t) => t.name)).toContain('list_agents');
		expect(JSON.stringify(await bridged.callTool({ name: 'list_agents', arguments: {} }))).toContain(result.sessions[0].id);
		await bridged.close();
		const outside = await open({});
		expect((await outside.listTools()).tools).toEqual([]);
		await outside.close();
	});

	it('holds a permission request until it is answered', async () => {
		fixtures.control({ mcp: { implement: [{ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'rm -rf build' } } }] } });
		const run = await launch({ definition: team('codex', 'claude', null) });
		const [request] = await until(async () => {
			const { data } = await s.api('GET', '/api/permissions');
			return data.length && data;
		}, 30_000, 'a permission request');
		expect(request).toMatchObject({ tool: 'Bash', status: 'pending', input: { command: 'rm -rf build' } });
		expect((await s.api('GET', `/api/runs/${run.id}`)).data.run.status).toBe('waiting_permission');
		await s.api('POST', `/api/permissions/${request.id}`, { allow: false });
		await finished(run.id);
		expect(JSON.parse(fixtures.mcpResults().at(-1)!.results[0].text)).toMatchObject({ behavior: 'deny' });
		expect((await s.api('POST', `/api/permissions/${request.id}`, { allow: true })).status).toBe(409);
	});
});
