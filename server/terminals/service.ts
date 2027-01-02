import { loginArgs } from '../../shared/login.ts';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { posix } from 'node:path';
import type { Provider } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import { shellQuote } from '../hosts/env.ts';
import type { Machines } from '../hosts/registry.ts';
import type { Host, Pty } from '../hosts/types.ts';
import { ADAPTERS } from '../providers/index.ts';
import { confine } from '../security/paths.ts';
import type { SessionRow, Store } from '../store.ts';

const SCROLLBACK = 200_000;

const TMUX_CONF = [
	'set -g status off',
	'set -g mouse on',
	'set -g history-limit 20000',
	'set -g default-terminal "xterm-256color"',
	''
].join('\n');

interface Held {
	pty: Pty;
	buffer: string;
	listeners: Set<(data: string) => void>;
	exits: Set<(code: number) => void>;
}

export interface Attachment {
	write(data: string): void;
	resize(cols: number, rows: number): void;
	onData(listener: (data: string) => void): void;
	onExit(listener: () => void): void;
	/** Leaves the worker running. */
	detach(): void;
}

export class Terminals {
	/** Terminals without tmux live in this process and end if it stops. */
	private held = new Map<string, Held>();

	constructor(
		private store: Store,
		private machines: Machines,
		/** Separates this installation's tmux server from the user's own. */
		private socket = 'agent-workspace'
	) {}

	private async tmux(host: Host): Promise<{ argv: string[] } | null> {
		const found = await host.exec(['/bin/sh', '-c', 'command -v tmux || exec "${SHELL:-/bin/sh}" -lc "command -v tmux"']);
		const path = found.stdout.trim().split('\n').pop() ?? '';
		if (!path.startsWith('/')) return null;
		const dir = await host.dataDir();
		await host.mkdir(dir);
		const conf = posix.join(dir, 'tmux.conf');
		await host.writeFile(conf, TMUX_CONF, 0o600);
		return { argv: [path, '-L', this.socket, '-f', conf] };
	}

	async create(input: {
		machineId: string;
		cwd: string;
		name?: string;
		provider: Provider | 'shell';
		login?: boolean;
		model?: string;
		reasoning?: string;
		projectId?: string | null;
		runId?: string | null;
		resumeSessionId?: string | null;
		cols?: number;
		rows?: number;
	}): Promise<SessionRow> {
		const host = this.machines.host(input.machineId);
		const cwd = await confine(host, input.cwd);
		const previous = input.resumeSessionId ? this.store.session(input.resumeSessionId) : undefined;
		if (previous && (previous.machineId !== input.machineId || previous.provider !== input.provider)) {
			throw Object.assign(new Error('A conversation can only be resumed on its own machine and provider'), { status: 400 });
		}

		let argv: string[] | null = null;
		let nativeSessionId: string | null = null;
		if (input.provider !== 'shell') {
			const cli = await this.machines.cli(input.machineId, input.provider);
			if (!cli.available || !cli.path) {
				throw Object.assign(new Error(cli.error ?? `${input.provider} is unavailable`), { status: 409 });
			}
			if (input.login) {
				argv = [cli.path, ...loginArgs[input.provider]];
			} else {
				const built = ADAPTERS[input.provider].buildInteractive({
					binary: cli.path,
					model: input.model ?? '',
					reasoning: input.reasoning ?? '',
					resume: previous?.nativeSessionId ?? null,
					newSessionId: randomUUID()
				});
				argv = built.argv;
				nativeSessionId = built.nativeSessionId;
			}
		}

		const name = input.name?.trim() || `${input.provider} · ${posix.basename(cwd)}`;
		const session = this.store.createSession({
			name,
			provider: input.provider,
			model: input.model ?? '',
			reasoning: input.reasoning ?? '',
			machineId: input.machineId,
			cwd,
			mode: 'interactive',
			roleId: 'manual',
			roleKind: 'manual',
			projectId: input.projectId ?? previous?.projectId ?? null,
			runId: input.runId ?? null,
			parentId: previous?.id ?? null,
			nativeSessionId,
			status: 'starting',
			note: input.provider === 'shell' ? '' : 'Token usage is not reported for interactive sessions.',
			startedAt: Date.now()
		});

		try {
			// Signing in may need the desktop's key store; a shell is yours and not an agent's.
			const limits = { name: `orch-term-${session.id}`, own: input.provider === 'shell' || Boolean(input.login) };
			const size = { cols: input.cols ?? 100, rows: input.rows ?? 30 };
			const tmux = await this.tmux(host);
			if (tmux) {
				const tmuxName = session.id.replace(/[^\w-]/g, '');
				// Passing several words makes tmux execute them directly, without a shell.
				const command = (await host.contain(argv ? ['env', ...argv] : null, limits)) ?? [];
				const result = await host.exec([
					...tmux.argv, 'new-session', '-d', '-s', tmuxName, '-c', cwd,
					'-x', String(size.cols), '-y', String(size.rows), ...command
				]);
				if (result.code !== 0) throw new Error(result.stderr || 'tmux could not start the session');
				this.store.updateSession(session.id, { tmuxName, status: 'running' });
			} else {
				this.hold(session.id, await host.openPty({ argv: await host.contain(argv, limits), cwd, ...size }));
				this.store.updateSession(session.id, {
					status: 'running',
					note: `${session.note} tmux is not installed: this terminal ends if the server stops.`.trim()
				});
			}
		} catch (error) {
			this.store.updateSession(session.id, { status: 'failed', activity: (error as Error).message });
			throw error;
		}
		return this.store.session(session.id)!;
	}

	private hold(id: string, pty: Pty): void {
		const held: Held = { pty, buffer: '', listeners: new Set(), exits: new Set() };
		pty.onData((data) => {
			held.buffer = (held.buffer + data).slice(-SCROLLBACK);
			for (const listener of held.listeners) listener(data);
		});
		pty.onExit((code) => {
			this.held.delete(id);
			this.store.updateSession(id, { status: code === 0 ? 'completed' : 'failed', activity: `Exited with code ${code}` });
			for (const listener of held.exits) listener(code);
		});
		this.held.set(id, held);
	}

	private interactive(id: string): SessionRow {
		const session = this.store.session(id);
		if (!session || session.mode !== 'interactive') {
			throw Object.assign(new Error('Unknown terminal session'), { status: 404 });
		}
		return session;
	}

	async attach(id: string, cols: number, rows: number): Promise<Attachment> {
		const session = this.interactive(id);
		if (session.tmuxName) {
			const host = this.machines.host(session.machineId);
			const tmux = await this.tmux(host);
			if (!tmux) throw new Error('tmux is no longer available on that machine');
			const pty = await host.openPty({
				argv: [...tmux.argv, 'attach-session', '-t', `=${session.tmuxName}`],
				cwd: await host.home(),
				cols,
				rows
			});
			let detached = false;
			return {
				write: (d) => pty.write(d),
				resize: (c, r) => pty.resize(c, r),
				onData: (l) => pty.onData(l),
				onExit: (l) =>
					pty.onExit(() => {
						// Our own detach says nothing about the worker.
						if (!detached) void this.refresh(id).then(l);
					}),
				detach: () => {
					detached = true;
					pty.close();
				}
			};
		}
		const held = this.held.get(id);
		if (!held) throw Object.assign(new Error('This terminal has ended'), { status: 410 });
		const listeners: ((data: string) => void)[] = [];
		const exits: ((code: number) => void)[] = [];
		held.pty.resize(cols, rows);
		return {
			write: (d) => held.pty.write(d),
			resize: (c, r) => held.pty.resize(c, r),
			onData: (listener) => {
				listener(held.buffer);
				listeners.push(listener);
				held.listeners.add(listener);
			},
			onExit: (listener) => {
				exits.push(listener);
				held.exits.add(listener);
			},
			detach: () => {
				listeners.forEach((l) => held.listeners.delete(l));
				exits.forEach((l) => held.exits.delete(l));
			}
		};
	}

	/** Compares what the database says with what is really running. */
	async refresh(id: string): Promise<void> {
		if (!this.store.open) return;
		const session = this.interactive(id);
		if (!['running', 'starting', 'disconnected'].includes(session.status)) return;
		if (!session.tmuxName) {
			if (!this.held.has(id)) {
				this.store.updateSession(id, { status: 'interrupted', activity: 'The process ended when the server stopped' });
			}
			return;
		}
		try {
			const host = this.machines.host(session.machineId);
			const tmux = await this.tmux(host);
			const alive = tmux && (await host.exec([...tmux.argv, 'has-session', '-t', `=${session.tmuxName}`])).code === 0;
			// Terminating or shutting down may have happened while we were looking.
			if (!this.store.open || this.store.session(id)?.status !== session.status) return;
			if (!alive) this.store.updateSession(id, { status: 'completed', activity: 'Session ended' });
			else if (session.status !== 'running') this.store.updateSession(id, { status: 'running', activity: '' });
		} catch (error) {
			// An unreachable machine says nothing about whether the work failed.
			this.store.updateSession(id, {
				status: 'disconnected',
				activity: `Machine unreachable: ${(error as Error).message}`
			});
		}
	}

	async refreshAll(): Promise<void> {
		const rows = this.store.db
			.select()
			.from(t.sessions)
			.where(and(eq(t.sessions.mode, 'interactive'), inArray(t.sessions.status, ['running', 'starting', 'disconnected'])))
			.all();
		for (const row of rows) await this.refresh(row.id);
	}

	/** Sends Ctrl-C to the program; the session stays. */
	async interrupt(id: string): Promise<void> {
		const session = this.interactive(id);
		if (session.tmuxName) {
			const host = this.machines.host(session.machineId);
			const tmux = await this.tmux(host);
			if (tmux) await host.exec([...tmux.argv, 'send-keys', '-t', `=${session.tmuxName}:`, 'C-c']);
		} else this.held.get(id)?.pty.write('\x03');
	}

	async terminate(id: string): Promise<void> {
		const session = this.interactive(id);
		if (session.tmuxName) {
			this.store.updateSession(id, { status: 'interrupted', activity: 'Terminated by you' });
			const host = this.machines.host(session.machineId);
			const tmux = await this.tmux(host);
			if (tmux) await host.exec([...tmux.argv, 'kill-session', '-t', `=${session.tmuxName}`]);
		} else {
			const held = this.held.get(id);
			this.held.delete(id);
			held?.pty.close();
		}
		this.store.updateSession(id, { status: 'interrupted', activity: 'Terminated by you' });
	}

	/** Shell command a person can run to attach from their own terminal. */
	attachHint(id: string): string | null {
		const session = this.interactive(id);
		return session.tmuxName ? `tmux -L ${this.socket} attach -t ${shellQuote(session.tmuxName)}` : null;
	}
}
