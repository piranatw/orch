import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from '../hosts/env.ts';
import type { Host } from '../hosts/types.ts';

const RUNNER = readFileSync(fileURLToPath(new URL('./runner.sh', import.meta.url)), 'utf8');

export interface JobSpec {
	argv: string[];
	cwd: string;
	env: Record<string, string>;
	stdin: string;
}

/** Writes the job files and starts it. Returns the pid of the runner. */
export async function startJob(host: Host, dir: string, spec: JobSpec): Promise<number> {
	await host.mkdir(dir);
	const runner = posix.join(posix.dirname(dir), 'runner.sh');
	await host.writeFile(runner, RUNNER, 0o700);
	await Promise.all(spec.argv.map((arg, i) => host.writeFile(posix.join(dir, `arg${i}`), arg, 0o600)));
	await host.writeFile(posix.join(dir, 'argc'), String(spec.argv.length), 0o600);
	await host.writeFile(posix.join(dir, 'cwd'), spec.cwd, 0o600);
	await host.writeFile(posix.join(dir, 'stdin'), spec.stdin, 0o600);
	await host.writeFile(posix.join(dir, 'stdout'), '', 0o600);
	await host.writeFile(posix.join(dir, 'stderr'), '', 0o600);
	const env = Object.entries(spec.env)
		.filter(([name]) => /^[A-Z_][A-Z0-9_]*$/i.test(name))
		.map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
		.join('');
	if (env) await host.writeFile(posix.join(dir, 'env'), env, 0o600);
	return host.startDetached(['/bin/sh', runner, dir]);
}

export interface JobPoll {
	data: Buffer;
	exitCode: number | null;
}

/** Reads new output. The exit status is read first so that no output can be missed. */
export async function pollJob(host: Host, dir: string, offset: number): Promise<JobPoll> {
	const exit = await host.readFrom(posix.join(dir, 'exit'), 0, 32);
	const data = await host.readFrom(posix.join(dir, 'stdout'), offset);
	const text = exit.toString().trim();
	return { data, exitCode: text ? Number(text) : null };
}

export async function jobErrors(host: Host, dir: string): Promise<string> {
	const file = posix.join(dir, 'stderr');
	const info = await host.stat(file);
	if (!info) return '';
	return (await host.readFrom(file, Math.max(0, info.size - 8000), 8000)).toString();
}

export function jobAlive(host: Host, pid: number, dir: string): Promise<boolean> {
	return host.isAlive(pid, dir);
}

/** Removes raw logs once their redacted content is in the database. */
export async function cleanJob(host: Host, dir: string): Promise<void> {
	await host.remove(dir).catch(() => {});
}
