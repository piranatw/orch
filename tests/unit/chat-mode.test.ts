// The chat mode preference: where it starts, what overrides it, and how it is saved.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let stored: Map<string, string>;
/** What the server holds. */
let saved: unknown;
let puts: unknown[];
/** Replaces the answer to one kind of settings request. */
let onSettings: ((method: string) => Promise<Response> | undefined) | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface Store {
	normalizeChatMode: (value: unknown) => string;
	ui: { chatMode: string; toasts: { text: string; error: boolean }[]; boot: () => Promise<void>; setChatMode: (mode: string) => Promise<void> };
}
// Typed by hand: the server's tsconfig also checks tests and cannot follow imports into the frontend.
const STORE: string = '../../src/lib/stores/state.svelte.ts';

/** A fresh copy of the store, as after a page reload. Runes are plain values here. */
async function open(): Promise<Store> {
	vi.resetModules();
	return import(STORE);
}

beforeEach(() => {
	stored = new Map();
	saved = undefined;
	puts = [];
	onSettings = null;
	vi.stubGlobal('$state', (value: unknown) => value);
	vi.stubGlobal('$derived', (value: unknown) => value);
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => void stored.set(key, value)
	});
	vi.stubGlobal('location', { hash: '', protocol: 'http:', host: 'localhost', pathname: '/' });
	vi.stubGlobal('history', { replaceState: () => {} });
	vi.stubGlobal('WebSocket', class {});
	vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
		if (path === '/api/auth/me') return json({ tokenRequired: false, authenticated: true, terminalUnlocked: true });
		if (path === '/api/snapshot') return json({ seq: 1, data: {} });
		if (path !== '/api/settings') throw new Error(`Unexpected request: ${path}`);
		const custom = onSettings?.(init.method!);
		if (init.method === 'PUT') puts.push(JSON.parse(String(init.body)));
		if (custom) return custom;
		if (init.method === 'PUT') saved = (puts.at(-1) as { chatMode: unknown }).chatMode;
		return json({ chatMode: saved });
	});
});
afterEach(() => vi.unstubAllGlobals());

it('uses Desktop for a missing or invalid preference', async () => {
	const { normalizeChatMode, ui } = await open();
	expect(ui.chatMode).toBe('desktop');
	for (const value of [undefined, null, '', 'Terminal', 1, {}, ['terminal']]) expect(normalizeChatMode(value)).toBe('desktop');
	expect(normalizeChatMode('terminal')).toBe('terminal');
	stored.set('aw.chatMode', 'hologram');
	expect((await open()).ui.chatMode).toBe('desktop');
});

it('still starts when the browser refuses storage', async () => {
	const refuse = () => {
		throw new Error('denied');
	};
	vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse });
	const { ui } = await open();
	expect(ui.chatMode).toBe('desktop');
	await ui.setChatMode('terminal');
	expect(ui.chatMode).toBe('terminal');
	expect(saved).toBe('terminal');
});

it('switches before the server answers, and survives a reload', async () => {
	const { ui } = await open();
	const saving = ui.setChatMode('terminal');
	expect(ui.chatMode).toBe('terminal');
	expect(stored.get('aw.chatMode')).toBe('terminal');
	await saving;
	expect(puts).toEqual([{ chatMode: 'terminal' }]);

	const again = (await open()).ui;
	expect(again.chatMode).toBe('terminal');
	await again.setChatMode('desktop');
	expect(saved).toBe('desktop');
	expect((await open()).ui.chatMode).toBe('desktop');
});

it('saves quick changes in the order they were made', async () => {
	const { ui } = await open();
	await Promise.all([ui.setChatMode('terminal'), ui.setChatMode('desktop'), ui.setChatMode('terminal')]);
	expect(puts).toEqual([{ chatMode: 'terminal' }, { chatMode: 'desktop' }, { chatMode: 'terminal' }]);
	expect(ui.chatMode).toBe('terminal');
});

it('says so when saving fails, and can save again', async () => {
	const { ui } = await open();
	vi.useFakeTimers({ toFake: ['setTimeout'] });
	onSettings = async () => json({ error: 'Disk full' }, 500);
	await ui.setChatMode('terminal');
	vi.useRealTimers();
	expect(ui.toasts).toMatchObject([{ text: 'Disk full', error: true }]);
	expect(ui.chatMode).toBe('terminal');
	onSettings = null;
	await ui.setChatMode('terminal');
	expect(saved).toBe('terminal');
});

it('adopts the server preference at start, unless it is unusable', async () => {
	saved = 'terminal';
	const { ui } = await open();
	await ui.boot();
	await vi.waitFor(() => expect(ui.chatMode).toBe('terminal'));
	expect(stored.get('aw.chatMode')).toBe('terminal');

	let asked = 0;
	for (const answer of [() => json({ chatMode: 'hologram' }), () => json({ error: 'broken' }, 500)]) {
		onSettings = async () => (asked++, answer());
		const { ui: next } = await open();
		await next.boot();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(next.chatMode).toBe('terminal');
	}
	expect(asked).toBe(2);
});

it('keeps a choice made while the server was still answering', async () => {
	let answer = (_: Response) => {};
	onSettings = (method) => (method === 'GET' ? new Promise((resolve) => (answer = resolve)) : undefined);
	const { ui } = await open();
	await ui.boot();
	await ui.setChatMode('terminal');
	answer(json({ chatMode: 'desktop' }));
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect(ui.chatMode).toBe('terminal');
	expect(stored.get('aw.chatMode')).toBe('terminal');
});
