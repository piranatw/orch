// Decides whether, and where, another agent may start. The development services on this
// computer come first: when they need room, agents wait and, if that is not enough, stop.

import { sql } from 'drizzle-orm';
import type { Decision, HostSample, PressureLevel, ResourceSettings, WorkerHost } from '../../shared/resources.ts';
import type { Machine, RoleSpec } from '../../shared/types.ts';
import type { Machines } from '../hosts/registry.ts';
import type { Store } from '../store.ts';
import type { Isolation } from './isolation.ts';
import { PressureGauge } from './pressure.ts';
import { remoteSample } from './sample.ts';
import { NO_PROJECT, readSettings } from './settings.ts';

const TICK = 10_000;
const FRESH = 5000;
const REMOTE_FRESH = 30_000;
/** A new agent's memory is not visible in the measurements yet. */
const WARMING = 60_000;
const MAX_DECISIONS = 100;

export interface JobRequest {
	runId: string;
	projectId: string;
	machineId: string;
	title: string;
}

export type Verdict = { ok: true } | { ok: false; reason: string };

interface Active {
	projectId: string;
	machineId: string;
	since: number;
	/** It only waits for agents it started, so it does not take a place from them. */
	parked: boolean;
}

export interface Sampler {
	read(groupPath: string | null): Promise<HostSample>;
}

export class Governor {
	/** Called every few seconds while agents are running or waiting. */
	onTick: () => void = () => {};
	/** Whether something waits for room. */
	isWaiting: () => boolean = () => false;
	sample: HostSample | null = null;
	readonly gauge = new PressureGauge();
	private remote = new Map<string, { at: number; sample: HostSample | null; healthy: boolean }>();
	private reading: Promise<void> | null = null;
	private log: Decision[] = [];
	private timer: NodeJS.Timeout | null = null;
	private lastShed = 0;
	private checks: Active[] = [];
	private stopped = false;

	constructor(
		private store: Store,
		private machines: Machines,
		private isolation: Isolation,
		public sampler: Sampler,
		private enabled: boolean
	) {}

	get settings(): ResourceSettings {
		return readSettings(this.store);
	}

	get active(): boolean {
		return this.enabled && this.settings.enabled;
	}

	get level(): PressureLevel {
		return this.active ? this.gauge.level : 'ok';
	}

	decisions(): Decision[] {
		return [...this.log].reverse();
	}

	note(kind: Decision['kind'], message: string, about: { runId?: string; projectId?: string } = {}): void {
		const last = this.log.at(-1);
		if (last?.message === message && last.runId === about.runId) return;
		this.log.push({ at: Date.now(), kind, message, ...about });
		if (this.log.length > MAX_DECISIONS) this.log.shift();
	}

	/** Takes a new reading unless there is a recent one. Shared by everyone who asks meanwhile. */
	refresh(maxAge = FRESH): Promise<void> {
		if (!this.active || this.stopped) return Promise.resolve();
		if (this.sample && Date.now() - this.sample.at < maxAge) return Promise.resolve();
		return (this.reading ??= this.measure().finally(() => (this.reading = null)));
	}

	private async measure(): Promise<void> {
		await this.isolation.ready();
		const sample = await this.sampler.read(this.isolation.groupPath);
		if (this.stopped || !this.store.open) return;
		this.sample = sample;
		if (this.gauge.update(sample, this.settings, Date.now())) {
			this.note('level', this.gauge.level === 'ok' ? 'The server has room again' : `Pressure is ${this.gauge.level}: ${this.gauge.reasons.join('; ')}`);
		}
	}

	// Who is running -----------------------------------------------------------

	/** Read from the saved tasks and turns, so a reservation cannot leak or be lost in a restart. */
	private running(): Active[] {
		const rows = this.store.db.all<{ projectId: string; machineId: string; since: number; parked: number }>(sql`
			select r.project_id as projectId, s.machine_id as machineId,
				coalesce((select max(k.updated_at) from tasks k where k.session_id = s.id and k.status in ('starting', 'running')), 0) as since,
				exists (select 1 from tasks p join tasks c on c.parent_task_id = p.id
					where p.session_id = s.id and p.status in ('starting', 'running') and c.status not in ('completed', 'failed', 'interrupted')) as parked
			from sessions s join runs r on r.id = s.run_id
			where s.id in (
				select session_id from tasks where status in ('starting', 'running')
				union select session_id from turns where status in ('starting', 'running'))`);
		return [...rows.map((r) => ({ ...r, parked: Boolean(r.parked) })), ...this.checks];
	}

	get runningCount(): number {
		return this.running().length;
	}

	private hostLimit(machine: Pick<Machine, 'kind'>, s: ResourceSettings): number {
		if (machine.kind !== 'local') return s.maxPerHost;
		if (this.level === 'critical') return 0;
		return this.level === 'elevated' ? Math.max(1, Math.floor(s.maxPerHost / 2)) : s.maxPerHost;
	}

	// Admission ----------------------------------------------------------------

	/**
	 * Synchronous on purpose: the caller checks and marks the task as running in one
	 * database transaction, so two starts can never count the same free place.
	 */
	admit(job: JobRequest): Verdict {
		if (!this.active) return { ok: true };
		this.watch();
		const reason = this.refusal(job);
		if (reason) {
			this.note('wait', `${job.title} waits: ${reason}`, job);
			return { ok: false, reason };
		}
		this.note('start', `${job.title} may start on ${this.machines.get(job.machineId).name}`, job);
		return { ok: true };
	}

	private refusal(job: JobRequest): string | null {
		const s = this.settings;
		const machine = this.machines.get(job.machineId);
		const all = this.running();
		const counted = all.filter((a) => !a.parked);
		const here = all.filter((a) => a.machineId === job.machineId);
		const project = s.projects[job.projectId] ?? NO_PROJECT;
		const perProject = project.maxConcurrent || s.maxPerProject;

		if (machine.kind === 'local') {
			const blocked = this.isolation.blocker();
			if (blocked) return blocked;
			if (this.level === 'critical') return this.gauge.reasons.join('; ') || 'the server is under heavy pressure';
		}
		if (counted.length >= s.maxGlobal) return `${s.maxGlobal} agents are already working`;
		if (counted.filter((a) => a.projectId === job.projectId).length >= perProject) return `this project already has ${perProject} agents working`;
		const limit = this.hostLimit(machine, s);
		if (here.filter((a) => !a.parked).length >= limit) {
			return `${machine.name} already runs ${limit} agent${limit === 1 ? '' : 's'}${this.level === 'elevated' && machine.kind === 'local' ? `, reduced because ${this.gauge.reasons.join('; ')}` : ''}`;
		}

		const sample = machine.kind === 'local' ? this.sample : this.recent(machine.id);
		if (!sample) return null;
		const warming = here.filter((a) => Date.now() - a.since < WARMING).length;
		const needed = (warming + 1) * s.reserveMb;
		const spare = machine.kind === 'local' ? s.minAvailableMb : Math.round(sample.memTotalMb * 0.1);
		if (sample.memAvailableMb - needed < spare) return `${machine.name} has too little free memory for another agent`;
		if (machine.kind !== 'local' && sample.diskTotalMb && sample.diskFreeMb !== null && (100 * sample.diskFreeMb) / sample.diskTotalMb < s.diskCriticalPercent) return `the disk of ${machine.name} is nearly full`;
		const group = machine.kind === 'local' ? sample.workers : null;
		if (here.length && group?.memoryHighMb && group.memoryMb + needed > group.memoryHighMb) return 'the agents already use their memory allowance';
		return null;
	}

	/** Verification commands can be as heavy as an agent, so they take a place too. */
	async check<T>(job: JobRequest, work: () => Promise<T>): Promise<T> {
		const entry: Active = { projectId: job.projectId, machineId: job.machineId, since: Date.now(), parked: false };
		this.checks.push(entry);
		try {
			return await work();
		} finally {
			this.checks.splice(this.checks.indexOf(entry), 1);
		}
	}

	// Other computers ------------------------------------------------------------

	private recent(machineId: string): HostSample | null {
		const known = this.remote.get(machineId);
		return known && Date.now() - known.at < REMOTE_FRESH * 2 ? known.sample : null;
	}

	/** Asks a computer how it is doing. Not reachable means not healthy, never an error. */
	async probe(machineId: string, maxAge = REMOTE_FRESH) {
		const known = this.remote.get(machineId);
		if (known && Date.now() - known.at < maxAge) return known;
		const result = await remoteSample(this.machines.host(machineId)).then(
			(sample) => ({ at: Date.now(), sample, healthy: true }),
			() => ({ at: Date.now(), sample: null, healthy: false })
		);
		this.remote.set(machineId, result);
		return result;
	}

	/**
	 * Another computer for a role that has not started yet, or null to stay here. Only
	 * computers you listed for the project are used, with the same tool and model.
	 */
	async place(projectId: string, role: RoleSpec): Promise<{ machineId: string; cwd: string; reason: string } | null> {
		if (!this.active) return null;
		const s = this.settings;
		const workers = s.projects[projectId]?.workers ?? [];
		const home = this.machines.get(role.machineId);
		if (!workers.length || home.kind !== 'local') return null;
		await this.refresh();
		const on = (id: string) => this.running().filter((a) => a.machineId === id && !a.parked).length;
		const full = on(home.id) >= this.hostLimit(home, s);
		if (this.level === 'ok' && !full) return null;
		const reason = this.level === 'ok' ? `${home.name} already runs ${on(home.id)} agents` : this.gauge.reasons.join('; ');

		const found: { machineId: string; cwd: string; score: number }[] = [];
		for (const worker of workers) {
			const machine = this.machines.list().find((m) => m.id === worker.machineId && m.kind === 'ssh');
			if (!machine) continue;
			const { healthy, sample } = await this.probe(machine.id);
			const skip = (why: string) => this.note('problem', `${machine.name} was not used: ${why}`, { projectId });
			if (!healthy) {
				skip('it does not answer');
				continue;
			}
			if (this.refusal({ runId: '', projectId, machineId: machine.id, title: role.name })) {
				skip('it has no room');
				continue;
			}
			const cli = await this.machines.cli(machine.id, role.provider).catch(() => null);
			if (!cli?.available || !cli.capabilities.permissionModes?.includes('auto')) {
				skip(`${role.provider} is not ready there`);
				continue;
			}
			if (role.model && cli.modelsListed && !cli.models.some((m) => m.id === role.model)) {
				skip(`model ${role.model} is not available there`);
				continue;
			}
			found.push({ ...worker, score: (sample?.memAvailableMb ?? 0) / (on(machine.id) + 1) });
		}
		const best = found.sort((a, b) => b.score - a.score)[0];
		return best ? { machineId: best.machineId, cwd: best.cwd, reason } : null;
	}

	/** What each computer offers right now. Other computers are only asked when `ask` is set. */
	async hosts(ask: boolean): Promise<WorkerHost[]> {
		const s = this.settings;
		const running = this.running();
		return Promise.all(
			this.machines.list().map(async (machine) => {
				const local = machine.kind === 'local';
				// A computer that was never set up is not contacted just because a page is open.
				const state = local || !ask || machine.status === 'unknown' ? this.remote.get(machine.id) : await this.probe(machine.id);
				return {
					machineId: machine.id,
					name: machine.name,
					local,
					healthy: local ? true : (state?.healthy ?? null),
					active: running.filter((a) => a.machineId === machine.id).length,
					limit: this.hostLimit(machine, s),
					providers: (machine.clis ?? []).filter((c) => c.available).map((c) => c.provider),
					sample: local ? this.sample : (state?.sample ?? null)
				};
			})
		);
	}

	// Relief --------------------------------------------------------------------

	/** Why one agent should stop now, or null. One at a time, then the effect is awaited. */
	shedReason(): string | null {
		if (!this.active) return null;
		const s = this.settings;
		const strained = this.gauge.strainedFor();
		if (strained === null || strained < s.shedAfterSeconds * 1000 || Date.now() - this.lastShed < s.cooldownSeconds * 1000) return null;
		return this.gauge.reasons.join('; ');
	}

	shed(message: string, about: { runId: string; projectId: string }): void {
		this.lastShed = Date.now();
		this.note('stop', message, about);
	}

	/** Doubles each time, up to half an hour. */
	backoff(attempt: number): number {
		return Math.min(30 * 60_000, this.settings.backoffSeconds * 1000 * 2 ** (attempt - 1));
	}

	// Timer -----------------------------------------------------------------------

	/** Measures only while there is something to decide; an idle server is left alone. */
	watch(): void {
		if (this.timer || this.stopped || !this.active) return;
		this.timer = setInterval(() => void this.tick().catch(() => {}), TICK);
		this.timer.unref();
	}

	async tick(): Promise<void> {
		if (this.stopped || !this.store.open) return;
		if (!this.active || (!this.isWaiting() && !this.runningCount)) {
			if (this.timer) clearInterval(this.timer);
			this.timer = null;
			if (!this.isWaiting()) return;
		}
		await this.refresh(FRESH / 2);
		if (!this.stopped && this.store.open) this.onTick();
	}

	shutdown(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}
}
