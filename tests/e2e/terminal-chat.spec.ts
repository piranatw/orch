/// <reference lib="dom" />
// The Terminal chat mode, against the same fixture server as app.spec.ts. Needs nothing from that file.
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const info = () => JSON.parse(readFileSync('test-results-e2e/server.json', 'utf8')) as { repo: string; fixtures: string };
const setControl = (value: Record<string, unknown>) => {
	writeFileSync(join(info().fixtures, 'counters.json'), '{}');
	writeFileSync(join(info().fixtures, 'control.json'), JSON.stringify(value));
};
const askFirst = { mcp: { implement: [{ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'npm run check' } } }] } };

const shotsDir = 'test-results-e2e/screenshots';
const errors: string[] = [];
let page: Page;
const shot = (name: string) => page.screenshot({ path: join(shotsDir, `${name}.png`), animations: 'disabled' });
const task = () => page.getByRole('article', { name: 'Task details' });
const message = () => task().getByRole('textbox', { name: 'Message' });
const log = () => task().getByRole('log', { name: 'Conversation' });
const card = () => task().getByTestId('permission-card');
const recipient = () => task().getByLabel('Message recipient');
const noSideScroll = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);

/** Chooses a mode on the real Settings screen and returns to the task. */
async function chooseMode(name: 'Desktop' | 'Terminal') {
	await page.keyboard.press('ControlOrMeta+k');
	const actions = page.getByRole('dialog', { name: 'Actions' });
	await actions.getByLabel('Search actions').fill('Settings');
	await actions.getByRole('option', { name: /settings/i }).first().click();
	const option = page.getByRole('radiogroup', { name: 'Chat mode' }).getByRole('radio', { name });
	const saved = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PUT');
	await option.check();
	await expect(option).toBeChecked();
	expect((await saved).ok()).toBe(true);
	await page.getByRole('button', { name: /^Back to/ }).click();
	await expect(task()).toHaveAttribute('data-chat-mode', name.toLowerCase());
}

/** Starts a team whose builders ask for permission. */
async function startTeam(title: string) {
	setControl(askFirst);
	await page.getByRole('button', { name: 'New task', exact: true }).click();
	const form = page.getByRole('form', { name: 'New task' });
	await form.getByLabel('Task description').fill(title);
	await form.getByLabel('Team execution').selectOption('workflow');
	await form.getByRole('combobox', { name: 'Workflow', exact: true }).selectOption('codex-gemini-claude');
	await form.getByLabel('Lead mode').selectOption('edit');
	await form.getByLabel('Check', { exact: true }).fill('test -f notes.txt');
	await expect(form.getByText(/to run$/)).toBeVisible();
	await page.keyboard.press('ControlOrMeta+Enter');
	await expect(card()).toBeVisible({ timeout: 30_000 });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser, baseURL }) => {
	mkdirSync(shotsDir, { recursive: true });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (entry) => {
		if (entry.type() === 'error' && !entry.text().startsWith('Failed to load resource')) errors.push(entry.text());
	});
	const headers = { origin: baseURL! };
	const data = { machineId: 'local', path: info().repo };
	for (const path of ['/api/workspaces', '/api/projects']) expect((await page.request.post(path, { headers, data })).ok()).toBe(true);
	expect((await page.request.put('/api/settings', { headers, data: { chatMode: 'desktop' } })).ok()).toBe(true);
});
test.afterAll(async ({ baseURL }) => {
	setControl({});
	await page.request.put('/api/settings', { headers: { origin: baseURL! }, data: { chatMode: 'desktop' } });
	await page.close();
});

test('switches to Terminal during a run without a reload, keeping the draft and its files', async () => {
	await page.goto('/');
	await startTeam('Terminal denies');
	await expect(task()).toHaveAttribute('data-chat-mode', 'desktop');
	await expect(log().locator('.transcript')).toBeVisible();

	await message().fill('half a thought');
	await task().locator('input[type=file]').setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
	await page.evaluate(() => ((window as unknown as { __same: boolean }).__same = true));
	await chooseMode('Terminal');
	expect(await page.evaluate(() => (window as unknown as { __same?: boolean }).__same)).toBe(true);

	await expect(log().locator('.term')).toBeVisible();
	await expect(log().locator('.transcript')).toHaveCount(0);
	await expect(log()).toContainText('Terminal denies');
	await expect(message()).toHaveValue('half a thought');
	await task().getByRole('button', { name: 'Remove sample.txt' }).click();
	for (const part of [log(), message()]) expect(await part.evaluate((node) => getComputedStyle(node).fontFamily)).toContain('IBM Plex Mono');
	// The run carried on and still waits for you.
	await expect(card()).toContainText('npm run check');
});

test('answers a permission only when you choose to', async () => {
	await page.locator('body').press('Enter');
	await message().fill('');
	await message().press('Enter');
	await expect(card()).toBeVisible();
	await card().getByRole('button', { name: 'Show details' }).click();
	await expect(card()).toContainText('"tool": "Bash"');
	await shot('terminal-permission');

	await card().getByRole('button', { name: 'View agent' }).click();
	await message().fill('for the next turn');
	await task().getByRole('button', { name: 'Queue', exact: true }).click();
	const queue = task().getByRole('list', { name: 'Queued for the next turn' });
	await expect(queue).toContainText('for the next turn');
	await queue.getByRole('button', { name: 'Remove' }).click();
	await expect(queue).toBeHidden();

	const decision = () => page.waitForRequest((r) => /\/api\/permissions\/[^/]+$/.test(r.url()) && r.method() === 'POST');
	// Only the builder that is asking now asks; the others go straight through.
	setControl({});
	let sent = decision();
	await card().getByRole('button', { name: 'Deny', exact: true }).click();
	expect((await sent).postDataJSON()).toEqual({ allow: false });
	await expect(card()).toBeHidden();

	await task().getByRole('button', { name: 'Close', exact: true }).click();
	await startTeam('Terminal allows');
	setControl({});
	sent = decision();
	await card().getByRole('button', { name: 'Allow once' }).click();
	expect((await sent).postDataJSON()).toEqual({ allow: true });
	await expect(card()).toBeHidden();
});

test('shows tool output, the final report and your messages', async () => {
	const answer = task().getByTestId('final-answer');
	await recipient().selectOption({ index: 0 });
	await expect(answer).toBeVisible({ timeout: 40_000 });
	await expect(answer.getByRole('list', { name: 'Checks' })).toContainText('test -f notes.txt (exit 0)');

	const builder = await recipient().locator('option', { hasText: 'Builder' }).first().getAttribute('value');
	await recipient().selectOption(builder!);
	const tool = log().locator('details.tool').first();
	await expect(tool.locator('li').first()).toBeHidden();
	await tool.locator('summary').click();
	await expect(tool.locator('li').first()).toBeVisible();
	await expect(tool.locator('li').first()).not.toBeEmpty();
	await shot('terminal-tools');

	await recipient().selectOption({ index: 0 });
	await message().fill('thanks **all**');
	await message().press('Enter');
	await expect(message()).toHaveValue('');
	await expect(log().locator('.ln.user').last().locator('strong')).toHaveText('all');
});

test('keeps the mode and the draft after a reload, and in a browser that has nothing stored', async ({ browser }) => {
	await message().fill('kept over a reload');
	await page.reload();
	await expect(task()).toHaveAttribute('data-chat-mode', 'terminal');
	await expect(message()).toHaveValue('kept over a reload');

	const other = await browser.newPage();
	await other.goto('/');
	await expect.poll(() => other.evaluate(() => localStorage.getItem('aw.chatMode'))).toBe('terminal');
	await other.close();
});

test('stays usable at phone width', async () => {
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(message()).toBeInViewport();
	await expect(task().getByRole('button', { name: /^(Send|Steer)$/ })).toBeInViewport();
	await noSideScroll();
	await shot('terminal-phone');
	await page.setViewportSize({ width: 1440, height: 900 });
});

test('goes back to the Desktop look with the same conversation and draft', async () => {
	await chooseMode('Desktop');
	await expect(log().locator('.term')).toHaveCount(0);
	await expect(log().locator('.transcript')).toContainText('Terminal allows');
	await expect(message()).toHaveValue('kept over a reload');
	await message().fill('');
	expect(errors).toEqual([]);
});
