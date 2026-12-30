import { eq } from 'drizzle-orm';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN_WORKFLOWS, role } from '../../server/harness/presets.ts';
import * as t from '../../server/db/schema.ts';
import { sum, tree } from '../../server/usage/aggregate.ts';
import { recordUsage } from '../../server/usage/record.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;
let runId = '';

// One turn each, except the orchestrator which has two (intake and verify).
const turn = (total: number) => ({ input: total - 1000, cached: (total - 1000) / 2, output: 1000, reasoning: 400 });
const budget = { orchestrator: turn(71_500), planner: turn(50_000), 'worker-1': turn(180_000), 'worker-2': turn(135_000), 'worker-3': turn(60_000) };

beforeAll(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
	fixtures.control({ usage: budget });
	mkdirSync(join(s.root, 'p'));
	const project = (await s.api('POST', '/api/projects', { machineId: 'local', path: join(s.root, 'p') })).data.id;
	const definition = structuredClone(BUILTIN_WORKFLOWS[0].definition);
	definition.team.workers.push(role('worker-3', 'implementer', 'claude', 'Tests'));
	definition.team.reviewer = null;
	runId = (await s.api('POST', '/api/runs', { projectId: project, prompt: 'fixture totals', definition })).data.id;
	await until(async () => (await s.api('GET', `/api/runs/${runId}`)).data.run.status === 'completed', 60_000, 'the fixture run');
});
afterAll(() => s.close());

async function totals() {
	const { data } = await s.api('GET', `/api/runs/${runId}`);
	const of = (roleId: string) => data.usage.sessions[data.sessions.find((x: any) => x.roleId === roleId).id];
	const claude = data.sessions.filter((x: any) => x.provider === 'claude').reduce((n: number, x: any) => n + data.usage.sessions[x.id].node.total, 0);
	return {
		codexNode: of('orchestrator').node.total,
		geminiNode: of('planner').node.total,
		claude,
		geminiSubtree: of('planner').subtree.total,
		workflow: of('orchestrator').subtree.total,
		run: data.usage.total.total,
		partial: data.usage.total.partial
	};
}

const expected = { codexNode: 143_000, geminiNode: 50_000, claude: 375_000, geminiSubtree: 425_000, workflow: 568_000, run: 568_000, partial: false };

describe('token accounting', () => {
	it('gives the specified node, provider, subtree and workflow totals', async () => {
		expect(await totals()).toEqual(expected);
	});

	it('leaves totals unchanged when final events are replayed', async () => {
		const records = s.app.store.db.select().from(t.usageRecords).where(eq(t.usageRecords.runId, runId)).all();
		for (let pass = 0; pass < 2; pass++) {
			for (const record of records) {
				const session = s.app.store.session(record.sessionId)!;
				const { input, output, cachedInput, cacheCreation, reasoning, total } = record;
				recordUsage(s.app.store, session, record.turnId!, {
					kind: 'usage',
					key: record.key,
					final: true,
					usage: { input, output, cachedInput, cacheCreation, reasoning, total },
					costUsd: record.costUsd,
					raw: {}
				});
				// A late provisional snapshot of the same turn must not add anything.
				recordUsage(s.app.store, session, record.turnId!, { kind: 'usage', key: `${record.key}:late`, final: false, usage: { input, output, cachedInput, cacheCreation, reasoning, total }, raw: {} });
			}
		}
		await s.restart();
		expect(await totals()).toEqual(expected);
	});

	it('does not add cached or reasoning tokens on top of totals', async () => {
		const { data } = await s.api('GET', '/api/usage?from=0');
		expect(data.total.total).toBe(data.total.input + data.total.output);
		expect(data.total.cachedInput).toBeGreaterThan(0);
		expect(data.total.reasoning).toBeGreaterThan(0);
	});

	it('breaks down by every dimension and filters by time', async () => {
		const { data } = await s.api('GET', '/api/usage');
		expect(Object.fromEntries(data.breakdowns.provider.map((r: any) => [r.key, r.total]))).toEqual({ claude: 375_000, codex: 143_000, antigravity: 50_000 });
		for (const dimension of ['model', 'machine', 'project', 'workflow', 'session', 'run']) {
			expect(data.breakdowns[dimension].reduce((n: number, r: any) => n + r.total, 0), dimension).toBe(568_000);
		}
		expect(data.series.flatMap((b: any) => Object.values(b.providers)).reduce((n: any, v: any) => n + v, 0)).toBe(568_000);
		const none = (await s.api('GET', '/api/usage?from=0&to=1000')).data;
		expect(none.total).toMatchObject({ total: null, input: null, costUsd: null });
	});

	it('reports cost only where the provider gave one', async () => {
		const { data } = await s.api('GET', '/api/usage');
		const cost = Object.fromEntries(data.breakdowns.provider.map((r: any) => [r.key, r.costUsd]));
		expect(cost.claude).toBeCloseTo(0.03);
		expect(cost.codex).toBeNull();
		expect(cost.antigravity).toBeNull();
	});

	it('marks missing data as partial instead of zero', () => {
		const nodes = [{ id: 'a', parentId: null }, { id: 'b', parentId: 'a' }];
		const usage = tree(nodes, [], new Set(['b']));
		expect(usage.a.subtree).toMatchObject({ total: null, partial: true });
		expect(usage.b.node).toMatchObject({ total: null, input: null, partial: true });
		expect(sum([]).total).toBeNull();
	});
});
