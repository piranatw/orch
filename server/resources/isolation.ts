// Puts every local agent in its own systemd scope under one slice, and hides what would let
// it leave again. Limiting the Node.js process would not do this: a program can ask Docker
// or the service manager to start something elsewhere.
//
// This is protection against runaway work, not a security boundary against a hostile user:
// agents still run under your account and can use whatever credentials you can read.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { access, constants } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { join } from 'node:path';
import type { IsolationStatus, ResourceSettings } from '../../shared/resources.ts';

const TOOLS = ['/usr/bin/systemd-run', '/usr/bin/systemctl', '/usr/bin/unshare', '/usr/bin/nice', '/usr/bin/taskset', '/usr/bin/env'];
const DOCKER = ['/run/docker.sock', '/var/run/docker.sock', '/run/podman/podman.sock', '/run/containerd/containerd.sock'];
const CGROUP = '/sys/fs/cgroup';
const RECHECK = 10 * 60_000;

// Runs as root of a new user namespace, which has no power outside it. The second unshare
// returns to the ordinary user and locks the mounts, so they cannot be undone from within.
const SANDBOX = `
u=$1 g=$2 n=$3; shift 3
echo 500 >/proc/self/oom_score_adj 2>/dev/null
while [ "$n" -gt 0 ]; do
	if [ -d "$1" ]; then mount -t tmpfs -o size=4k,mode=700 tmpfs "$1" || exit 125
	elif [ -e "$1" ]; then mount --bind /dev/null "$1" || exit 125; fi
	shift; n=$((n - 1))
done
mount --bind ${CGROUP} ${CGROUP} && mount -o remount,bind,ro,nosuid,nodev,noexec ${CGROUP} || exit 125
exec /usr/bin/unshare -U --map-user="$u" --map-group="$g" -- "$@"`;

export interface ContainOptions {
	/** Unique name of the systemd scope, without its suffix. */
	name: string;
	/** A terminal you opened yourself: limited like an agent, but nothing is hidden. */
	own?: boolean;
}

const run = (argv: string[]) =>
	new Promise<{ code: number; out: string; err: string }>((resolve) => {
		execFile(argv[0], argv.slice(1), { timeout: 10_000, encoding: 'utf8' }, (error, out, err) =>
			resolve({ code: error ? (typeof error.code === 'number' ? error.code : 127) : 0, out, err: err || (error?.message ?? '') }));
	});

const real = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
};

export class Isolation {
	status: IsolationStatus = { checkedAt: null, limits: false, cpu: false, io: false, sandbox: false, dockerReachable: false, problems: [] };
	private checking: Promise<void> | null = null;
	private group: string | null = null;
	private uid = process.getuid?.() ?? -1;
	private gid = process.getgid?.() ?? -1;
	private runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${this.uid}`;

	constructor(
		private settings: () => ResourceSettings,
		readonly enabled: boolean,
		readonly slice = 'orch-workers.slice'
	) {}

	/** Folder of the cgroup shared by all local agents, once known. */
	get groupPath(): string | null {
		return this.group;
	}

	private get wanted(): boolean {
		const s = this.settings();
		return this.enabled && s.enabled && s.isolation !== 'off';
	}

	/** Why nothing may start here, if isolation is mandatory and missing. */
	blocker(): string | null {
		if (!this.wanted || this.settings().isolation !== 'required' || !this.status.checkedAt) return null;
		return this.status.limits && this.status.sandbox ? null : `isolation is required but not working: ${this.status.problems[0] ?? 'unknown reason'}`;
	}

	/** Checks what works here. Repeated only after a failure, and not often. */
	ready(): Promise<void> {
		const { checkedAt, limits, sandbox } = this.status;
		if (!this.wanted || (checkedAt && ((limits && sandbox) || Date.now() - checkedAt < RECHECK))) return this.checking ?? Promise.resolve();
		return (this.checking ??= this.check().finally(() => (this.checking = null)));
	}

	/** Applies changed settings. Running agents keep their own limit; the shared one changes now. */
	async reload(): Promise<void> {
		await this.checking;
		this.status = { ...this.status, checkedAt: null };
		await this.ready();
	}

	private hidden(): string[] {
		const s = this.settings();
		const list = [
			...(s.allowDocker ? [] : [...DOCKER, join(this.runtime, 'docker.sock'), join(this.runtime, 'podman/podman.sock'), join(homedir(), '.docker/run/docker.sock')]),
			join(this.runtime, 'bus'),
			join(this.runtime, 'systemd/private'),
			...s.hiddenPaths
		];
		return [...new Set(list.map(real).filter((p): p is string => p !== null))];
	}

	private limits(name: string): string[] {
		const s = this.settings();
		const last = Math.max(0, Math.ceil((availableParallelism() * s.cpuPercent) / 100) - 1);
		return [
			'/usr/bin/env', `XDG_RUNTIME_DIR=${this.runtime}`,
			'/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', `--slice=${this.slice}`, `--unit=${name}`,
			'-p', `MemoryMax=${s.jobMemoryMaxMb}M`, '-p', `MemorySwapMax=${s.swapMaxMb}M`, '-p', `TasksMax=${s.jobMaxProcesses}`, '-p', 'TimeoutStopSec=10s',
			'--', '/usr/bin/nice', '-n', '10',
			// A weaker stand-in while the CPU controller is not delegated.
			...(this.status.cpu ? [] : ['/usr/bin/taskset', '-c', `0-${last}`])
		];
	}

	private sandbox(paths: string[]): string[] {
		return ['/usr/bin/unshare', '-Urm', '/bin/sh', '-c', SANDBOX, 'orch-sandbox', String(this.uid), String(this.gid), String(paths.length), ...paths];
	}

	private async check(): Promise<void> {
		const s = this.settings();
		const problems: string[] = [];
		const next: IsolationStatus = { checkedAt: null, limits: false, cpu: false, io: false, sandbox: false, dockerReachable: false, problems };
		for (const path of DOCKER) next.dockerReachable ||= await access(path, constants.W_OK).then(() => true, () => false);
		const missing = TOOLS.filter((tool) => !existsSync(tool));
		if (process.platform !== 'linux' || missing.length) {
			problems.push(process.platform === 'linux' ? `missing ${missing.join(', ')}` : 'only Linux with systemd can isolate agents');
		} else {
			const manager = join(CGROUP, 'user.slice', `user-${this.uid}.slice`, `user@${this.uid}.service`);
			let controllers: string[] = [];
			try {
				controllers = readFileSync(join(manager, 'cgroup.controllers'), 'utf8').trim().split(' ');
			} catch {
				// Reported below, when the scope cannot be started.
			}
			next.cpu = controllers.includes('cpu');
			next.io = controllers.includes('io');
			this.status = { ...this.status, cpu: next.cpu };
			const cores = Math.round(availableParallelism() * s.cpuPercent);
			const properties = [
				`MemoryHigh=${s.memoryHighMb}M`, `MemoryMax=${s.memoryMaxMb}M`, `MemorySwapMax=${s.swapMaxMb}M`, `TasksMax=${s.maxProcesses}`,
				`CPUQuota=${cores}%`, `CPUWeight=${s.cpuWeight}`, `IOWeight=${s.ioWeight}`,
				...(s.ioMaxMbps ? [`IOReadBandwidthMax=${homedir()} ${s.ioMaxMbps}M`, `IOWriteBandwidthMax=${homedir()} ${s.ioMaxMbps}M`] : ['IOReadBandwidthMax=', 'IOWriteBandwidthMax='])
			];
			const control = ['/usr/bin/env', `XDG_RUNTIME_DIR=${this.runtime}`, '/usr/bin/systemctl', '--user'];
			const applied = await run([...control, 'set-property', '--runtime', this.slice, ...properties]);
			const probe = applied.code === 0
				? await run([...this.limits(`orch-probe-${process.pid}-${Date.now()}`), '/bin/cat', '/proc/self/cgroup'])
				: applied;
			const path = probe.out.match(/^0::(\/.*)$/m)?.[1];
			next.limits = probe.code === 0 && Boolean(path?.includes(`/${this.slice}/`));
			if (next.limits) this.group = join(CGROUP, path!.slice(0, path!.indexOf(this.slice) + this.slice.length));
			else problems.push(`no cgroup limits: ${probe.err.trim().split('\n')[0] || 'the user service manager did not answer'}`);

			const hidden = this.hidden();
			// Proves that what should be hidden is no longer usable.
			const inside = await run([...this.sandbox(hidden), '/bin/sh', '-c', 'for p; do [ -S "$p" ] && { echo "$p is still reachable" >&2; exit 1; }; done; exit 0', 'sh', ...hidden]);
			next.sandbox = inside.code === 0;
			if (!next.sandbox) problems.push(`no sandbox: ${inside.err.trim().split('\n')[0] || `exit ${inside.code}`}`);
			if (!next.cpu || !next.io) problems.push('CPU and disk limits are not delegated to this account; only priority and CPU affinity apply (see docs/resources.md)');
		}
		if (next.dockerReachable && !next.sandbox && !s.allowDocker) problems.push('agents can control Docker, which equals administrator access');
		this.status = { ...next, checkedAt: Date.now() };
	}

	/** The same command, confined. Returns it unchanged where isolation is off or impossible. */
	async contain<T extends string[] | null>(argv: T, options: ContainOptions): Promise<T | string[]> {
		if (!this.wanted) return argv;
		await this.ready();
		const blocked = this.blocker();
		if (blocked) throw new Error(`Not started: ${blocked}`);
		const sandbox = this.status.sandbox && !options.own;
		if (!this.status.limits && !sandbox) return argv;
		return [
			...(this.status.limits ? this.limits(options.name) : []),
			...(sandbox ? this.sandbox(this.hidden()) : []),
			...(argv ?? [process.env.SHELL || '/bin/sh', '-l'])
		];
	}

	/** Ends whatever a finished job left running in its scope. */
	async release(name: string): Promise<void> {
		if (!this.group || !this.wanted) return;
		const path = join(this.group, `${name}.scope`);
		if (!existsSync(path)) return;
		// An agent may have restarted this very server; it must not end itself.
		if (readFileSync('/proc/self/cgroup', 'utf8').includes(`/${name}.scope`)) return;
		await run(['/usr/bin/env', `XDG_RUNTIME_DIR=${this.runtime}`, '/usr/bin/systemctl', '--user', '--no-block', 'stop', `${name}.scope`]);
	}
}
