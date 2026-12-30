import { posix } from 'node:path';
import type { Host } from '../hosts/types.ts';

// Provider logins and other credentials stay unreachable even inside an allowed root.
const DENIED: RegExp[] = [
	/\/\.ssh(\/|$)/,
	/\/\.gnupg(\/|$)/,
	/\/\.aws(\/|$)/,
	/\/\.codex\/(auth|.*token)[^/]*$/,
	/\/\.claude\/\.credentials[^/]*$/,
	/\/\.claude\.json[^/]*$/,
	/\/\.gemini\/(oauth_creds|google_accounts)[^/]*$/,
	/\/[^/]*oauth-token[^/]*$/,
	/\/\.netrc$/,
	/\/\.npmrc$/,
	/\/\.agent-workspace\/(config|sessions|workspace\.db[^/]*)(\/|$)/
];

export class PathError extends Error {
	readonly status = 403;
}

export const isDenied = (path: string) => DENIED.some((pattern) => pattern.test(path));

const inside = (root: string, path: string) =>
	path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);

/** Resolves symlinks in the longest existing prefix, so new files can be checked too. */
export async function resolveReal(host: Host, path: string): Promise<string> {
	let current = path;
	const missing: string[] = [];
	for (;;) {
		try {
			const real = await host.realpath(current);
			return posix.join(real, ...missing);
		} catch (error) {
			const code = (error as { code?: unknown }).code;
			if (code !== 'ENOENT' && code !== 2) throw error;
			// A dangling symlink would let a later write escape the root.
			const parent = posix.dirname(current);
			const listed = await host.list(parent).catch(() => []);
			if (listed.some((e) => e.name === posix.basename(current) && e.type === 'link')) {
				throw new PathError('Dangling symbolic link');
			}
			if (parent === current) throw new PathError('Path cannot be resolved');
			missing.unshift(posix.basename(current));
			current = parent;
		}
	}
}

/** Returns the real path, or throws when it is outside the machine's configured roots. */
export async function confine(host: Host, path: string, extraRoots: string[] = []): Promise<string> {
	if (!path || !posix.isAbsolute(path) || path.includes('\0')) {
		throw new PathError('An absolute path is required');
	}
	const real = await resolveReal(host, posix.normalize(path));
	if (isDenied(real) || isDenied(posix.normalize(path))) {
		throw new PathError('This location holds credentials and is not accessible');
	}
	for (const root of [...host.machine.roots, ...extraRoots]) {
		const realRoot = await host.realpath(root).catch(() => null);
		if (realRoot && inside(realRoot, real)) return real;
	}
	throw new PathError(`Outside the allowed folders of ${host.machine.name}. Add a root on the Machines page.`);
}
