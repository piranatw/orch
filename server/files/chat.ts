import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Host } from '../hosts/types.ts';
import { confine, isDenied, PathError } from '../security/paths.ts';

const skip = ['.git', '.agent-workspace', '.ssh', '.aws', '.gnupg', 'node_modules', 'dist', 'build', '.svelte-kit', '.next', '.venv'];
const unsafe = /[\x00-\x1f\x7f]/;
const secret = /(^|\/)\.env($|\.)/;

// The only additional root here is the server's own data directory. Never follow
// a redirected worktree or upload directory, even if another root permits it.
async function internal(host: Host, path: string) {
	const root = await host.dataDir();
	const real = await host.realpath(root);
	const relative = posix.relative(root, path);
	const target = await confine(host, path, [root]);
	if (relative.startsWith('../') || relative === '..' || target !== posix.join(real, relative)) {
		throw new PathError('Unexpected workspace location');
	}
	return target;
}

export async function attach(host: Host, name: string, data: Buffer) {
	if (!name || name === '.' || name === '..' || name.length > 180 || /[\\/]/.test(name) || unsafe.test(name) || secret.test(name) || isDenied('/' + name))
		throw Object.assign(new Error('Choose a different file. Invalid or protected filename.'), { status: 400 });
	if (data.length > 20 * 1024 * 1024) throw Object.assign(new Error('Attachments must be 20 MB or smaller.'), { status: 413 });
	const path = posix.join(await host.dataDir(), 'attachments', randomUUID(), name);
	const target = await internal(host, path);
	await host.mkdir(posix.dirname(target));
	await host.writeFile(await internal(host, path), data, 0o600);
	return { path: target };
}

// Share one listing across a burst of keystrokes, including on SSH machines.
const listings = new WeakMap<Host, { cwd: string; expires: number; files: Promise<string[]> }>();

async function listFiles(host: Host, cwd: string) {
	const prune = skip.flatMap((name) => ['-name', name, '-o']).slice(0, -1);
	// find does not follow symlinks. A NUL delimiter keeps unusual names intact.
	const result = await host.exec(['find', '.', '(', ...prune, ')', '-prune', '-o', '-type', 'f', '-print0'], { cwd, timeoutMs: 10000 });
	if (result.code !== 0) throw Object.assign(new Error('Could not list project files.'), { status: 409 });
	return result.stdout.split('\0').map((p) => p.slice(2))
		.filter((p) => p && !unsafe.test(p) && !secret.test(p) && !isDenied(posix.join(cwd, p)))
		.sort((a, b) => a.length - b.length || a.localeCompare(b));
}

export async function projectFiles(host: Host, folder: string, worktree: boolean, query: string) {
	const cwd = worktree ? await internal(host, folder) : await confine(host, folder);
	let entry = listings.get(host);
	if (!entry || entry.cwd !== cwd || entry.expires < Date.now()) {
		const files = listFiles(host, cwd);
		entry = { cwd, expires: Date.now() + 5000, files };
		listings.set(host, entry);
		files.catch(() => {
			if (listings.get(host)?.files === files) listings.delete(host);
		});
	}
	const needle = query.toLowerCase();
	const matches: string[] = [];
	for (const name of await entry.files) {
		if (name.toLowerCase().includes(needle)) matches.push(name);
		if (matches.length === 30) break;
	}
	return matches;
}
