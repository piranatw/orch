import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { isTemporary } from '../../server/engine/engine.ts';
import { BUILTIN_WORKFLOWS, role } from '../../server/harness/presets.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;
let projectId = '';
const approve = { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'npm test' } } };

beforeAll(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
	mkdirSync(join(s.root, 'plain'));
	projectId = (await s.api('POST', '/api/projects', { machineId: 'local', path: join(s.root, 'plain') })).data.id;
});
afterAll(() => s.close());
beforeEach(() => {
	fixtures.control({});
	s.app.engine.retryDelays = [100, 200];
});

async function launch(policies: Record<string, unknown> = {}) {
	const definition = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'claude-codex-gemini')!.definition);
	definition.team.orchestrator = role('orchestrator', 'orchestrator', 'codex');
	definition.team.workers = [role('worker-1', 'implementer', 'claude', 'Implementer')];
	definition.team.reviewer = null;
	Object.assign(definition.policies, policies);
	const response = await s.api('POST', '/api/runs', { projectId, prompt: 'Make the change', definition });
	expect(response.status, JSON.stringify(response.data)).toBe(200);
	return response.data.id as string;
}
const detail = async (id: string) => (await s.api('GET', `/api/runs/${id}`)).data;
const finished = (id: string) => until(async () => ((d) => ['completed', 'failed', 'interrupted'].includes(d.run.status) && d)(await detail(id)), 30_000, 'the run to finish');
const pending = () => until(async () => (await s.api('GET', '/api/permissions')).data[0], 20_000, 'a permission request');
const stages = (from: number) => fixtures.invocations().slice(from).map((c) => c.stage);

it('retries a temporary failure in the same conversation and says so to the agent', async () => {
	fixtures.control({ failOnce: { implement: 'API Error: 529 overloaded_error' } });
	const before = fixtures.invocations().length;
	const result = await finished(await launch());
	expect(result.run.status, result.run.blocker).toBe('completed');
	expect(stages(before)).toEqual(['plan', 'implement', 'implement', 'verify']);
	const [first, second] = fixtures.invocations().slice(before).filter((c) => c.stage === 'implement');
	expect(first.prompt).not.toContain('already started');
	expect(second.prompt).toContain('529 overloaded_error');
	expect(second.prompt).toContain('Create worker-1.txt');
	expect(second.resume).toBe(result.sessions.find((x: any) => x.roleId === 'worker-1').nativeSessionId);
});

it('stops after the allowed retries, and does not retry other failures', async () => {
	s.app.engine.retryDelays = [];
	fixtures.control({ failOnce: { implement: 'API Error: 529 overloaded_error' } });
	expect((await finished(await launch())).run.blocker).toContain('529');
	s.app.engine.retryDelays = [100, 200];
	const before = fixtures.invocations().length;
	fixtures.control({ fail: ['implement'] });
	expect((await finished(await launch())).run.status).toBe('failed');
	expect(stages(before)).toEqual(['plan', 'implement']);
});

it('tells temporary errors from a used-up plan', () => {
	for (const text of ['429 Too Many Requests', 'read ECONNRESET', 'stream disconnected before completion', 'Request timed out']) expect(isTemporary(text), text).toBe(true);
	for (const text of ["You've hit your usage limit. Try again later (429)", 'Quota exceeded', 'Invalid API key', 'Exited with code 1']) expect(isTemporary(text), text).toBe(false);
});

it('does not count time spent waiting for permission as running time', async () => {
	fixtures.control({ mcp: { implement: [approve] } });
	const id = await launch({ maxRuntimeMinutes: 0.1 });
	const request = await pending();
	await new Promise((r) => setTimeout(r, 7000));
	expect((await detail(id)).run.status).toBe('waiting_permission');
	await s.api('POST', `/api/permissions/${request.id}`, { allow: true });
	const result = await finished(id);
	expect(result.run.status, result.run.blocker).toBe('completed');
});

it('lets the agent ask again when a restart loses its permission request', async () => {
	const control = { mcp: { implement: [approve] } };
	fixtures.control(control);
	const before = fixtures.invocations().length;
	const id = await launch();
	const lost = await pending();
	fixtures.control(control);
	await s.restart();
	const request = await pending();
	expect(request.id).not.toBe(lost.id);
	await s.api('POST', `/api/permissions/${request.id}`, { allow: true });
	const result = await finished(id);
	expect(result.run.status, result.run.blocker).toBe('completed');
	expect(stages(before)).toEqual(['plan', 'implement', 'implement', 'verify']);
	expect(fixtures.invocations().at(-2)!.prompt).toContain('It was not denied');
	expect((await s.api('GET', '/api/permissions')).data).toEqual([]);
});
