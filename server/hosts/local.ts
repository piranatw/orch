import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as pty from 'node-pty';
import type { FileEntry, Machine } from '../../shared/types.ts';
import type { ContainOptions, Isolation } from '../resources/isolation.ts';
import { cleanEnv } from './env.ts';
import type { ExecOptions, ExecResult, FileStat, Host, Pty, PtyOptions } from './types.ts';

const MAX_OUTPUT = 20 * 1024 * 1024;

export class LocalHost implements Host {
	constructor(
		readonly machine: Machine,
		private data: string,
		private isolation: Isolation | null = null
	) {}

	async dataDir(): Promise<string> {
		return this.data;
	}

	exec(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
		return new Promise((resolve) => {
			const child = execFile(
				argv[0],
				argv.slice(1),
				{
					cwd: options.cwd,
					env: cleanEnv(options.env),
					timeout: options.timeoutMs ?? 60_000,
					maxBuffer: MAX_OUTPUT,
					encoding: 'utf8'
				},
				(error, stdout, stderr) => {
					const code = error ? (typeof error.code === 'number' ? error.code : 127) : 0;
					resolve({ code, stdout, stderr: stderr || (error && code === 127 ? error.message : '') });
				}
			);
			child.stdin?.on('error', () => {});
			const until = options.holdInputUntil;
			if (!until) return void child.stdin?.end(options.input ?? '');
			child.stdin?.write(options.input ?? '');
			let seen = '';
			child.stdout?.on('data', (d) => {
				seen += d;
				if (seen.includes(until)) child.stdin?.end();
			});
		});
	}

	async home(): Promise<string> {
		return homedir();
	}

	realpath(path: string): Promise<string> {
		return realpath(path);
	}

	async stat(path: string): Promise<FileStat | null> {
		try {
			const s = await stat(path);
			return {
				type: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other',
				size: s.size,
				mtime: s.mtimeMs
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT' || code === 'ENOTDIR') return null;
			throw error;
		}
	}

	async list(dir: string): Promise<FileEntry[]> {
		const entries = await readdir(dir, { withFileTypes: true });
		return Promise.all(
			entries.map(async (entry) => {
				const path = join(dir, entry.name);
				const info = await lstat(path).catch(() => null);
				let type: FileEntry['type'] = entry.isDirectory() ? 'dir' : 'file';
				if (entry.isSymbolicLink()) type = 'link';
				return { name: entry.name, path, type, size: info?.size ?? 0, mtime: info?.mtimeMs ?? 0 };
			})
		);
	}

	async readFile(path: string, maxBytes = MAX_OUTPUT): Promise<Buffer> {
		const info = await stat(path);
		if (info.size > maxBytes) throw new Error(`File is larger than ${maxBytes} bytes`);
		return this.readFrom(path, 0, maxBytes);
	}

	async readFrom(path: string, offset: number, maxBytes = 4 * 1024 * 1024): Promise<Buffer> {
		const handle = await open(path, constants.O_RDONLY).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') return null;
			throw error;
		});
		if (!handle) return Buffer.alloc(0);
		try {
			const size = (await handle.stat()).size;
			const length = Math.max(0, Math.min(maxBytes, size - offset));
			const buffer = Buffer.alloc(length);
			if (length > 0) await handle.read(buffer, 0, length, offset);
			return buffer;
		} finally {
			await handle.close();
		}
	}

	async writeFile(path: string, data: Buffer | string, mode?: number): Promise<void> {
		await writeFile(path, data, mode === undefined ? {} : { mode });
	}

	async mkdir(path: string): Promise<void> {
		await mkdir(path, { recursive: true, mode: 0o700 });
	}

	rename(from: string, to: string): Promise<void> {
		return rename(from, to);
	}

	remove(path: string): Promise<void> {
		return rm(path, { recursive: true });
	}

	async startDetached(argv: string[]): Promise<number> {
		const child = spawn(argv[0], argv.slice(1), {
			detached: true,
			stdio: 'ignore',
			env: cleanEnv()
		});
		await new Promise<void>((resolve, reject) => {
			child.once('spawn', resolve);
			child.once('error', reject);
		});
		child.unref();
		return child.pid!;
	}

	async contain<T extends string[] | null>(argv: T, options: ContainOptions): Promise<T | string[]> {
		return this.isolation ? this.isolation.contain(argv, options) : argv;
	}

	async release(name: string): Promise<void> {
		await this.isolation?.release(name);
	}

	async isAlive(pid: number, marker: string): Promise<boolean> {
		// The marker guards against the pid having been reused by an unrelated process.
		const result = await this.exec(['ps', '-ww', '-o', 'command=', '-p', String(pid)]);
		return result.code === 0 && result.stdout.includes(marker);
	}

	async signalTree(pid: number, signal: 'INT' | 'TERM' | 'KILL'): Promise<void> {
		try {
			process.kill(-pid, `SIG${signal}`);
		} catch {
			// Already gone.
		}
	}

	async openPty(options: PtyOptions): Promise<Pty> {
		const shell = process.env.SHELL || '/bin/sh';
		const argv = options.argv ?? [shell, '-l'];
		const term = pty.spawn(argv[0], argv.slice(1), {
			name: 'xterm-256color',
			cols: options.cols,
			rows: options.rows,
			cwd: options.cwd,
			env: cleanEnv({ TERM: 'xterm-256color', LANG: process.env.LANG || 'en_US.UTF-8' })
		});
		return {
			write: (data) => term.write(data),
			resize: (cols, rows) => term.resize(cols, rows),
			onData: (listener) => void term.onData(listener),
			onExit: (listener) => void term.onExit((e) => listener(e.exitCode)),
			close: () => term.kill()
		};
	}
}
