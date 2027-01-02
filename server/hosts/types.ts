import type { FileEntry, Machine } from '../../shared/types.ts';
import type { ContainOptions } from '../resources/isolation.ts';

export interface ExecOptions {
	cwd?: string;
	input?: string | Buffer;
	/** Keeps stdin open until stdout contains this text, for programs that quit at end of input. */
	holdInputUntil?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface PtyOptions {
	/** null starts the user's login shell. */
	argv: string[] | null;
	cwd: string;
	cols: number;
	rows: number;
}

export interface Pty {
	write(data: string): void;
	resize(cols: number, rows: number): void;
	onData(listener: (data: string) => void): void;
	onExit(listener: (code: number) => void): void;
	close(): void;
}

export interface FileStat {
	type: 'file' | 'dir' | 'link' | 'other';
	size: number;
	mtime: number;
}

/** Everything the application does on a machine. Local and SSH hosts behave the same. */
export interface Host {
	readonly machine: Machine;
	exec(argv: string[], options?: ExecOptions): Promise<ExecResult>;
	home(): Promise<string>;
	/** Where this application keeps job files on that machine. */
	dataDir(): Promise<string>;
	realpath(path: string): Promise<string>;
	/** Follows symlinks; null when the path does not exist. */
	stat(path: string): Promise<FileStat | null>;
	list(dir: string): Promise<FileEntry[]>;
	readFile(path: string, maxBytes?: number): Promise<Buffer>;
	readFrom(path: string, offset: number, maxBytes?: number): Promise<Buffer>;
	writeFile(path: string, data: Buffer | string, mode?: number): Promise<void>;
	mkdir(path: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	/** Starts a process that keeps running if this server or the connection stops. */
	startDetached(argv: string[]): Promise<number>;
	/** The same command, kept within the resource limits for agents where this machine has them. */
	contain<T extends string[] | null>(argv: T, options: ContainOptions): Promise<T | string[]>;
	/** Ends what a finished contained command left running. */
	release(name: string): Promise<void>;
	isAlive(pid: number, marker: string): Promise<boolean>;
	signalTree(pid: number, signal: 'INT' | 'TERM' | 'KILL'): Promise<void>;
	openPty(options: PtyOptions): Promise<Pty>;
}
