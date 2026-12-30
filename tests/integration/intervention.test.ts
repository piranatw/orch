// Stepping into a working agent: steer, stop, edit what is queued and change its model.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_WORKFLOWS } from '../../server/harness/presets.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;
let count = 0;

beforeAll(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
});
afterAll(() => s.close());
beforeEach(() => fixtures.control({}));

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
const finished = (id: string) => runIs(id, (d) => ['completed', 'failed', 'interrupted'].includes(d.run.status), 'the run to finish');

/** Starts a solo run and waits until its agent process is working. */
async function working(control: Record<string, unknown> = { delayMs: { solo: 4000 } }) {
	fixtures.control(control);
	const path = join(s.root, `p${++count}`);
	mkdirSync(path);
	const project = (await s.api('POST', '/api/projects', { machineId: 'local', path })).data;
	const definition = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'solo-claude')!.definition);
	const before = fixtures.invocations().length;
	const run = (await s.api('POST', '/api/runs', { projectId: project.id, prompt: 'Make the change', definition })).data;
	const calls = () => fixtures.invocations().slice(before);
	await until(() => calls().length === 1, 20_000, 'the first turn');
	const session = (await detail(run.id)).sessions[0];
	const post = (action: string, body: unknown) => s.api('POST', `/api/sessions/${session.id}/${action}`, body);
	return { id: run.id as string, calls, post };
}

describe('intervention', () => {
	it('prepares only new folders inside roots and keeps authentication output private', async () => {
		const prepare = (name: string, url?: string) => s.api('POST', '/api/projects/prepare', { machineId: 'local', parent: s.root, name, url });
		expect((await prepare('../escape')).status).toBe(400);
		expect((await prepare('unsafe', 'file:///tmp/example')).status).toBe(400);
		expect((await prepare('new')).data.path).toBe(join(s.root, 'new'));
		expect((await prepare('new')).status).toBe(409);
		for (const cli of ['codex','claude','antigravity']) {
			const response = await s.api('POST', '/api/machines/local/provider/' + cli + '/status', {});
			expect(response.data).toEqual({ signedIn: true, hostname: expect.any(String) });
		}
	});

	it('switches an idle agent to a fresh provider session after confirmation', async () => {
		const run = await working({ delayMs: { solo: 1000 } });
		const body = { provider: 'codex', confirm: true };
		expect((await run.post('provider', body)).status).toBe(409);
		await finished(run.id);
		expect((await run.post('provider', { provider: 'codex' })).status).toBe(400);
		expect((await run.post('provider', body)).status).toBe(200);
		expect((await detail(run.id)).sessions[0]).toMatchObject({provider: 'codex', model: ''});
		expect((await run.post('message', {content:'Check again'})).status).toBe(200);
		await until(() => run.calls().length === 2, 15_000, 'new provider');
		expect(run.calls()[1].args).toContain('exec');
		expect(run.calls()[1].args).not.toContain('resume');
	}, 40_000);

	it('steers a working agent: the same task runs once more with the message', async () => {
		const run = await working();
		expect((await run.post('steer', { content: 'Use tabs' })).status).toBe(200);
		const data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(data.tasks).toHaveLength(1);
		expect(run.calls()).toHaveLength(2);
		expect(run.calls()[1].prompt).toContain('Use tabs');
		expect(run.calls()[1].resume).not.toBeNull();
		expect((await run.post('steer', { content: 'Too late' })).status).toBe(409);
	}, 90_000);

	it('stops without retrying, holds queued messages and can be resumed', async () => {
		const run = await working();
		expect((await run.post('message', { content: 'Held back' })).status).toBe(200);
		expect((await run.post('stop', { how: 'interrupt' })).status).toBe(200);
		expect((await finished(run.id)).run.status).toBe('interrupted');
		await new Promise((r) => setTimeout(r, 1000));
		expect(run.calls()).toHaveLength(1);

		fixtures.control({});
		expect((await s.api('POST', `/api/runs/${run.id}/resume`)).status).toBe(200);
		const data = await finished(run.id);
		expect(data.run.status, data.run.blocker).toBe('completed');
		expect(run.calls()[1].prompt).toContain('Held back');
	}, 90_000);

	it('expires a pending permission when stopped', async () => {
		const run = await working({ mcp: { solo: [{ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'npm test' } } }] } });
		const pending = async () => (await s.api('GET', '/api/permissions')).data as any[];
		const [request] = await until(async () => ((await pending()).length ? pending() : null), 20_000, 'a permission request');
		expect((await run.post('stop', { how: 'interrupt' })).status).toBe(200);
		expect((await finished(run.id)).run.status).toBe('interrupted');
		expect((await s.api('POST', `/api/permissions/${request.id}`, { allow: true })).status).toBe(409);
		expect(run.calls()).toHaveLength(1);
	}, 90_000);

	it('edits and cancels queued messages before delivery', async () => {
		const run = await working();
		const first = (await run.post('message', { content: 'First draft' })).data.messageId;
		const second = (await run.post('message', { content: 'Never mind' })).data.messageId;
		expect((await run.post('queue', { id: first, content: 'Second draft' })).status).toBe(200);
		expect((await run.post('queue', { id: second, cancel: true })).status).toBe(200);
		const data = await finished(run.id);
		await until(() => run.calls().length === 2, 20_000, 'the follow-up');
		expect(run.calls()[1].prompt).toContain('Second draft');
		expect(run.calls()[1].prompt).not.toContain('Never mind');
		expect((await run.post('queue', { id: first, content: 'Again' })).status).toBe(409);
		expect(data.messages.map((m: any) => m.id)).not.toContain(second);
		const events = (await s.api('GET', `/api/events?run=${run.id}`)).data;
		const history = events.filter((e: any) => e.type === 'instruction').map((e: any) => e.payload);
		expect(history[0]).toMatchObject({ text: 'Second draft', edited: true });
		expect(history[1]).toMatchObject({ cancelled: true });
	}, 90_000);

	it('changes the model from the next turn', async () => {
		const run = await working();
		expect((await run.post('model', { model: '--evil' })).status).toBe(400);
		expect((await run.post('model', { model: 'fixture-other' })).status).toBe(400);
		expect((await run.post('model', { model: 'opus' })).status).toBe(200);
		expect((await detail(run.id)).run.definition.team.orchestrator.model).toBe('opus');
		expect((await run.post('message', { content: 'Once more' })).status).toBe(200);
		await until(() => run.calls().length === 2, 30_000, 'the follow-up');
		const { args } = run.calls()[1];
		expect(args[args.indexOf('--model') + 1]).toBe('opus');
	}, 90_000);
});
