import { eq } from 'drizzle-orm';
import { posix } from 'node:path';
import { PROVIDERS, type CliInfo, type Machine, type Provider, type QuotaWindow } from '../../shared/types.ts';
import type { Config } from '../config.ts';
import * as t from '../db/schema.ts';
import { ADAPTERS } from '../providers/index.ts';
import { detectCli, type QuotaReading } from '../providers/types.ts';
import type { Isolation } from '../resources/isolation.ts';
import { newId, type Store } from '../store.ts';
import { LocalHost } from './local.ts';
import { discoverAliases, HostKeyError, resolveAlias, SshHost } from './ssh.ts';
import type { Host } from './types.ts';

export interface MachineInput {
	name: string;
	kind: 'local' | 'ssh';
	role: Machine['role'];
	sshAlias?: string | null;
	host?: string | null;
	port?: number | null;
	username?: string | null;
	identityFile?: string | null;
	defaultCwd: string;
	roots: string[];
	cliPaths?: Partial<Record<Provider, string>>;
}

const REFRESH_AFTER = 30 * 60_000;

export class Machines {
	/** When the CLIs of a machine were last looked up by this process. */
	private checkedAt = new Map<string, number>();
	private hosts = new Map<string, Host>();
	private closed = false;

	constructor(
		private store: Store,
		private config: Config,
		private isolation: Isolation | null = null
	) {}

	/** The server itself is always available as a machine. */
	ensureLocal(): void {
		const existing = this.list().find((m) => m.kind === 'local');
		if (existing) return;
		this.store.db
			.insert(t.machines)
			.values({
				id: 'local',
				name: 'This server',
				kind: 'local',
				role: 'server',
				defaultCwd: this.config.roots[0],
				roots: this.config.roots,
				cliPaths: {},
				status: 'connected',
				lastSeenAt: Date.now()
			})
			.run();
	}

	list(): Machine[] {
		return this.store.db.select().from(t.machines).all() as Machine[];
	}

	get(id: string): Machine {
		const row = this.store.db.select().from(t.machines).where(eq(t.machines.id, id)).get();
		if (!row) throw Object.assign(new Error('Unknown machine'), { status: 404 });
		return row as Machine;
	}

	host(id: string): Host {
		const machine = this.get(id);
		let host = this.hosts.get(id);
		if (!host) {
			host =
				machine.kind === 'local'
					? new LocalHost(machine, this.config.home, this.isolation)
					: new SshHost(machine, (connected, detail) => this.setStatus(id, connected, detail));
			this.hosts.set(id, host);
		}
		// Settings such as roots may have changed since the connection was opened.
		Object.assign(host.machine, machine);
		return host;
	}

	private setStatus(id: string, connected: boolean, detail: string | null): void {
		// Sockets can report their closing after the database has been closed.
		if (this.closed) return;
		this.store.db
			.update(t.machines)
			.set({
				status: connected ? 'connected' : 'disconnected',
				statusDetail: detail,
				...(connected ? { lastSeenAt: Date.now() } : {})
			})
			.where(eq(t.machines.id, id))
			.run();
		this.store.bus.publish({ topic: 'machine', id });
	}

	private drop(id: string): void {
		const host = this.hosts.get(id);
		if (host instanceof SshHost) host.disconnect();
		this.hosts.delete(id);
	}

	private values(input: MachineInput) {
		if (!input.name?.trim()) throw Object.assign(new Error('A name is required'), { status: 400 });
		if (!posix.isAbsolute(input.defaultCwd)) {
			throw Object.assign(new Error('The default folder must be an absolute path'), { status: 400 });
		}
		if (input.kind === 'ssh' && !input.host && !input.sshAlias) {
			throw Object.assign(new Error('Give a host name or an SSH alias'), { status: 400 });
		}
		if (input.roots.some((r) => !posix.isAbsolute(r))) {
			throw Object.assign(new Error('Roots must be absolute paths'), { status: 400 });
		}
		return {
			name: input.name.trim(),
			kind: input.kind,
			role: input.role,
			sshAlias: input.sshAlias || null,
			host: input.host || null,
			port: input.port || null,
			username: input.username || null,
			identityFile: input.identityFile || null,
			defaultCwd: input.defaultCwd,
			roots: input.roots,
			cliPaths: input.cliPaths ?? {}
		};
	}

	create(input: MachineInput): Machine {
		const id = newId('m');
		this.store.db.insert(t.machines).values({ id, ...this.values(input) }).run();
		this.store.bus.publish({ topic: 'machine', id });
		return this.get(id);
	}

	update(id: string, input: MachineInput): Machine {
		const current = this.get(id);
		const values = this.values(input);
		if (current.kind === 'local' && values.kind !== 'local') {
			throw Object.assign(new Error('The server machine cannot become an SSH machine'), { status: 400 });
		}
		// A different address is a different server: the trusted key no longer applies.
		const moved = values.host !== current.host || values.port !== current.port || values.sshAlias !== current.sshAlias;
		this.store.db
			.update(t.machines)
			.set({
				...values,
				...(moved ? { hostKey: null } : {}),
				// Detection results belong to the address and executables they came from.
				...(moved || JSON.stringify(values.cliPaths) !== JSON.stringify(current.cliPaths) ? { clis: null } : {})
			})
			.where(eq(t.machines.id, id))
			.run();
		this.drop(id);
		this.store.bus.publish({ topic: 'machine', id });
		return this.get(id);
	}

	delete(id: string): void {
		if (this.get(id).kind === 'local') {
			throw Object.assign(new Error('The server machine cannot be removed'), { status: 400 });
		}
		const used =
			this.store.db.select().from(t.projects).where(eq(t.projects.machineId, id)).get() ??
			this.store.db.select().from(t.sessions).where(eq(t.sessions.machineId, id)).get();
		if (used) {
			throw Object.assign(new Error('Projects or session history still use this machine'), { status: 409 });
		}
		this.drop(id);
		this.store.db.delete(t.workspaces).where(eq(t.workspaces.machineId, id)).run();
		this.store.db.delete(t.machines).where(eq(t.machines.id, id)).run();
		this.store.bus.publish({ topic: 'machine', id });
	}

	trustHostKey(id: string, hostKey: string): void {
		this.store.db.update(t.machines).set({ hostKey }).where(eq(t.machines.id, id)).run();
		this.drop(id);
	}

	async test(id: string) {
		try {
			const host = this.host(id);
			const result = await host.exec(['uname', '-srm'], { timeoutMs: 20_000 });
			if (result.code !== 0) throw new Error(result.stderr || 'Test command failed');
			this.setStatus(id, true, null);
			return { ok: true as const, system: result.stdout.trim() };
		} catch (error) {
			this.setStatus(id, false, (error as Error).message);
			return {
				ok: false as const,
				error: (error as Error).message,
				...(error instanceof HostKeyError
					? { hostKey: error.hostKey, fingerprint: error.fingerprint, mismatch: error.mismatch }
					: {})
			};
		}
	}

	/**
	 * CLIs are updated outside this application, so what was found on this computer is
	 * looked up again in the background. A failed look-up never hides a working CLI.
	 */
	refresh(): void {
		const machine = this.list().find((m) => m.kind === 'local');
		if (this.closed || !machine?.clis || Date.now() - (this.checkedAt.get(machine.id) ?? 0) < REFRESH_AFTER) return;
		this.checkedAt.set(machine.id, Date.now());
		const before = JSON.stringify(machine.clis);
		void this.inspect(machine.id)
			.then((found) => {
				if (this.closed || !this.store.open) return;
				const now = this.get(machine.id);
				// Something else changed it meanwhile, which is newer than this.
				if (JSON.stringify(now.clis) !== before || JSON.stringify(now.cliPaths) !== JSON.stringify(machine.cliPaths)) return;
				const clis = found.map((c) => (c.available ? c : (machine.clis!.find((k) => k.provider === c.provider && k.available) ?? c)));
				if (JSON.stringify(clis) === before) return;
				this.store.db.update(t.machines).set({ clis }).where(eq(t.machines.id, machine.id)).run();
				this.store.bus.publish({ topic: 'machine', id: machine.id });
			})
			.catch(() => {});
	}

	private inspect(id: string): Promise<CliInfo[]> {
		const host = this.host(id);
		return Promise.all(PROVIDERS.map((p) => detectCli(ADAPTERS[p], host)));
	}

	/** Each machine is inspected on its own; nothing is assumed to match another. */
	async detect(id: string): Promise<CliInfo[]> {
		const clis = await this.inspect(id);
		this.checkedAt.set(id, Date.now());
		this.store.db.update(t.machines).set({ clis }).where(eq(t.machines.id, id)).run();
		this.store.bus.publish({ topic: 'machine', id });
		return clis;
	}

	async cli(machineId: string, provider: Provider): Promise<CliInfo> {
		const known = this.get(machineId).clis?.find((c) => c.provider === provider);
		// Detected again when missing, unavailable, or saved before permission modes were recorded.
		if (known?.available && known.capabilities.permissionModes) return known;
		return (await this.detect(machineId)).find((c) => c.provider === provider)!;
	}

	recordQuota(provider: Provider, machineId: string, windows: QuotaReading[]): void {
		for (const window of windows) {
			const values = { ...window, provider, machineId, observedAt: Date.now() };
			this.store.db
				.insert(t.quotas)
				.values(values)
				.onConflictDoUpdate({ target: [t.quotas.provider, t.quotas.machineId, t.quotas.name], set: values })
				.run();
		}
		if (windows.length) this.store.bus.publish({ topic: 'usage', id: provider });
	}

	/** Codex and Antigravity are asked; Claude reports its quota during turns. */
	async refreshQuota(machineId: string): Promise<QuotaWindow[]> {
		const readings = [];
		for (const provider of PROVIDERS) {
			const readQuota = ADAPTERS[provider].readQuota;
			if (!readQuota) continue;
			const cli = await this.cli(machineId, provider);
			if (!cli.available || !cli.path) continue;
			// One CLI failing must not hide the other's quota. Earlier readings keep their time.
			readings.push(
				readQuota(this.host(machineId), cli.path)
					.catch(() => [])
					.then((windows) => this.recordQuota(provider, machineId, windows))
			);
		}
		await Promise.all(readings);
		return this.quotas();
	}

	quotas(): QuotaWindow[] {
		return this.store.db.select().from(t.quotas).all();
	}

	async aliases() {
		const aliases = await discoverAliases();
		return Promise.all(
			aliases.map(async (alias) => {
				const { host, port, username } = await resolveAlias(alias);
				return { alias, host, port, username };
			})
		);
	}

	/** Closes connections; they reopen on demand. */
	disconnectAll(): void {
		for (const id of [...this.hosts.keys()]) this.drop(id);
	}

	shutdown(): void {
		this.closed = true;
		this.disconnectAll();
	}
}
