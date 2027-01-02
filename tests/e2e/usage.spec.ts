/// <reference lib="dom" />
// Quota on the Usage page: what each CLI reported, and what it says when there is nothing to show.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const info = () => JSON.parse(readFileSync('test-results-e2e/server.json', 'utf8')) as { fixtures: string };
const setControl = (value: Record<string, unknown>) => writeFileSync(join(info().fixtures, 'control.json'), JSON.stringify(value));
const group = (page: Page, name: string) => page.getByRole('group', { name: new RegExp(`^${name}.* quota$`) });
const HOUR = 3_600_000;

test.afterAll(() => setControl({}));

test('shows used, remaining and reset time for every provider', async ({ page }) => {
	const soon = Date.now() + 48 * HOUR;
	const year = String(new Date(soon).getFullYear());
	// Claude reports only during a turn, so its stored reading is supplied here; the other two are really asked.
	await page.route('**/api/usage?*', async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		const claude = { provider: 'claude', machineId: 'local', observedAt: Date.now(), remainingPercent: null };
		body.quotas = [
			...body.quotas.filter((q: { provider: string }) => q.provider !== 'claude'),
			{ ...claude, name: 'five hour', usedPercent: 25, resetsAt: soon },
			{ ...claude, name: 'weekly', usedPercent: null, resetsAt: null },
			{ ...claude, name: 'old', usedPercent: 80, resetsAt: Date.now() - HOUR }
		];
		await route.fulfill({ response, json: body });
	});
	const rateLimits = { primary: { usedPercent: 6, windowDurationMins: 300, resetsAt: Math.floor(soon / 1000) } };
	setControl({ quota: { codex: { result: { rateLimits } }, antigravity: `Gemini Models\tWeekly Limit Remaining\t90%\t${new Date(soon).toISOString()}` } });

	await page.goto('/#usage');
	await page.getByRole('button', { name: 'Refresh', exact: true }).click();
	await expect(group(page, 'Codex')).toContainText('Used: 6% · Remaining: 94%');
	await expect(group(page, 'Codex')).toContainText(new RegExp(`Resets .*${year}`));
	await expect(group(page, 'Antigravity')).toContainText('Used: 10% · Remaining: 90%');
	await expect(group(page, 'Antigravity')).toContainText(new RegExp(`Resets .*${year}`));
	const claude = group(page, 'Claude Code');
	await expect(claude).toContainText('Used: 25% · Remaining: 75%');
	await expect(claude).toContainText('Used: unavailable · Remaining: unavailable');
	await expect(claude).toContainText('Reset time: unavailable');
	await expect(claude).toContainText('this reading may be out of date');
	await expect(claude.getByRole('meter')).toHaveCount(2);

	await page.setViewportSize({ width: 390, height: 844 });
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await page.screenshot({ path: 'test-results-e2e/screenshots/usage-quota-phone.png', fullPage: true });
});

test('says why a quota is unavailable instead of leaving the provider out', async ({ page }) => {
	await page.route('**/api/usage?*', async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), quotas: [] } });
	});
	await page.route('**/api/snapshot', async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		for (const cli of body.data.machine[0].clis ?? []) if (cli.provider === 'antigravity') cli.available = false;
		await route.fulfill({ response, json: body });
	});
	await page.route('**/api/machines/*/quota', (route) => route.fulfill({ json: [] }), { times: 1 });

	await page.goto('/#usage');
	await expect(group(page, 'Claude Code')).toContainText('Unavailable: Claude Code reports its quota only while it works on a task.');
	await expect(group(page, 'Codex')).toContainText('Unavailable: not read yet.');
	await expect(group(page, 'Antigravity')).toContainText('Unavailable: not installed');
	await page.screenshot({ path: 'test-results-e2e/screenshots/usage-quota-unavailable.png' });

	const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
	await refresh.click();
	await expect(group(page, 'Codex')).toContainText('the CLI gave no quota when asked');
	await page.route('**/api/machines/*/quota', (route) => route.fulfill({ status: 502, json: { error: 'Computer is offline' } }));
	await refresh.click();
	await expect(group(page, 'Codex')).toContainText('this computer could not be asked');
	await expect(page.getByText(/Computer is offline/)).toBeVisible();
});
