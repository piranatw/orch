import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

export const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Config {
	home: string;
	host: string;
	port: number;
	allowedHosts: string[];
	/** Initial file roots for the local machine; editable later on the Machines page. */
	roots: string[];
	/** Only set when the app can be reached from outside this computer; null means no sign-in. */
	accessToken: string | null;
	/** False turns off limits, waiting for room and clean-up altogether. */
	resourceGuard: boolean;
	/** The systemd slice that holds every local agent. */
	workerSlice: string;
}

function secretFile(path: string): string {
	if (!existsSync(path)) {
		writeFileSync(path, randomBytes(24).toString('base64url') + '\n', { mode: 0o600 });
	}
	chmodSync(path, 0o600);
	return readFileSync(path, 'utf8').trim();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const home = resolve(env.AW_HOME || join(homedir(), '.agent-workspace'));
	for (const dir of ['', 'config', 'skills', 'harness', 'sessions', 'logs', 'worktrees', 'backups']) {
		mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
	}
	chmodSync(home, 0o700);

	const host = env.AW_HOST || '127.0.0.1';
	const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
	if (!loopback && env.AW_ALLOW_REMOTE !== '1') {
		throw new Error(
			`Refusing to listen on ${host}. Use an SSH tunnel, or set AW_ALLOW_REMOTE=1 on a private network.`
		);
	}
	const allowedHosts = (env.AW_ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
	return {
		home,
		host,
		port: Number(env.AW_PORT || 4317),
		allowedHosts,
		roots: (env.AW_ROOTS || dirname(APP_ROOT)).split(':').filter(Boolean),
		accessToken: loopback && !allowedHosts.length ? null : secretFile(join(home, 'config', 'access-token')),
		resourceGuard: env.AW_RESOURCE_GUARD !== 'off',
		workerSlice: env.AW_WORKER_SLICE || 'orch-workers.slice'
	};
}
