// Quota is only what each CLI reports. Missing data stays unknown and never becomes zero.
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { QuotaWindow } from '../../shared/types.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';

let s: TestServer;
let fixtures: Fixtures;

beforeEach(async () => {
	s = await startServer();
	fixtures = await useFixtures(s);
});
afterEach(() => s.close());

async function refresh() {
	const response = await s.api<QuotaWindow[]>('POST', '/api/machines/local/quota');
	expect(response.status).toBe(200);
	return response.data;
}
const of = (quotas: QuotaWindow[], provider: string) =>
	quotas.filter((q) => q.provider === provider).map(({ name, usedPercent, remainingPercent, resetsAt }) => ({ name, usedPercent, remainingPercent, resetsAt }));

async function claudeTurn() {
	const { id } = s.app.store.createSession({ name: 'c', provider: 'claude', machineId: 'local', cwd: s.root, mode: 'managed', roleId: 'c', roleKind: 'implementer' });
	let ok: boolean | null = null;
	s.app.runner.onFinished = (o) => void (ok = o.ok);
	s.app.runner.start({ sessionId: id, taskId: null, prompt: 'STAGE: implement\nROLE: c', access: 'read-only', mcp: null });
	await until(() => ok !== null, 20_000, 'the Claude turn');
	expect(ok).toBe(true);
}

it('reports quota from all three providers, also in the usage view', async () => {
	await claudeTurn();
	const quotas = await refresh();
	expect(of(quotas, 'codex')).toEqual([
		{ name: 'five hour', usedPercent: 6, remainingPercent: null, resetsAt: 1798839766000 },
		{ name: 'weekly', usedPercent: 7, remainingPercent: null, resetsAt: 1799289031000 }
	]);
	expect(of(quotas, 'antigravity')).toEqual([
		{ name: 'Gemini Models · Weekly Limit', usedPercent: null, remainingPercent: 90, resetsAt: Date.parse('2027-01-01T00:00:00Z') }
	]);
	expect(of(quotas, 'claude')).toEqual([{ name: 'five hour', usedPercent: 25, remainingPercent: null, resetsAt: 1798204200000 }]);
	expect((await s.api('GET', '/api/usage')).data.quotas).toEqual(quotas);
	// Asking for quota starts no agent turn.
	expect(fixtures.invocations().map((i) => i.provider)).toEqual(['claude']);
});

it('invents nothing when no provider gives quota', async () => {
	fixtures.control({
		quota: {
			codex: { error: { code: -32600, message: 'chatgpt authentication required to read rate limits' } },
			antigravity: 'Quota is unavailable',
			claude: { status: 'allowed' }
		}
	});
	await claudeTurn();
	expect(await refresh()).toEqual([]);
});

it('keeps unknown percentages and reset times as null', async () => {
	fixtures.control({
		quota: {
			codex: { result: { rateLimits: { primary: { usedPercent: null, windowDurationMins: null, resetsAt: null }, secondary: null }, rateLimitsByLimitId: null } },
			antigravity: 'Gemini Models\tWeekly Limit Remaining\t%\t\nOther models\tWeekly Limit Remaining\tn/a%\tsoon',
			claude: { unifiedWindows: { five_hour: {} } }
		}
	});
	await claudeTurn();
	const quotas = await refresh();
	expect(quotas.map((q) => `${q.provider} ${q.name}`).sort()).toEqual([
		'antigravity Gemini Models · Weekly Limit',
		'antigravity Other models · Weekly Limit',
		'claude five hour',
		'codex primary'
	]);
	for (const quota of quotas) expect(quota).toMatchObject({ usedPercent: null, remainingPercent: null, resetsAt: null });
});

it('names additional Codex limits', async () => {
	const window = { usedPercent: 50, windowDurationMins: 60, resetsAt: null };
	fixtures.control({ quota: { codex: { result: { rateLimitsByLimitId: { codex: { primary: window }, extra: { limitName: 'Extra model', primary: window } } } } } });
	expect(of(await refresh(), 'codex').map((q) => q.name)).toEqual(['60 minutes', 'Extra model · 60 minutes']);
});

it('keeps earlier readings with their time, and the other provider, when one CLI fails', async () => {
	const before = await refresh();
	fixtures.control({ quota: { codex: 'fail' } });
	const after = await refresh();
	const codex = (quotas: QuotaWindow[]) => quotas.filter((q) => q.provider === 'codex');
	expect(codex(before)).toHaveLength(2);
	expect(codex(after)).toEqual(codex(before));
	const seen = (quotas: QuotaWindow[]) => quotas.find((q) => q.provider === 'antigravity')!.observedAt;
	expect(seen(after)).toBeGreaterThan(seen(before));
});
