import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import type { Sampler } from '../server/resources/governor.ts';
import { installFixtures } from './fixtures/install.ts';

export interface TestServer {
	dir: string;
	root: string;
	url: string;
	/** Empty when the server needs no token. */
	token: string;
	app: ReturnType<typeof createApp>['app'];
	cookie: string;
	api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }>;
	login(terminals?: boolean): Promise<void>;
	/** Restarts the server on the same data, as a crash or reboot would. */
	restart(): Promise<void>;
	close(): Promise<void>;
}

/** A real server on a random port with its own data folder, separate from any live one. */
export async function startServer(port = 0, env: NodeJS.ProcessEnv = {}, sampler?: Sampler): Promise<TestServer> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aw-test-')));
	const root = join(dir, 'root');
	mkdirSync(root);
	const socket = `aw-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
	process.env.AW_TMUX_SOCKET = socket;
	// How busy this computer is must not decide whether a test passes; its own tests turn the guard on.
	const config = () => loadConfig({ AW_HOME: join(dir, 'home'), AW_ROOTS: root, AW_PORT: String(port), AW_RESOURCE_GUARD: 'off', ...env });
	let running = createApp(config(), { sampler });
	const listen = () => new Promise<void>((r) => running.server.listen(port, '127.0.0.1', () => r()));
	await listen();

	const server: TestServer = {
		dir,
		root,
		url: '',
		token: running.app.config.accessToken ?? '',
		app: running.app,
		cookie: '',
		async api(method, path, body) {
			const response = await fetch(server.url + path, {
				method,
				headers: {
					cookie: server.cookie,
					origin: server.url,
					...(body === undefined || body instanceof Uint8Array ? {} : { 'content-type': 'application/json' })
				},
				body: body === undefined ? undefined : body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body)
			});
			const setCookie = response.headers.get('set-cookie');
			if (setCookie) server.cookie = setCookie.split(';')[0];
			const text = await response.text();
			let data: any = text;
			try {
				data = JSON.parse(text);
			} catch {
				// Downloads are not JSON.
			}
			return { status: response.status, data };
		},
		async login(terminals = false) {
			if (!server.token) return;
			await server.api('POST', '/api/auth/login', { token: server.token });
			if (terminals) await server.api('POST', '/api/auth/unlock-terminal', { token: server.token });
		},
		async restart() {
			await running.close();
			running = createApp(config(), { sampler });
			await listen();
			server.app = running.app;
			server.url = `http://127.0.0.1:${(running.server.address() as AddressInfo).port}`;
			server.cookie = '';
			await server.login(true);
		},
		async close() {
			await running.close();
			try {
				execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
			} catch {
				// No tmux server was started.
			}
			rmSync(dir, { recursive: true, force: true });
		}
	};
	server.url = `http://127.0.0.1:${(running.server.address() as AddressInfo).port}`;
	return server;
}

export async function until<T>(fn: () => T | Promise<T>, timeoutMs = 20_000, what = 'condition'): Promise<NonNullable<T>> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const value = await fn();
		if (value) return value as NonNullable<T>;
		if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

/** Points the server machine at the fixture CLIs. */
export async function useFixtures(server: TestServer) {
	const fixtures = installFixtures(server.dir);
	await server.login(true);
	const local = (await server.api('GET', '/api/machines')).data.find((m: any) => m.id === 'local');
	await server.api('PUT', '/api/machines/local', { ...local, cliPaths: fixtures.cliPaths });
	return fixtures;
}
