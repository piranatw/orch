// Git operations. Nothing here pushes, merges into a user's branch or discards their work:
// snapshots use a private index, and agents work on separate aw/ branches.

import { posix } from 'node:path';
import type { Host } from '../hosts/types.ts';

const IDENTITY = {
	GIT_AUTHOR_NAME: 'agent-workspace',
	GIT_AUTHOR_EMAIL: 'agent-workspace@localhost',
	GIT_COMMITTER_NAME: 'agent-workspace',
	GIT_COMMITTER_EMAIL: 'agent-workspace@localhost'
};

export async function git(host: Host, repo: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) {
	const result = await host.exec(['git', '-C', repo, '-c', 'core.quotepath=off', ...args], {
		input: options.input,
		env: options.env,
		timeoutMs: 120_000
	});
	return result;
}

async function must(host: Host, repo: string, args: string[], options: Parameters<typeof git>[3] = {}): Promise<string> {
	const result = await git(host, repo, args, options);
	if (result.code !== 0) throw Object.assign(new Error(`git ${args[0] === '-c' ? args[2] : args[0]}: ${result.stderr.trim() || result.stdout.trim()}`), { status: 409 });
	return result.stdout;
}

export async function repoRoot(host: Host, dir: string): Promise<string | null> {
	const result = await git(host, dir, ['rev-parse', '--show-toplevel']);
	return result.code === 0 ? result.stdout.trim() : null;
}

export async function headCommit(host: Host, repo: string): Promise<string | null> {
	const result = await git(host, repo, ['rev-parse', '--verify', '-q', 'HEAD']);
	return result.code === 0 ? result.stdout.trim() : null;
}

export async function currentBranch(host: Host, repo: string): Promise<string> {
	return (await git(host, repo, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim() || '(detached)';
}

/**
 * A commit holding the working tree as it is now, including uncommitted and untracked
 * files. It uses its own index, so the user's staging area and branches are untouched.
 */
export async function snapshot(host: Host, repo: string): Promise<string> {
	const dir = posix.join(await host.dataDir(), 'sessions');
	await host.mkdir(dir);
	const index = posix.join(dir, `index-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	const env = { GIT_INDEX_FILE: index, ...IDENTITY };
	try {
		const head = await headCommit(host, repo);
		if (head) await must(host, repo, ['read-tree', head], { env });
		await must(host, repo, ['add', '-A'], { env });
		const tree = (await must(host, repo, ['write-tree'], { env })).trim();
		return (await must(host, repo, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'agent-workspace snapshot'], { env })).trim();
	} finally {
		await host.remove(index).catch(() => {});
	}
}

export async function diffBetween(host: Host, repo: string, from: string, to: string) {
	const patch = await must(host, repo, ['diff', '--binary', '--no-color', '--no-ext-diff', from, to]);
	const names = await must(host, repo, ['diff', '--name-only', from, to]);
	return { patch, files: names.split('\n').filter(Boolean) };
}

// The app's own temporary worktrees run without repository hooks: a hook written for a
// person's checkout can fail there (e.g. a tool missing from a non-interactive PATH).
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

export async function addWorktree(host: Host, repo: string, path: string, branch: string, base: string): Promise<void> {
	if (await host.stat(path)) return;
	await host.mkdir(posix.dirname(path));
	await must(host, repo, [...NO_HOOKS, 'worktree', 'add', '-B', branch, path, base]);
}

/** Puts one of our own integration worktrees back to the base. */
export async function resetWorktree(host: Host, path: string, base: string): Promise<void> {
	await must(host, path, [...NO_HOOKS, 'reset', '--hard', base]);
	await must(host, path, ['clean', '-fdq']);
}

/** Applies a worker's patch on the integration branch; on conflict nothing of it remains. */
export async function integratePatch(host: Host, path: string, patch: string, label: string): Promise<string | null> {
	if (!patch.trim()) return null;
	const applied = await git(host, path, ['apply', '--index', '--3way', '--whitespace=nowarn', '-'], { input: patch });
	if (applied.code !== 0) {
		await must(host, path, ['reset', '--hard', 'HEAD']);
		await must(host, path, ['clean', '-fdq']);
		return `Integration conflict in ${label}: ${applied.stderr.trim().slice(0, 600)}`;
	}
	await must(host, path, [...NO_HOOKS, 'commit', '-q', '--no-verify', '--allow-empty', '-m', `agent-workspace: ${label}`], { env: IDENTITY });
	return null;
}

/** Applies reviewed changes to the user's working tree, only if they apply cleanly. */
export async function applyToWorkingTree(host: Host, repo: string, patch: string): Promise<void> {
	if (!patch.trim()) return;
	await must(host, repo, ['apply', '--check', '--whitespace=nowarn', '-'], { input: patch });
	await must(host, repo, ['apply', '--whitespace=nowarn', '-'], { input: patch });
}

export async function removeWorktree(host: Host, repo: string, path: string, branch: string): Promise<void> {
	await git(host, repo, ['worktree', 'remove', '--force', path]);
	if (branch.startsWith('aw/')) await git(host, repo, ['branch', '-D', branch]);
}

export async function status(host: Host, dir: string) {
	const repo = await repoRoot(host, dir);
	if (!repo) return { repo: null as null };
	const output = await must(host, repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
	const parts = output.split('\0').filter(Boolean);
	const files: { status: string; path: string }[] = [];
	for (let i = 0; i < parts.length; i++) {
		const code = parts[i].slice(0, 2);
		files.push({ status: code.trim() || '?', path: parts[i].slice(3) });
		// A rename is followed by the original path.
		if (code.startsWith('R') || code.startsWith('C')) i++;
	}
	const branch = await currentBranch(host, repo);
	const branches = (await git(host, repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter(Boolean);
	return { repo, branch, branches, files };
}

export async function log(host: Host, repo: string, limit = 50) {
	const result = await git(host, repo, ['log', `-${limit}`, '--format=%H%x1f%an%x1f%at%x1f%s']);
	return result.stdout
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const [hash, author, time, subject] = line.split('\x1f');
			return { hash, author, time: Number(time) * 1000, subject };
		});
}

/** The committed and current versions of one file, for a side-by-side view. */
export async function fileVersions(host: Host, repo: string, file: string) {
	const previous = await git(host, repo, ['show', `HEAD:${file}`]);
	const current = await host.readFile(posix.join(repo, file), 2_000_000).catch(() => Buffer.alloc(0));
	return { original: previous.code === 0 ? previous.stdout : '', modified: current.toString('utf8') };
}

/** Switches branch. Git itself refuses when that would overwrite uncommitted changes. */
export async function switchBranch(host: Host, repo: string, branch: string): Promise<void> {
	const branches = (await must(host, repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n');
	if (!branches.includes(branch)) throw Object.assign(new Error('Unknown branch'), { status: 400 });
	await must(host, repo, ['switch', branch]);
}
