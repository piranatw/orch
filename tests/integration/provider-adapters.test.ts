import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as t from '../../server/db/schema.ts';
import type { TurnOutcome } from '../../server/engine/runner.ts';
import { PROVIDERS, type Provider } from '../../shared/types.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;
let outcomes: TurnOutcome[] = [];

beforeAll(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
	listen();
});
afterAll(() => s.close());

const listen = () => (s.app.runner.onFinished = (o) => void outcomes.push(o));

function session(provider: Provider) {
	return s.app.store.createSession({
		name: provider,
		provider,
		machineId: 'local',
		cwd: s.root,
		mode: 'managed',
		roleId: provider,
		roleKind: 'implementer'
	});
}

async function turn(sessionId: string, prompt = 'STAGE: implement\nROLE: one', access: 'edit' | 'read-only' = 'edit') {
	const id = s.app.runner.start({ sessionId, taskId: null, prompt, access, mcp: null });
	return until(() => outcomes.find((o) => o.turnId === id), 30_000, 'turn to finish');
}

const usage = (sessionId: string) => s.app.store.db.select().from(t.usageRecords).where(eq(t.usageRecords.sessionId, sessionId)).all();

describe('adapters', () => {
	it('detects each CLI, its version and models', async () => {
		const clis = (await s.api('POST', '/api/machines/local/detect')).data;
		expect(clis.map((c: any) => [c.provider, c.available, c.version])).toEqual(PROVIDERS.map((p) => [p, true, '0.0.0-fixture']));
		expect(clis[0].models[0].reasoning).toEqual(['low', 'high']);
		expect(clis[2].modelsListed).toBe(false);
	});

	it.each(PROVIDERS)('%s: starts, stores events, resumes natively and counts each turn once', async (provider) => {
		fixtures.control({});
		const row = session(provider);
		const first = await turn(row.id);
		expect(first.ok, first.error ?? '').toBe(true);
		expect(first.text).toContain('ready_for_review');
		const nativeId = s.app.store.session(row.id)!.nativeSessionId!;
		expect(nativeId).toBeTruthy();

		const second = await turn(row.id);
		expect(second.ok, second.error ?? '').toBe(true);
		expect(fixtures.invocations().at(-1)!.resume).toBe(nativeId);
		expect(s.app.store.session(row.id)!.nativeSessionId).toBe(nativeId);

		// Codex and Claude report cumulative counters on resume; each turn is still 1100.
		const records = usage(row.id);
		expect(records.every((r) => r.final)).toBe(true);
		expect(records.map((r) => [r.input, r.output, r.cachedInput, r.total])).toEqual([
			[1000, 100, 400, 1100],
			[1000, 100, 400, 1100]
		]);
		const events = s.app.store.events({ sessionId: row.id });
		expect(events.filter((e) => e.type === 'tool' && e.payload.command === 'echo checked').length).toBeGreaterThanOrEqual(2);
		expect(events.filter((e) => e.type === 'prompt')).toHaveLength(2);
	});

	it.each(PROVIDERS)('%s: reports a missing conversation so a handoff can replace it', async (provider) => {
		const row = session(provider);
		s.app.store.updateSession(row.id, { nativeSessionId: '00000000-0000-0000-0000-000000000000' });
		const outcome = await turn(row.id);
		expect(outcome).toMatchObject({ ok: false, missingSession: true });
	});

	it('passes roles to the CLI without any permission bypass', async () => {
		fixtures.control({});
		for (const provider of PROVIDERS) await turn(session(provider).id, 'STAGE: review\nROLE: r', 'read-only');
		const calls = fixtures.invocations().slice(-3);
		expect(calls.map((c) => c.access)).toEqual(['read-only', 'read-only', 'read-only']);
		expect(calls.flatMap((c) => c.args).join(' ')).not.toMatch(/dangerously|bypass|yolo|skip-permissions/);
	});

	it('interrupts a running turn', async () => {
		fixtures.control({ delayMs: { implement: 30_000 } });
		const row = session('claude');
		const id = s.app.runner.start({ sessionId: row.id, taskId: null, prompt: 'STAGE: implement\nROLE: slow', access: 'edit', mcp: null });
		await until(() => s.app.store.session(row.id)!.nativeSessionId);
		await s.app.runner.stop(row.id, 'interrupt');
		const outcome = await until(() => outcomes.find((o) => o.turnId === id), 30_000);
		expect(outcome).toMatchObject({ ok: false, interrupted: true });
		expect(s.app.store.session(row.id)!.status).toBe('interrupted');
		// Usage seen before the interrupt stays, marked as provisional.
		expect(usage(row.id).some((r) => !r.final)).toBe(true);
	});

	it('reattaches to a job after a server restart without starting it again', async () => {
		fixtures.control({ delayMs: { implement: 2500 } });
		const row = session('codex');
		const before = fixtures.invocations().length;
		s.app.runner.start({ sessionId: row.id, taskId: null, prompt: 'STAGE: implement\nROLE: durable', access: 'edit', mcp: null });
		await until(() => s.app.store.session(row.id)!.nativeSessionId);
		outcomes = [];
		await s.restart();
		listen();
		const outcome = await until(() => outcomes.find((o) => o.sessionId === row.id), 30_000, 'recovered turn');
		expect(outcome.ok, outcome.error ?? '').toBe(true);
		expect(fixtures.invocations().length).toBe(before + 1);
		expect(usage(row.id).map((r) => r.total)).toEqual([1100]);
		expect(s.app.store.events({ sessionId: row.id }).filter((e) => e.type === 'message')).toHaveLength(1);
	});

	it('records Claude quota and reads Antigravity quota on request', async () => {
		const quotas = (await s.api('POST', '/api/machines/local/quota')).data;
		expect(quotas.find((q: any) => q.provider === 'claude')).toMatchObject({ name: 'five hour', usedPercent: 25 });
		expect(quotas.find((q: any) => q.provider === 'antigravity')).toMatchObject({ remainingPercent: 90, usedPercent: null });
	});
});
