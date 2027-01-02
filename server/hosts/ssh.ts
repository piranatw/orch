import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join, posix } from 'node:path';
import ssh2, { type Client as SshClient, type SFTPWrapper, type ConnectConfig } from 'ssh2';
import type { FileEntry, Machine } from '../../shared/types.ts';
import { shellQuote } from './env.ts';
import type { ExecOptions, ExecResult, FileStat, Host, Pty, PtyOptions } from './types.ts';

const { Client } = ssh2;
const MAX_OUTPUT = 20 * 1024 * 1024;

export class HostKeyError extends Error {
	constructor(
		message: string,
		readonly hostKey: string,
		readonly fingerprint: string,
		readonly mismatch: boolean
	) {
		super(message);
	}
}

export const fingerprintOf = (key: Buffer) =>
	`SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

function run(argv: string[]): Promise<string> {
	return new Promise((resolve) => {
		execFile(argv[0], argv.slice(1), { encoding: 'utf8' }, (_error, stdout) => resolve(stdout));
	});
}

/** Host entries in ~/.ssh/config, without wildcard patterns. */
export async function discoverAliases(file = join(homedir(), '.ssh', 'config')): Promise<string[]> {
	const text = await readFile(file, 'utf8').catch(() => '');
	const aliases = new Set<string>();
	for (const line of text.split('\n')) {
		const match = line.match(/^\s*Host\s+(.+)$/i);
		if (!match) continue;
		for (const alias of match[1].trim().split(/\s+/)) {
			if (!/[*?!]/.test(alias) && !alias.startsWith('-')) aliases.add(alias);
		}
	}
	return [...aliases];
}

/** Asks OpenSSH itself how an alias resolves, so Include and Match rules are honoured. */
export async function resolveAlias(alias: string) {
	if (alias.startsWith('-')) throw new Error('Invalid SSH alias');
	const output = await run(['ssh', '-G', '--', alias]);
	const get = (key: string) => output.match(new RegExp(`^${key} (.+)$`, 'm'))?.[1];
	return {
		host: get('hostname') ?? alias,
		port: Number(get('port') ?? 22),
		username: get('user') ?? userInfo().username,
		identityFiles: [...output.matchAll(/^identityfile (.+)$/gm)].map((m) =>
			m[1].replace(/^~/, homedir())
		)
	};
}

/** Keys already verified by the user's OpenSSH known_hosts file. */
async function knownHostKeys(host: string, port: number): Promise<string[]> {
	const name = port === 22 ? host : `[${host}]:${port}`;
	const output = await run(['ssh-keygen', '-F', name]);
	return output
		.split('\n')
		.filter((l) => l && !l.startsWith('#') && !l.startsWith('@'))
		.map((l) => l.split(/\s+/)[2])
		.filter(Boolean);
}

export class SshHost implements Host {
	private client: Promise<SshClient> | null = null;
	private sftpChannel: Promise<SFTPWrapper> | null = null;
	private homeDir: string | null = null;

	constructor(
		readonly machine: Machine,
		private onState: (connected: boolean, detail: string | null) => void = () => {}
	) {}

	private async connectConfig(): Promise<{ config: ConnectConfig; rejected: () => HostKeyError | null }> {
		const m = this.machine;
		const resolved = m.sshAlias ? await resolveAlias(m.sshAlias) : null;
		const host = m.host || resolved?.host;
		if (!host) throw new Error('No host name configured');
		const port = m.port || resolved?.port || 22;
		const username = m.username || resolved?.username || userInfo().username;
		const known = m.hostKey ? [m.hostKey] : await knownHostKeys(host, port);
		let rejected: HostKeyError | null = null;

		let privateKey: Buffer | undefined;
		const candidates = m.identityFile ? [m.identityFile] : (resolved?.identityFiles ?? []);
		for (const file of candidates) {
			const data = await readFile(file.replace(/^~/, homedir())).catch(() => null);
			// Encrypted keys are left to the SSH agent; passphrases are never stored.
			if (data && !(ssh2.utils.parseKey(data) instanceof Error)) {
				privateKey = data;
				break;
			}
		}
		const config: ConnectConfig = {
			host,
			port,
			username,
			privateKey,
			agent: process.env.SSH_AUTH_SOCK,
			readyTimeout: 15_000,
			keepaliveInterval: 10_000,
			keepaliveCountMax: 3,
			hostVerifier: (key: Buffer) => {
				const encoded = key.toString('base64');
				if (known.includes(encoded)) return true;
				const fingerprint = fingerprintOf(key);
				rejected = new HostKeyError(
					known.length
						? `HOST KEY MISMATCH for ${host}: offered ${fingerprint}. Connection refused.`
						: `Unknown host key for ${host}: ${fingerprint}. Verify it, then trust it.`,
					encoded,
					fingerprint,
					known.length > 0
				);
				return false;
			}
		};
		return { config, rejected: () => rejected };
	}

	private connection(): Promise<SshClient> {
		this.client ??= (async () => {
			const { config, rejected } = await this.connectConfig();
			return new Promise<SshClient>((resolve, reject) => {
				const client = new Client();
				const drop = (detail: string | null) => {
					this.client = null;
					this.sftpChannel = null;
					this.onState(false, detail);
				};
				client
					.once('ready', () => {
						this.onState(true, null);
						resolve(client);
					})
					.on('error', (error) => {
						drop(error.message);
						reject(rejected() ?? error);
					})
					.on('close', () => drop('Connection closed'))
					.connect(config);
			});
		})();
		return this.client.catch((error) => {
			this.client = null;
			throw error;
		});
	}

	disconnect(): void {
		// A deliberate disconnect is not a status change, and may happen during shutdown.
		this.onState = () => {};
		void this.client?.then((c) => c.end()).catch(() => {});
		this.client = null;
		this.sftpChannel = null;
	}

	private async sftp(): Promise<SFTPWrapper> {
		this.sftpChannel ??= this.connection().then(
			(client) =>
				new Promise<SFTPWrapper>((resolve, reject) =>
					client.sftp((error, sftp) => (error ? reject(error) : resolve(sftp)))
				)
		);
		return this.sftpChannel.catch((error) => {
			this.sftpChannel = null;
			throw error;
		});
	}

	async exec(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
		const env = Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${shellQuote(v)}`);
		const command = [
			options.cwd ? `cd ${shellQuote(options.cwd)} &&` : '',
			env.length ? `env ${env.join(' ')}` : '',
			argv.map(shellQuote).join(' ')
		]
			.filter(Boolean)
			.join(' ');
		return this.command(command, options);
	}

	private async command(command: string, options: ExecOptions = {}): Promise<ExecResult> {
		const client = await this.connection();
		return new Promise((resolve, reject) => {
			client.exec(command, (error, channel) => {
				if (error) return reject(error);
				const out: Buffer[] = [];
				const err: Buffer[] = [];
				let size = 0;
				let code = 0;
				const until = options.holdInputUntil;
				const timer = setTimeout(() => {
					channel.close();
					reject(new Error('Remote command timed out'));
				}, options.timeoutMs ?? 60_000);
				channel.on('data', (d: Buffer) => {
					size += d.length;
					if (size <= MAX_OUTPUT) out.push(d);
					if (until && !channel.writableEnded && Buffer.concat(out).includes(until)) channel.end();
				});
				channel.stderr.on('data', (d: Buffer) => err.push(d));
				channel.on('exit', (status: number | null) => (code = status ?? 128));
				channel.on('close', () => {
					clearTimeout(timer);
					resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
				});
				if (until) channel.write(options.input ?? '');
				else channel.end(options.input ?? '');
			});
		});
	}

	async home(): Promise<string> {
		this.homeDir ??= await this.realpath('.');
		return this.homeDir;
	}

	async dataDir(): Promise<string> {
		return process.env.AW_REMOTE_DIR || posix.join(await this.home(), '.agent-workspace');
	}

	async realpath(path: string): Promise<string> {
		const sftp = await this.sftp();
		// Some SFTP servers resolve missing paths, so existence is checked first.
		if (!(await this.stat(path))) {
			throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
		}
		return new Promise((resolve, reject) =>
			sftp.realpath(path, (error, resolved) => (error ? reject(error) : resolve(resolved)))
		);
	}

	async stat(path: string): Promise<FileStat | null> {
		const sftp = await this.sftp();
		return new Promise((resolve, reject) => {
			sftp.stat(path, (error, s) => {
				if (error) {
					return (error as Error & { code?: number }).code === 2 ? resolve(null) : reject(error);
				}
				resolve({
					type: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other',
					size: s.size,
					mtime: s.mtime * 1000
				});
			});
		});
	}

	async list(dir: string): Promise<FileEntry[]> {
		const sftp = await this.sftp();
		return new Promise((resolve, reject) => {
			sftp.readdir(dir, (error, entries) => {
				if (error) return reject(error);
				resolve(
					entries
						.filter((e) => e.filename !== '.' && e.filename !== '..')
						.map((e) => ({
							name: e.filename,
							path: posix.join(dir, e.filename),
							type: e.longname.startsWith('d') ? 'dir' : e.longname.startsWith('l') ? 'link' : 'file',
							size: e.attrs.size,
							mtime: e.attrs.mtime * 1000
						}))
				);
			});
		});
	}

	async readFile(path: string, maxBytes = MAX_OUTPUT): Promise<Buffer> {
		const info = await this.stat(path);
		if (!info) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
		if (info.size > maxBytes) throw new Error(`File is larger than ${maxBytes} bytes`);
		return this.readFrom(path, 0, maxBytes);
	}

	async readFrom(path: string, offset: number, maxBytes = 4 * 1024 * 1024): Promise<Buffer> {
		const sftp = await this.sftp();
		const info = await this.stat(path);
		const length = info ? Math.max(0, Math.min(maxBytes, info.size - offset)) : 0;
		if (length === 0) return Buffer.alloc(0);
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			sftp
				.createReadStream(path, { start: offset, end: offset + length - 1 })
				.on('data', (d: Buffer) => chunks.push(d))
				.on('error', reject)
				.on('end', () => resolve(Buffer.concat(chunks)));
		});
	}

	async writeFile(path: string, data: Buffer | string, mode?: number): Promise<void> {
		const sftp = await this.sftp();
		await new Promise<void>((resolve, reject) =>
			sftp.writeFile(path, data, mode === undefined ? {} : { mode }, (error) =>
				error ? reject(error) : resolve()
			)
		);
	}

	async mkdir(path: string): Promise<void> {
		const result = await this.exec(['mkdir', '-p', '--', path]);
		if (result.code !== 0) throw new Error(result.stderr || 'mkdir failed');
	}

	async rename(from: string, to: string): Promise<void> {
		const sftp = await this.sftp();
		await new Promise<void>((resolve, reject) =>
			sftp.rename(from, to, (error) => (error ? reject(error) : resolve()))
		);
	}

	async remove(path: string): Promise<void> {
		const result = await this.exec(['rm', '-r', '--', path]);
		if (result.code !== 0) throw new Error(result.stderr || 'remove failed');
	}

	async startDetached(argv: string[]): Promise<number> {
		// Only application-generated paths reach this command; agent input stays in job files.
		const command = `nohup ${argv.map(shellQuote).join(' ')} >/dev/null 2>&1 </dev/null & echo $!`;
		const result = await this.command(command);
		const pid = Number(result.stdout.trim());
		if (!pid) throw new Error(result.stderr || 'Could not start the remote process');
		return pid;
	}

	/** Limits on another computer are set up there, by its owner. */
	async contain<T extends string[] | null>(argv: T): Promise<T> {
		return argv;
	}

	async release(): Promise<void> {}

	async isAlive(pid: number, marker: string): Promise<boolean> {
		const result = await this.exec(['ps', '-ww', '-o', 'command=', '-p', String(pid)]);
		return result.code === 0 && result.stdout.includes(marker);
	}

	async signalTree(pid: number, signal: 'INT' | 'TERM' | 'KILL'): Promise<void> {
		const script =
			'walk() { for c in $(ps -ax -o pid= -o ppid= | awk -v p="$1" \'$2==p{print $1}\'); do walk "$c"; done; ' +
			'kill -s "$2" "$1" 2>/dev/null; }; walk "$1" "$2"';
		await this.exec(['sh', '-c', script, 'sh', String(pid), signal]);
	}

	async openPty(options: PtyOptions): Promise<Pty> {
		const client = await this.connection();
		const command = options.argv
			? options.argv.map(shellQuote).join(' ')
			: 'exec "${SHELL:-/bin/sh}" -l';
		const full = `cd ${shellQuote(options.cwd)} && ${command}`;
		return new Promise((resolve, reject) => {
			client.exec(
				full,
				{ pty: { cols: options.cols, rows: options.rows, term: 'xterm-256color' } },
				(error, channel) => {
					if (error) return reject(error);
					let code = 0;
					channel.on('exit', (status: number | null) => (code = status ?? 128));
					resolve({
						write: (data) => channel.write(data),
						resize: (cols, rows) => channel.setWindow(rows, cols, 0, 0),
						onData: (listener) => {
							channel.on('data', (d: Buffer) => listener(d.toString()));
							channel.stderr.on('data', (d: Buffer) => listener(d.toString()));
						},
						onExit: (listener) => void channel.on('close', () => listener(code)),
						close: () => channel.close()
					});
				}
			);
		});
	}
}
