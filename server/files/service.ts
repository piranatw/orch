import { posix } from 'node:path';
import type { FileEntry } from '../../shared/types.ts';
import type { Machines } from '../hosts/registry.ts';
import { confine, isDenied, PathError } from '../security/paths.ts';

const MAX_EDIT = 5 * 1024 * 1024;
const MAX_TRANSFER = 20 * 1024 * 1024;
const SKIP = ['node_modules', '.git', '.svelte-kit', 'build', 'dist'];

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

export class Files {
	constructor(private machines: Machines) {}

	private async at(machineId: string, path: string) {
		const host = this.machines.host(machineId);
		return { host, path: await confine(host, path) };
	}

	async list(machineId: string, dir: string): Promise<FileEntry[]> {
		const { host, path } = await this.at(machineId, dir);
		const entries = await host.list(path);
		return entries
			.filter((e) => !isDenied(e.path))
			.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
	}

	async read(machineId: string, file: string) {
		const { host, path } = await this.at(machineId, file);
		const info = await host.stat(path);
		if (!info || info.type !== 'file') throw fail('Not a file', 404);
		if (info.size > MAX_EDIT) throw fail('File is too large to open in the editor; download it instead');
		const data = await host.readFile(path, MAX_EDIT);
		const binary = data.subarray(0, 8000).includes(0);
		return { path, content: binary ? '' : data.toString('utf8'), binary, size: info.size, mtime: info.mtime };
	}

	async download(machineId: string, file: string): Promise<{ name: string; data: Buffer }> {
		const { host, path } = await this.at(machineId, file);
		return { name: posix.basename(path), data: await host.readFile(path, MAX_TRANSFER) };
	}

	/** `expectedMtime` rejects a save over a change made elsewhere. */
	async write(machineId: string, file: string, content: Buffer | string, expectedMtime?: number) {
		const { host, path } = await this.at(machineId, file);
		const info = await host.stat(path);
		if (info?.type === 'dir') throw fail('That is a folder');
		if (expectedMtime !== undefined && info && Math.abs(info.mtime - expectedMtime) > 1) {
			throw fail('The file changed on disk since it was opened', 409);
		}
		await host.writeFile(path, content);
		return { path, mtime: (await host.stat(path))!.mtime };
	}

	async create(machineId: string, target: string, type: 'file' | 'dir') {
		const { host, path } = await this.at(machineId, target);
		if (await host.stat(path)) throw fail('Already exists', 409);
		if (type === 'dir') await host.mkdir(path);
		else await host.writeFile(path, '');
		return { path };
	}

	async upload(machineId: string, dir: string, name: string, data: Buffer, overwrite: boolean) {
		if (!name || name.includes('/') || name === '.' || name === '..') throw fail('Invalid file name');
		if (data.length > MAX_TRANSFER) throw fail('Upload is too large');
		const { host, path } = await this.at(machineId, posix.join(dir, name));
		if (!overwrite && (await host.stat(path))) throw fail('A file with that name already exists', 409);
		await host.writeFile(path, data);
		return { path };
	}

	/** Renaming acts on the link itself, so the parent is what gets resolved. */
	private async entry(machineId: string, target: string) {
		const { host, path: parent } = await this.at(machineId, posix.dirname(posix.normalize(target)));
		const path = posix.join(parent, posix.basename(target));
		if (isDenied(path)) throw new PathError('This location holds credentials and is not accessible');
		for (const root of host.machine.roots) {
			if ((await host.realpath(root).catch(() => null)) === path) throw fail('A root folder cannot be changed');
		}
		return { host, path };
	}

	async rename(machineId: string, from: string, to: string) {
		const source = await this.entry(machineId, from);
		const target = await this.entry(machineId, to);
		if (await target.host.stat(target.path)) throw fail('The destination already exists', 409);
		await source.host.rename(source.path, target.path);
		return { path: target.path };
	}

	async remove(machineId: string, target: string, confirmed: boolean) {
		if (!confirmed) throw fail('Deletion must be confirmed');
		const { host, path } = await this.entry(machineId, target);
		await host.remove(path);
		return { path };
	}

	/** Cross-machine copies only happen through this explicit request. */
	async transfer(fromMachine: string, fromPath: string, toMachine: string, toDir: string, overwrite: boolean) {
		const file = await this.download(fromMachine, fromPath);
		return this.upload(toMachine, toDir, file.name, file.data, overwrite);
	}

	async search(machineId: string, dir: string, query: string, mode: 'name' | 'content') {
		if (!query.trim()) return [];
		const { host, path } = await this.at(machineId, dir);
		const prune = SKIP.flatMap((name) => ['-name', name, '-o']).slice(0, -1);
		const argv =
			mode === 'name'
				? ['find', path, '(', ...prune, ')', '-prune', '-o', '-iname', `*${query.replace(/[*?[\]\\]/g, '\\$&')}*`, '-print']
				: ['grep', '-rIniF', ...SKIP.map((name) => `--exclude-dir=${name}`), '--', query, path];
		const result = await host.exec(argv, { timeoutMs: 20_000 });
		return result.stdout
			.split('\n')
			.filter(Boolean)
			.map((line) => {
				if (mode === 'name') return { path: line, line: null as number | null, text: '' };
				const match = line.match(/^(.*?):(\d+):(.*)$/);
				return match ? { path: match[1], line: Number(match[2]), text: match[3].slice(0, 200) } : null;
			})
			.filter((r) => r !== null)
			.filter((r) => !isDenied(r.path))
			.slice(0, 500);
	}
}
