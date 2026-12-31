/// <reference lib="dom" />
import { expect, test, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const info = () => JSON.parse(readFileSync('test-results-e2e/server.json', 'utf8')) as { repo: string; plain: string; fixtures: string };
const invocations = () => {
	const file = join(info().fixtures, 'invocations.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const setControl = (value: Record<string, unknown>) => {
	writeFileSync(join(info().fixtures, 'counters.json'), '{}');
	writeFileSync(join(info().fixtures, 'control.json'), JSON.stringify(value));
};

const shotsDir = 'test-results-e2e/screenshots';
const errors: string[] = [];
let page: Page;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
	mkdirSync(shotsDir, { recursive: true });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(message.text());
	});
});
test.afterAll(() => page.close());

// Entry animations are finished first, or a panel is caught half faded in.
const shot = (name: string) => page.screenshot({ path: join(shotsDir, `${name}.png`), animations: 'disabled' });
const navigation = () => page.getByRole('complementary', { name: 'Workspace navigation' });
const projectLink = (name: string) => navigation().getByRole('button', { name: new RegExp(`^${name}`) });
const newTask = () => page.getByRole('button', { name: 'New task', exact: true });
const form = () => page.getByRole('form', { name: 'New task' });
const task = () => page.getByRole('article', { name: 'Task details' });
const message = () => task().getByRole('textbox', { name: 'Message' });
const log = () => task().getByRole('log', { name: 'Conversation' });
const xss = () => page.evaluate(() => (window as unknown as { __xss?: number }).__xss);
const noSideScroll = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);

async function openAction(label: string, byClick = false) {
	if (byClick) {
		await page.getByRole('button', { name: /^Actions (⌘|Ctrl) K$/ }).click();
	} else {
		await page.keyboard.press('ControlOrMeta+k');
	}
	const dialog = page.getByRole('dialog', { name: 'Actions' });
	await expect(dialog).toBeVisible();
	await dialog.getByLabel('Search actions').fill(label);
	await dialog.getByRole('option', { name: new RegExp(label, 'i') }).first().click();
}

test('first use opens a project folder chosen on a computer, without blocking', async () => {
	await page.goto('/');
	await expect(page.getByTestId('connection')).toBeVisible();
	await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
	await expect(page.getByTestId('get-started')).toBeVisible();
	await shot('first-use');

	// While the server is slow, the path is already there and the list does not claim to be empty.
	const root = dirname(info().repo);
	let answer = () => {};
	const held = new Promise<void>((resolve) => (answer = resolve));
	await page.route('**/api/files?*', async (route) => (await held, await route.continue()));
	await page.getByRole('button', { name: 'Choose folder', exact: true }).click();
	const dialog = page.getByRole('dialog');
	const path = dialog.getByLabel('Folder path');
	const folders = dialog.getByRole('listbox', { name: 'Folders' });
	await expect(dialog.getByLabel('Computer')).toBeVisible();
	await expect(path).toHaveValue(`${root}/`);
	await expect(path).toBeFocused();
	await expect(dialog.getByLabel('Loading folders')).toBeVisible();
	// A slow tunnel can still deliver a valid response after the warning appears.
	await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible({ timeout: 15_000 });
	answer();
	await expect(folders.getByRole('option', { name: 'demo', exact: true })).toBeVisible({ timeout: 4000 });
	await expect(dialog.getByRole('button', { name: 'Try again' })).toBeHidden();
	await page.unroute('**/api/files?*');

	// Typing narrows the list, Tab completes and Enter opens, as in Go to Folder.
	await path.fill(`${root}/de`);
	await expect(folders.getByRole('option')).toHaveText(['demo']);
	await page.keyboard.press('Tab');
	await expect(path).toHaveValue(`${info().repo}/`);
	await expect(dialog.getByTestId('folder-kind')).toContainText('Git repository · on ');
	await shot('folder-picker');
	await page.keyboard.press('Enter');
	await expect(dialog).toBeHidden();

	await expect(page.getByRole('heading', { level: 1, name: 'demo' })).toBeVisible();
	await expect(page.getByTestId('project-context')).toContainText(info().repo);
	await expect(page.getByRole('button', { name: 'Worktrees' })).toBeVisible();
});

test('a folder without Git says what it cannot do', async () => {
	await navigation().getByRole('button', { name: 'Open folder' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Folder path').fill(info().plain);
	await expect(dialog.getByTestId('folder-kind')).toContainText('Plain folder · no Git worktrees or diffs');
	await dialog.getByRole('button', { name: 'Open this folder' }).click();

	await expect(page.getByTestId('project-context')).toContainText('Folder · No Git worktrees');
	await expect(page.getByRole('button', { name: 'Worktrees' })).toHaveCount(0);
	await newTask().click();
	await expect(form().getByTestId('launch-location')).toContainText('There is no diff, worktree or Apply step');
	await expect(form().getByLabel('Working folder')).toBeDisabled();
	await form().getByRole('button', { name: 'Cancel' }).click();
});

test('drafts and view preferences survive a reload, and typing never starts an agent', async () => {
	const before = invocations().length;
	await projectLink('demo').click();
	await newTask().click();
	await expect(form().getByLabel('Working folder')).toHaveValue('worktree');
	await expect(form().getByTestId('launch-location')).toContainText(info().repo);
	await form().getByLabel('Team execution').selectOption('solo');
	await form().getByRole('combobox', { name: 'Lead', exact: true }).selectOption('claude');

	// Plain Enter in the description adds a line; it never submits.
	const description = form().getByLabel('Task description');
	await description.fill('Add a health check');
	await description.press('Enter');
	await page.keyboard.type('with tests');
	await expect(description).toHaveValue('Add a health check\nwith tests');
	await form().getByRole('button', { name: 'Save draft' }).click();
	await expect(page.getByText('Draft saved')).toBeVisible();
	await form().getByRole('button', { name: 'Cancel' }).click();

	await navigation().getByRole('button', { name: /^Overview/ }).click();
	await page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Status' }).click();
	await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board' }).click();
	await page.reload();
	await expect(page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Status' })).toHaveAttribute('aria-pressed', 'true');
	await expect(page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');

	for (const layout of ['List', 'Board']) {
		await page.getByRole('group', { name: 'Layout' }).getByRole('button', {name:layout}).click();
		for (const name of ['Needs attention','Running','Ready for review','Done']) {
			await expect(page.getByRole('region', { name, exact: true }).locator('small')).toHaveText('0');
		}
		await page.getByRole('searchbox', {name:'Search tasks'}).fill('no-such-task');
		await expect(page.locator('.groups section')).toHaveCount(5);
		await expect(page.getByRole('region', {name:'Drafts'}).locator('small')).toHaveText('0');
		await page.getByRole('searchbox', {name:'Search tasks'}).fill('');
	}
	await page.getByRole('region', { name: 'Drafts' }).getByRole('button', { name: /Add a health check/ }).click();
	await expect(form().getByLabel('Task description')).toHaveValue('Add a health check\nwith tests');
	await page.keyboard.press('Escape');
	await expect(form()).toBeHidden();
	await page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Projects' }).click();
	await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'List' }).click();
	expect(invocations().length).toBe(before);
});

test('holds the work until the plan is approved and never runs HTML from either side', async () => {
	const hostile = '<img src=x onerror="window.__xss=1"> [run](javascript:window.__xss=2)';
	setControl({ replies: { propose: [`## Plan\n\n- write **solo.txt**\n\n${hostile}`], message: ['## Plan\n\n- write **solo.txt** carefully'] } });
	await page.getByRole('button', { name: /Add a health check/ }).click();
	await form().getByLabel('Lead mode').selectOption('plan');
	await form().getByRole('button', { name: 'Plan', exact: true }).click();

	const gate = task().getByTestId('plan-gate');
	await expect(gate).toContainText('Proposed plan · version 1', { timeout: 30_000 });
	await expect(gate.locator('strong', { hasText: 'solo.txt' })).toBeVisible();
	await expect(gate).toContainText('<img src=x onerror=');
	await expect(task().locator('img, a[href^="javascript"]')).toHaveCount(0);
	expect(await xss()).toBeUndefined();
	await expect(task().getByLabel('Lead mode')).toHaveValue('plan');
	expect(invocations().every((c) => c.stage !== 'propose' || c.access === 'read-only')).toBe(true);

	// Shift+Enter adds a line, Enter sends, and your own Markdown is cleaned the same way.
	await message().fill('Be **thorough** <img src=x onerror="window.__xss=3">');
	await message().press('Shift+Enter');
	await page.keyboard.type('and brief');
	await message().press('Enter');
	await expect(message()).toHaveValue('');
	await expect(log().locator('strong', { hasText: 'thorough' })).toBeVisible();
	await expect(gate).toContainText('Proposed plan · version 2', { timeout: 30_000 });
	await expect(task().locator('img')).toHaveCount(0);
	expect(await xss()).toBeUndefined();
	await shot('plan-approval');

	const solo = join(info().repo, 'solo.txt');
	expect(existsSync(solo)).toBe(false);
	await gate.getByRole('button', { name: 'Approve plan' }).click();
	await expect(task().getByTestId('final-answer')).toContainText('I created solo.txt.', { timeout: 40_000 });
});

test('shows where the work happened and applies only when you say so', async () => {
	const solo = join(info().repo, 'solo.txt');
	await task().getByLabel('Working location').click();
	await expect(task().locator('.where')).toContainText(/aw\/run_[^/]+\/integration|aw\/[^/]+\/integration/);
	await task().getByLabel('Working location').click();

	await task().getByRole('button', { name: 'Changes (1)' }).click();
	const changes = task().getByTestId('changes');
	await changes.getByRole('button', { name: 'A solo.txt', exact: true }).click();
	await expect(changes.locator('pre')).toContainText('+round 0');
	await changes.getByRole('button', { name: 'Show all files' }).click();
	expect(existsSync(solo), 'nothing reaches the checkout before Apply').toBe(false);
	await task().getByRole('button', { name: 'Apply changes' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Apply', exact: true }).click();
	await expect.poll(() => existsSync(solo)).toBe(true);
	await task().getByRole('button', { name: 'Changes (1)' }).click();

	await task().getByRole('button', { name: 'Execution' }).click();
	const execution = task().getByTestId('execution');
	await expect(execution).toContainText('Claude Code');
	await execution.getByRole('button', { name: 'Graph' }).click();
	await shot('execution-graph');
	await execution.getByRole('button', { name: 'Tree' }).click();

	// Escape closes the execution view, then the wide view, then the task.
	await task().getByRole('button', { name: 'Expand' }).click();
	await expect(task()).toHaveClass(/full/);
	await shot('inspector-expanded');
	await page.keyboard.press('Escape');
	await expect(execution).toBeHidden();
	await page.keyboard.press('Escape');
	await expect(task()).not.toHaveClass(/full/);
	await shot('conversation');
	await page.keyboard.press('Escape');
	await expect(task()).toBeHidden();

	await expect(page.locator('button.task[data-run]').first()).toContainText(/aw\/[a-f0-9]{6}\/integration/);
	await projectLink('demo').click();
	await page.getByRole('button', { name: 'Worktrees', exact: true }).click();
	await expect(page.getByTestId('worktrees')).toContainText('/integration');
	await expect(page.getByTestId('worktrees')).toContainText('Add a health check');
	await shot('worktrees');
	await page.getByRole('button', { name: 'Back to tasks' }).click();
});

test('keeps a permission pending until you answer it, with a private draft per agent', async () => {
	setControl({ mcp: { implement: [{ name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'npm run check' } } }] } });
	await newTask().click();
	await form().getByLabel('Task description').fill('Weekly nutrition summary');
	await form().getByLabel('Team execution').selectOption('workflow');
	await form().getByRole('combobox', { name: 'Workflow', exact: true }).selectOption('codex-gemini-claude');
	await form().getByLabel('Lead mode').selectOption('edit');
	await form().getByLabel('Check', { exact: true }).fill('test -f notes.txt');
	await expect(form().getByText(/to run$/)).toBeVisible();
	await page.keyboard.press('ControlOrMeta+Enter');

	const card = task().getByTestId('permission-card');
	await expect(card).toBeVisible({ timeout: 30_000 });
	await expect(card).toContainText('npm run check');
	// Enter is never bound to granting a permission.
	await page.locator('body').press('Enter');
	await expect(card).toBeVisible();
	await card.getByRole('button', { name: 'Show details' }).click();
	await expect(card.getByRole('button', { name: 'Hide details' })).toBeVisible();
	await shot('permission');

	const recipient = task().getByLabel('Message recipient');
	const lead = await recipient.inputValue();
	await card.getByRole('button', {name:'View agent'}).click();
	await expect(task().getByRole('button', {name: 'Interrupt', exact: true})).toBeVisible();
	await message().fill('first instruction');
	await shot('conversation-busy');
	await task().getByRole('button', {name:'Queue', exact:true}).click();
	const pending = task().getByRole('list', {name:'Queued for the next turn'});
	await expect(pending).toContainText('first instruction');
	await pending.getByRole('button', {name:'Edit'}).click();
	await pending.getByLabel('Edit queued text').fill('corrected instruction');
	await pending.getByRole('button', {name:'Save'}).click();
	await expect(pending).toContainText('corrected instruction');
	await pending.getByRole('button', {name:'Remove'}).click();
	await expect(pending).toBeHidden();
	await message().fill('/log');
	await message().press('Enter');
	const login = page.getByRole('dialog', {name:'Provider sign-in'});
	await expect(login).toContainText('Signed in');
	await login.getByRole('button', {name:'Close sign-in'}).click();
	await message().fill('$orch');
	await page.getByRole('option', {name:/orch-e2e-skill/}).click();
	await expect(message()).toHaveValue('$orch-e2e-skill ');
	await recipient.selectOption({ index: 1 });
	await message().fill('only for the second agent');
	await recipient.selectOption(lead);
	await expect(message()).toHaveValue('');
	await recipient.selectOption({ index: 1 });
	await expect(message()).toHaveValue('only for the second agent');
	await recipient.selectOption(lead);

	await task().getByRole('button', { name: 'Close', exact: true }).click();
	await expect(page.getByRole('button', { name: 'Permission needed' })).toBeVisible();
	await navigation().getByRole('button', { name: /^Inbox/ }).click();
	const row = page.getByRole('button', { name: /Weekly nutrition summary.*Permission/ });
	await expect(row).toBeVisible();
	await shot('inbox');
	await row.click();

	await card.getByRole('button', { name: 'Deny', exact: true }).click();
	await expect(card).toBeHidden({ timeout: 15_000 });
	setControl({});
	const answer = task().getByTestId('final-answer');
	await expect(answer).toContainText('All criteria are met', { timeout: 40_000 });
	await expect(answer).toContainText('test -f notes.txt (exit 0)');
	await expect(task().getByTestId('run-usage')).toHaveAttribute('aria-label', 'Token usage');

	await page.keyboard.press('Escape');
	await navigation().getByRole('button', { name: /^Overview/ }).click();
	await page.getByRole('searchbox', { name: 'Search tasks' }).fill('nutrition');
	await expect(page.locator('button.task')).toHaveCount(1);
	await page.getByRole('searchbox', { name: 'Search tasks' }).fill('');
	await shot('overview');
	await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Board' }).click();
	await shot('board');
	await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'List' }).click();

	// Arrow keys move between tasks and Enter opens the focused one.
	const rows = page.locator('button.task');
	await rows.first().focus();
	await page.keyboard.press('ArrowDown');
	await expect(rows.nth(1)).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(task()).toBeVisible();
	await page.keyboard.press('Escape');
});

test('shows that a message or a task is on its way, and gives the text back when it was not sent', async () => {
	const slow = (pattern: string, action: 'continue' | 'abort') =>
		page.route(pattern, async (route) => {
			if (route.request().method() !== 'POST') return route.fallback();
			await new Promise((r) => setTimeout(r, 1500));
			await (action === 'abort' ? route.abort() : route.continue());
		});
	await projectLink('demo').click();
	await page.getByRole('button', { name: /Add a health check/ }).first().click();
	await slow('**/api/sessions/*/message', 'abort');
	await message().fill('is this thing on?');
	await message().press('Enter');
	await expect(log().getByText('Sending…')).toBeVisible();
	await expect(log()).toContainText('is this thing on?');
	await expect(message()).toHaveValue('');
	await shot('sending');
	await expect(page.getByRole('alert').filter({ hasText: 'The connection dropped' })).toBeVisible();
	await expect(message()).toHaveValue('is this thing on?');
	await expect(log().getByText('Sending…')).toBeHidden();
	await page.unroute('**/api/sessions/*/message');
	await message().fill('');
	await page.keyboard.press('Escape');

	await slow('**/api/runs', 'continue');
	setControl({ delayMs: { solo: 1500 } });
	await newTask().click();
	await form().getByLabel('Task description').fill('Show me progress');
	await form().getByLabel('Team execution').selectOption('solo');
	await form().getByLabel('Lead mode').selectOption('edit');
	const run = form().getByRole('button', { name: 'Run', exact: true });
	await expect(run).toBeEnabled();
	await run.click();
	await expect(form().getByRole('button', { name: 'Creating task…' })).toBeDisabled();
	await shot('creating');
	await expect(task().getByTestId('working')).toBeVisible();
	await shot('working');
	await expect(task().getByTestId('final-answer')).toBeVisible({ timeout: 40_000 });
	await expect(task().getByTestId('working')).toBeHidden();
	await page.unroute('**/api/runs');
	setControl({});
	await page.keyboard.press('Escape');
});

test('shows the shape of what is loading instead of claiming that there is nothing', async () => {
	const hold = (pattern: string) => page.route(pattern, async (route) => (await new Promise((r) => setTimeout(r, 1500)), route.fallback()));
	let offline = false;
	await page.routeWebSocket(/\/ws$/, (ws) => void (offline ? ws.close() : ws.connectToServer()));
	await hold('**/api/snapshot');
	await page.reload();
	await expect(page.getByLabel('Loading tasks')).toBeVisible();
	await expect(page.getByText(/No tasks|Get started/)).toHaveCount(0);
	await shot('loading');
	await expect(page.locator('button.task').first()).toBeVisible();
	await expect(page.getByTestId('skeleton')).toHaveCount(0);
	await page.unroute('**/api/snapshot');

	// Without live updates the task is read by itself.
	offline = true;
	await page.reload();
	await hold('**/api/runs/run*/view*');
	await page.locator('button.task[data-run]').first().click();
	await expect(task().getByLabel('Loading the conversation')).toBeVisible();
	await shot('loading-task');
	await expect(message()).toBeVisible();
	await page.unroute('**/api/runs/run*/view*');
	await page.keyboard.press('Escape');

	// A task opened before is there at once, however slow the server is.
	await hold('**/api/runs/run*/view*');
	await page.locator('button.task[data-run]').first().click();
	await expect(message()).toBeVisible({ timeout: 1000 });
	await page.keyboard.press('Escape');
	await page.unroute('**/api/runs/run*/view*');
	offline = false;
	await expect(page.getByTestId('connection')).toContainText('Connected');
});

test('offers Auto for all installed team leads and after approval', async () => {
	await projectLink('demo').click();
	await newTask().click();
	await form().getByLabel('Team execution').selectOption('auto');
	await form().getByRole('combobox', { name: 'Lead', exact: true }).selectOption('claude');
	const mode = form().getByLabel('Lead mode');
	await mode.selectOption('auto');
	await expect(mode).toHaveValue('auto');
	await mode.selectOption('plan');
	await form().getByLabel('After approval').selectOption('auto');
	await expect(form().getByLabel('After approval')).toHaveValue('auto');
	await form().getByLabel('After approval').selectOption('edit');
	for (const provider of ['codex', 'antigravity']) {
		await form().getByRole('combobox', { name: 'Lead', exact: true }).selectOption(provider);
		await form().getByLabel('After approval').selectOption('auto');
		await mode.selectOption('auto');
		await expect(mode).toHaveValue('auto');
		await mode.selectOption('plan');
	}
	await openAction('Go to overview');
});

test('edits a team with mouse and keyboard and applies it to this task only', async () => {
	await projectLink('demo').click();
	await newTask().click();
	await form().getByLabel('Team execution').selectOption('solo');
	await form().getByText(/^Team ·/).click();
	await form().getByRole('button', { name: 'Edit team' }).click();
	const sheet = page.getByRole('dialog', { name: 'Edit team' });
	await expect(sheet).toBeVisible();

	await sheet.getByRole('button', { name: /One assistant/ }).click();
	await page.getByRole('menuitem', { name: /Codex.*Antigravity.*Claude/i }).click();

	await page.getByRole('button', { name: 'Choose provider for Lead' }).click();
	const picker = page.getByRole('dialog', { name: 'Choose provider for Lead' });
	await expect(picker).toBeVisible();
	await shot('team-picker');
	await page.keyboard.press('Escape');
	await expect(picker).toBeHidden();
	await expect(sheet).toBeVisible();

	await page.getByRole('button', { name: /Choose provider for Builder 1/ }).click();
	const builder = page.getByRole('dialog', { name: /Choose provider for Builder 1/ });
	await builder.getByLabel('Search provider').fill('claude');
	await page.keyboard.press('Enter');
	await expect(builder).toBeHidden();

	await page.getByRole('button', { name: /Skills and permissions/ }).click();
	await page.getByRole('button', { name: 'orch-e2e-skill', exact: true }).click();
	await expect(page.getByRole('button', { name: /Skills and permissions/ })).toContainText('1 skill');

	await page.getByRole('button', { name: /Apply team/ }).click();
	await expect(sheet).toBeHidden();
	await expect(form().getByLabel(/^Workflow/)).toBeVisible();
	await form().getByRole('button', { name: 'Cancel' }).click();
});

test('opens the editor, saves a file, runs a terminal and reconnects after reload', async () => {
	await openAction('Files & Editor');
	await page.getByTitle(info().repo).first().click();
	await page.getByRole('button', { name: 'notes.txt', exact: true }).click();
	const editor = page.getByTestId('editor');
	await expect(editor).toContainText('first line');
	await editor.locator('.view-lines').click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type('edited in the browser');
	await expect(page.getByTitle('Unsaved changes')).toBeVisible();
	await page.keyboard.press('ControlOrMeta+s');
	await expect.poll(() => readFileSync(join(info().repo, 'notes.txt'), 'utf8')).toBe('edited in the browser');
	await expect(page.getByTitle('Unsaved changes')).toBeHidden();

	// Monaco owns its own shortcuts (Cmd/Ctrl+K must not hijack the editor); click Actions button to navigate.
	await openAction('Live Terminals', true);
	await page.getByRole('button', { name: 'New terminal' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Start' }).click();
	const terminal = page.getByTestId('terminal');
	await expect(terminal.locator('.xterm')).toBeVisible();
	await page.waitForTimeout(800);
	await terminal.click();
	await page.keyboard.type('echo marker-$((40+2))\n');
	await expect(terminal).toContainText('marker-42');

	// Reload detaches; session stays alive and reconnects.
	await page.reload();
	await expect(page.getByLabel('Reopen a running session')).toBeVisible();
	await page.getByLabel('Reopen a running session').selectOption({ index: 1 });
	await expect(page.getByTestId('terminal')).toContainText('marker-42');
});

test('shows uncommitted changes by folder', async () => {
	const top = join(info().repo, 'packages');
	mkdirSync(join(top, 'web/src'), { recursive: true });
	mkdirSync(join(top, 'web/docs'));
	for (const file of ['web/src/one.ts', 'web/src/two.ts', 'web/docs/guide.md']) writeFileSync(join(top, file), 'new\n');
	await openAction('Git', true);
	const tree = page.getByRole('list', { name: 'Changed files' });
	const src = tree.getByRole('button', { name: 'src 2', exact: true });
	// Folders that only hold one folder share a row.
	await expect(tree.getByRole('button', { name: 'packages/web 3', exact: true })).toBeVisible();
	await expect(tree.getByRole('button', { name: 'U one.ts', exact: true })).toBeVisible();
	await expect(tree.getByRole('button', { name: 'M notes.txt', exact: true })).toBeVisible();
	await shot('git-tree');
	await src.click();
	await expect(tree.getByRole('button', { name: 'U one.ts', exact: true })).toBeHidden();
	await expect(tree.getByRole('button', { name: 'U guide.md', exact: true })).toBeVisible();
	await src.click();
	await tree.getByRole('button', { name: 'U two.ts', exact: true }).click();
	await expect(page.getByRole('tab', { name: /two\.ts \(changes\)/ })).toBeVisible();
	await openAction('Git', true);
	await tree.getByRole('button', { name: 'M notes.txt', exact: true }).click();
	await expect(page.locator('.monaco-diff-editor .modified .view-lines').filter({ hasText: /edited/ }).first()).toContainText('edited in the browser');
	await expect(page.locator('.monaco-diff-editor .line-insert').first()).toBeVisible();
	await shot('git-diff');
	rmSync(top, { recursive: true });
});

test('reaches all workspace views via Actions', async () => {
	await openAction('Usage & Quotas', true);
	await expect(page.getByTestId('usage-breakdown')).toContainText('Claude Code');

	await openAction('Agents & History');
	await expect(page.getByText('Weekly nutrition summary').first()).toBeVisible();

	await openAction('Saved teams');
	await page.getByRole('button', { name: /Solo Codex/ }).click();
	await expect(page.getByTestId('routing-preview')).toContainText('Does the task');

	await openAction('Harness & Rules');
	await page.getByLabel('Preset').selectOption('fast-path');
	await expect(page.getByText('Delegation rules')).toBeVisible();

	await openAction('Skills');
	await expect(page.getByRole('button', { name: 'New skill' })).toBeVisible();

	await openAction('Computers & Tools');
	await expect(page.getByTestId('machine')).toContainText('Claude Code');

	await openAction('Settings');
	await expect(page.getByRole('cell', { name: 'demo', exact: true })).toBeVisible();

	await openAction('Help & Shortcuts');
	await expect(page.getByRole('dialog')).toContainText('How Orch works');
	await page.keyboard.press('Escape');
});

test('projects, tasks and actions stay reachable at phone width', async () => {
	await openAction('Go to overview');
	await page.setViewportSize({ width: 390, height: 844 });
	await noSideScroll();
	await expect(navigation()).toBeHidden();
	await shot('phone-overview');

	await page.getByRole('button', { name: 'Open navigation' }).click();
	await expect(navigation()).toBeVisible();
	await shot('phone-navigation');
	await projectLink('demo').click();
	await expect(navigation()).toBeHidden();
	await expect(page.getByRole('heading', { level: 1, name: 'demo' })).toBeVisible();

	await page.locator('button.task[data-run]').first().click();
	await expect(message()).toBeInViewport();
	await noSideScroll();
	await shot('phone-task');
	await expect(task().getByRole('button', { name: 'Attach files' })).toBeInViewport();
	await message().fill('dev@example.org');
	await expect(task().getByRole('listbox')).toHaveCount(0);
	await message().fill('Inspect @not');
	await expect(task().getByRole('option', { name: 'notes.txt', exact: true })).toBeVisible();
	await message().press('Tab');
	await expect(message()).toHaveValue('Inspect @notes.txt ');
	await message().fill('Inspect @not');
	await task().getByRole('option', { name: 'notes.txt', exact: true }).click();
	await expect(message()).toHaveValue('Inspect @notes.txt ');
	const picker = task().locator('input[type=file]');
	const sample = { name: 'sample.json', mimeType: 'application/json', buffer: Buffer.from('{"ok":true}') };
	await picker.setInputFiles(sample);
	await task().getByRole('button', { name: 'Remove sample.json' }).click();
	await picker.setInputFiles(sample);
	await noSideScroll();
	await shot('phone-files');
	const sent = page.waitForRequest('**/api/sessions/*/message');
	await page.route('**/api/sessions/*/message', (route) => route.fulfill({ json: {} }), { times: 1 });
	await task().getByRole('button', { name: 'Send', exact: true }).click();
	const content = (await sent).postDataJSON().content;
	expect(content).toContain('Inspect @notes.txt');
	const path = JSON.parse(content.split('\n').at(-1));
	expect(readFileSync(path, 'utf8')).toBe('{"ok":true}');
	await expect(task().getByRole('button', { name: 'Remove sample.json' })).toHaveCount(0);
	await task().getByRole('button', { name: 'Close', exact: true }).click();

	await newTask().click();
	// The submit button stays on screen; it reads Plan or Run with the lead's mode.
	await expect(form().getByRole('button', { name: /^(Plan|Run)$/ })).toBeInViewport();
	await shot('phone-new-task');
	await noSideScroll();
	await form().getByRole('button', { name: 'Cancel' }).click();

	await page.getByRole('button', { name: 'Open navigation' }).click();
	await navigation().getByRole('button', { name: 'All actions' }).click();
	await expect(page.getByRole('dialog', { name: 'Actions' })).toBeVisible();
	await noSideScroll();
	await page.keyboard.press('Escape');
});

test('project actions archive, restore, cancel removal and reopen without deleting the folder', async () => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.reload();
	const actions = navigation().getByRole('button', { name: 'Project actions for plain' });
	const menu = (name: string) => page.getByRole('menuitem', { name });
	await projectLink('plain').click();
	await actions.click();
	await shot('project-actions');
	await menu('Archive project').click();
	await expect(actions).toHaveCount(0);
	await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
	await page.reload();
	await navigation().getByRole('button', { name: 'Settings' }).click();
	await page.getByRole('button', { name: 'Restore', exact: true }).click();
	await expect(page.getByText('Archived projects')).toHaveCount(0);
	await openAction('Go to overview');
	await actions.click();
	await menu('Remove project').click();
	await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
	await actions.click();
	await menu('Remove project').click();
	await page.getByRole('dialog').getByRole('button', { name: 'Remove project' }).click();
	await expect(actions).toHaveCount(0);
	await page.reload();
	await navigation().getByRole('button', { name: 'Open folder' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Folder path').fill(info().plain);
	await dialog.getByRole('button', { name: 'Open this folder' }).click();
	await expect(actions).toBeVisible();
});

test('setup walks through the connected server, provider sign-in and project', async () => {
	await navigation().getByRole('button', {name:'Workspace setup'}).click();
	const wizard = page.getByTestId('setup');
	await expect(wizard).toBeVisible();
	await wizard.getByPlaceholder('user@host').fill('demo-box');
	await wizard.getByRole('button', {name: /Tools/}).click();
	await wizard.getByRole('button', {name:'Sign in / status'}).first().click();
	const login = page.getByRole('dialog', {name:'Provider sign-in'});
	await expect(login).toContainText('ssh -t demo-box');
	await login.getByRole('button', {name:'Close sign-in'}).click();
	await wizard.getByRole('button', {name:/Defaults/}).click();
	await expect(wizard.locator('input[name="workspace"]')).toHaveCount(2);
	await wizard.getByRole('button', {name:/Project/}).first().click();
	await wizard.getByRole('button', {name:'Skip setup'}).click();
	await expect(wizard).toBeHidden();
});

test('phone settings require explicit opt-in and let the owner forget the address', async () => {
	await navigation().getByRole('button', {name: 'Settings'}).click();
	await page.setViewportSize({width: 360, height: 740});
	await page.getByText('Connect a phone with Tailscale').click();
	await expect(page.getByText(/Forward .*4318/)).toBeVisible();
	await page.getByLabel('Email address').fill('test@example.invalid');
	await page.getByRole('button', {name:'Yes, email me'}).click();
	await page.getByRole('button', {name:'Turn off and forget my email'}).click();
	await expect(page.getByLabel('Email address')).toHaveValue('');
	await noSideScroll();
});

test('reported no browser errors', () => {
	expect(errors).toEqual([]);
});
