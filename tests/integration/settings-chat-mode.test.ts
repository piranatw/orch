// The chat mode preference is saved on the server, so it outlives the browser tab and the app.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startServer, type TestServer } from '../helpers.ts';

let s: TestServer;

beforeEach(async () => {
	s = await startServer();
	await s.login();
});
afterEach(() => s.close());

const settings = async () => (await s.api('GET', '/api/settings')).data;
const save = (body: unknown) => s.api('PUT', '/api/settings', body);

it('defaults to desktop when unset or when the stored value is unexpected', async () => {
	expect((await settings()).chatMode).toBe('desktop');
	s.app.store.setSetting('chatMode', 'hologram');
	expect((await settings()).chatMode).toBe('desktop');
});

it('switches to terminal and back to desktop', async () => {
	for (const chatMode of ['terminal', 'desktop']) {
		expect(await save({ chatMode })).toEqual({ status: 200, data: { ok: true, chatMode } });
		expect((await settings()).chatMode).toBe(chatMode);
	}
});

it('rejects invalid values without saving any part of the request', async () => {
	await save({ chatMode: 'terminal' });
	for (const chatMode of ['Terminal', '', null, true, ['desktop'], { mode: 'desktop' }]) {
		const response = await save({ chatMode, memoryInPrompts: false });
		expect(response.status, JSON.stringify(chatMode)).toBe(400);
		expect(JSON.stringify(response.data)).toContain('Invalid chat mode');
	}
	expect(await settings()).toMatchObject({ chatMode: 'terminal', memoryInPrompts: true });
});

it('keeps the chat mode and the other settings independent', async () => {
	const providerDefaults = { claude: { model: 'some-model', reasoning: 'high' } };
	await save({ chatMode: 'terminal' });
	expect((await save({ providerDefaults, memoryInPrompts: false })).data.ok).toBe(true);
	expect(await settings()).toEqual({ providerDefaults, memoryInPrompts: false, chatMode: 'terminal' });
	await save({ chatMode: 'desktop' });
	expect(await settings()).toEqual({ providerDefaults, memoryInPrompts: false, chatMode: 'desktop' });
});

it('keeps the saved mode across an application restart', async () => {
	await save({ chatMode: 'terminal' });
	await s.restart();
	expect((await settings()).chatMode).toBe('terminal');
});
