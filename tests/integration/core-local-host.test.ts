import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redact } from '../../server/security/redact.ts';
import { startServer, until, type TestServer } from '../helpers.ts';

let s: TestServer;
beforeAll(async () => {
	// Reachable under another host name, so the access token applies.
	s = await startServer(0, { AW_ALLOWED_HOSTS: 'orch.example' });
});
afterAll(() => s.close());

const file = (name: string) => `/api/files/content?machine=local&path=${encodeURIComponent(join(s.root, name))}`;

function openSocket(path: string, headers: Record<string, string>): Promise<{ ws: WebSocket; output: () => string } | number> {
	return new Promise((resolve) => {
		const ws = new WebSocket(s.url.replace('http', 'ws') + path, { headers });
		let output = '';
		ws.on('message', (raw) => (output += JSON.parse(raw.toString()).data ?? ''));
		ws.on('open', () => resolve({ ws, output: () => output }));
		ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
		ws.on('error', () => {});
	});
}

describe('access control', () => {
	it('refuses files, terminals and events without a sign-in', async () => {
		expect((await s.api('GET', `/api/files?machine=local&path=${s.root}`)).status).toBe(401);
		expect((await s.api('POST', '/api/terminals', { machineId: 'local', cwd: s.root })).status).toBe(401);
		expect(await openSocket('/ws', { origin: s.url })).toBe(401);
		expect(await openSocket('/ws/terminal?session=x', { origin: s.url })).toBe(401);
		expect((await s.api('POST', '/api/auth/login', { token: 'wrong' })).status).toBe(401);
	});

	it('refuses foreign origins and host names, and locks terminals separately', async () => {
		await s.login();
		expect(await openSocket('/ws', { origin: 'http://evil.example', cookie: s.cookie })).toBe(403);
		const cross = await fetch(`${s.url}/api/auth/logout`, { method: 'POST', headers: { cookie: s.cookie, origin: 'http://evil.example' } });
		expect(cross.status).toBe(403);
		const rebound = await new Promise<number>((resolve) => {
			const ws = new WebSocket(s.url.replace('http', 'ws') + '/ws', { headers: { host: 'evil.example', origin: 'http://evil.example', cookie: s.cookie } });
			ws.on('unexpected-response', (_r, res) => resolve(res.statusCode!));
			ws.on('open', () => resolve(101));
			ws.on('error', () => {});
		});
		expect(rebound).toBe(403);
		expect((await s.api('POST', '/api/terminals', { machineId: 'local', cwd: s.root })).status).toBe(423);
		expect(await openSocket('/ws/terminal?session=x', { origin: s.url, cookie: s.cookie })).toBe(423);
	});
});

describe('files', () => {
	beforeAll(() => s.login());

	it('creates, edits, renames, uploads, searches and deletes', async () => {
		await s.api('POST', '/api/files/create', { machine: 'local', path: join(s.root, 'src'), type: 'dir' });
		await s.api('POST', '/api/files/create', { machine: 'local', path: join(s.root, 'src/a.ts'), type: 'file' });
		const saved = await s.api('PUT', '/api/files/content', { machine: 'local', path: join(s.root, 'src/a.ts'), content: 'const needle = 1;\n' });
		expect(saved.status).toBe(200);
		expect((await s.api('GET', file('src/a.ts'))).data.content).toBe('const needle = 1;\n');
		const stale = await s.api('PUT', '/api/files/content', { machine: 'local', path: join(s.root, 'src/a.ts'), content: 'x', expectedMtime: saved.data.mtime - 5000 });
		expect(stale.status).toBe(409);
		await s.api('POST', '/api/files/rename', { machine: 'local', from: join(s.root, 'src/a.ts'), to: join(s.root, 'src/b.ts') });
		await s.api('POST', `/api/files/upload?machine=local&dir=${encodeURIComponent(s.root)}&name=up.txt`, new TextEncoder().encode('uploaded'));
		expect(readFileSync(join(s.root, 'up.txt'), 'utf8')).toBe('uploaded');
		const names = await s.api('GET', `/api/files/search?machine=local&path=${s.root}&q=b.ts`);
		expect(names.data.map((r: any) => r.path)).toContain(join(s.root, 'src/b.ts'));
		const content = await s.api('GET', `/api/files/search?machine=local&path=${s.root}&q=needle&mode=content`);
		expect(content.data[0].line).toBe(1);
		expect((await s.api('POST', '/api/files/delete', { machine: 'local', path: join(s.root, 'up.txt') })).status).toBe(400);
		expect((await s.api('POST', '/api/files/delete', { machine: 'local', path: join(s.root, 'up.txt'), confirm: true })).status).toBe(200);
		expect((await s.api('POST', '/api/files/delete', { machine: 'local', path: s.root, confirm: true })).status).toBe(403);
	});

	it('stays inside configured roots, through symlinks too, and hides credentials', async () => {
		const outside = join(s.dir, 'outside');
		mkdirSync(outside);
		writeFileSync(join(outside, 'secret.txt'), 'private');
		symlinkSync(outside, join(s.root, 'escape'));
		symlinkSync(join(outside, 'not-yet'), join(s.root, 'dangling'));
		mkdirSync(join(s.root, '.codex'));
		writeFileSync(join(s.root, '.codex/auth.json'), '{}');

		for (const path of ['escape/secret.txt', '../outside/secret.txt', '.codex/auth.json', 'dangling']) {
			expect((await s.api('GET', file(path))).status, path).toBe(403);
		}
		const write = await s.api('PUT', '/api/files/content', { machine: 'local', path: join(s.root, 'escape/new.txt'), content: 'x' });
		expect(write.status).toBe(403);
		const listing = await s.api('GET', `/api/files?machine=local&path=${join(s.root, '.codex')}`);
		expect(listing.data).toEqual([]);
	});
});

describe('terminals', () => {
	beforeAll(() => s.login(true));

	it('runs in the chosen folder and survives a browser disconnect', async () => {
		const created = await s.api('POST', '/api/terminals', { machineId: 'local', cwd: s.root, name: 'main' });
		expect(created.status).toBe(200);
		const id = created.data.id;
		const path = `/ws/terminal?session=${id}&cols=120&rows=30`;
		const headers = { origin: s.url, cookie: s.cookie };

		const first = (await openSocket(path, headers)) as Exclude<Awaited<ReturnType<typeof openSocket>>, number>;
		// tmux discards what is typed before its client is on screen.
		await until(() => first.output(), 10_000, 'the terminal to appear');
		first.ws.send(JSON.stringify({ type: 'input', data: 'export AW_MARK=kept; pwd > where.txt\r' }));
		await until(() => {
			try {
				return readFileSync(join(s.root, 'where.txt'), 'utf8').trim() === s.root;
			} catch {
				return false;
			}
		}, 20_000, 'pwd output');
		first.ws.close();

		const second = (await openSocket(path, headers)) as typeof first;
		await until(() => second.output(), 10_000, 'the terminal to appear');
		second.ws.send(JSON.stringify({ type: 'input', data: 'echo "$AW_MARK" > again.txt\r' }));
		await until(() => {
			try {
				return readFileSync(join(s.root, 'again.txt'), 'utf8').trim() === 'kept';
			} catch {
				return false;
			}
		}, 20_000, 'state after reattach');
		second.ws.close();

		await s.api('POST', `/api/terminals/${id}/terminate`, {});
		const sessions = await s.api('GET', '/api/sessions');
		expect(sessions.data.find((x: any) => x.id === id).status).toBe('interrupted');
	});
});

describe('redaction', () => {
	it('removes likely secrets and leaves ordinary text', () => {
		const out = redact('key sk-abcdefghijklmnopqrstuvwxyz password="hunter2hunter2" Authorization: Bearer abcdefghijklmnop https://u:pw1234@host total_tokens: 1200');
		expect(out).not.toMatch(/hunter2|abcdefghijklmnop|pw1234|sk-abc/);
		expect(out).toContain('total_tokens: 1200');
	});
});
