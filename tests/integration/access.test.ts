import { existsSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startServer, type TestServer } from '../helpers.ts';

let s: TestServer;
beforeAll(async () => {
	s = await startServer();
});
afterAll(() => s.close());

const socketStatus = (origin: string) =>
	new Promise<number>((resolve) => {
		const ws = new WebSocket(`${s.url.replace('http', 'ws')}/ws`, { headers: { origin } });
		ws.on('open', () => (ws.close(), resolve(101)));
		ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
		ws.on('error', () => {});
	});

it('needs no token or terminal unlock on this computer', async () => {
	expect(existsSync(join(s.dir, 'home/config/access-token'))).toBe(false);
	expect((await s.api('GET', '/api/auth/me')).data).toEqual({ tokenRequired: false, authenticated: true, terminalUnlocked: true });
	expect((await s.api('GET', '/api/projects')).status).toBe(200);
	expect((await s.api('POST', '/api/terminals', { machineId: 'local', cwd: s.root })).status).toBe(200);
	expect(await socketStatus(s.url)).toBe(101);
});

it('still refuses other websites', async () => {
	const evil = 'http://evil.example';
	expect(await socketStatus(evil)).toBe(403);
	expect((await fetch(`${s.url}/api/terminals`, { method: 'POST', headers: { origin: evil } })).status).toBe(403);
	expect((await fetch(`${s.url}/api/terminals`, { method: 'POST' })).status).toBe(403);
	for (const site of ['cross-site', 'same-site']) {
		expect((await fetch(`${s.url}/api/projects`, { headers: { 'sec-fetch-site': site } })).status).toBe(403);
	}
});
