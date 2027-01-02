// Runs one agent turn as a detached job and turns its output into stored events.
// It knows about providers only through their adapter, and nothing about workflows.

import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { posix } from 'node:path';
import type { Provider } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import type { Machines } from '../hosts/registry.ts';
import { cleanJob, jobAlive, jobErrors, jobOutOfMemory, pollJob, startJob } from '../jobs/job.ts';
import { ADAPTERS } from '../providers/index.ts';
import { clip, type Access, type Parser, type ProviderEvent } from '../providers/types.ts';
import { redact } from '../security/redact.ts';
import { newId, type SessionRow, type Store } from '../store.ts';
import { recordUsage } from '../usage/record.ts';

export interface TurnOptions {
	sessionId: string;
	taskId: string | null;
	prompt: string;
	access: Access;
	mcp: { url: string; token: string } | null;
	addDirs?: string[];
	workflowId?: string | null;
}

export interface TurnOutcome {
	turnId: string;
	sessionId: string;
	taskId: string | null;
	ok: boolean;
	text: string;
	error: string | null;
	/** The provider no longer has the conversation we tried to resume. */
	missingSession: boolean;
	interrupted: boolean;
}

type TurnRow = typeof t.turns.$inferSelect;

export class TurnRunner {
	onFinished: (outcome: TurnOutcome) => void | Promise<void> = () => {};
	private watching = new Set<string>();
	private cancelled = new Set<string>();
	private stopped = false;

	constructor(
		private store: Store,
		private machines: Machines
	) {}

	private cumulativeKey(session: SessionRow): string {
		return `cumulative:${session.provider}:${session.machineId}:${session.nativeSessionId}`;
	}

	/** Persists the turn before anything is launched. */
	start(options: TurnOptions): string {
		const session = this.store.session(options.sessionId)!;
		const turnId = newId('turn');
		const resumed = session.nativeSessionId !== null;
		this.store.db
			.insert(t.turns)
			.values({
				id: turnId,
				taskId: options.taskId,
				sessionId: session.id,
				prompt: redact(options.prompt),
				status: 'starting',
				jobDir: '',
				baseline: {
					resumed: resumed ? 1 : 0,
					counters: resumed ? this.store.setting(this.cumulativeKey(session), null) : null
				},
				createdAt: Date.now()
			})
			.run();
		this.store.updateSession(session.id, { status: 'starting', activity: 'Starting', startedAt: session.startedAt ?? Date.now() });
		this.store.addEvent({
			runId: session.runId,
			sessionId: session.id,
			turnId,
			type: 'prompt',
			payload: { text: options.prompt }
		});
		this.watching.add(turnId);
		void this.launch(turnId, options).catch((error: Error) => this.finish(turnId, { ok: false, error: error.message }));
		return turnId;
	}

	private turn(id: string): TurnRow {
		return this.store.db.select().from(t.turns).where(eq(t.turns.id, id)).get()!;
	}

	private async launch(turnId: string, options: TurnOptions): Promise<void> {
		const session = this.store.session(options.sessionId)!;
		const provider = session.provider as Provider;
		const cli = await this.machines.cli(session.machineId, provider);
		if (!cli.available || !cli.path) throw new Error(cli.error ?? `${provider} is not available on this machine`);
		const host = this.machines.host(session.machineId);
		const command = ADAPTERS[provider].buildTurn({
			binary: cli.path,
			prompt: options.prompt,
			cwd: session.cwd,
			model: session.role?.model ?? session.model,
			reasoning: session.reasoning,
			resume: session.nativeSessionId,
			newSessionId: randomUUID(),
			access: options.access,
			mcp: options.mcp,
			addDirs: options.addDirs ?? []
		});
		if (this.cancelled.has(turnId)) return this.finish(turnId, { ok: false, error: 'Stopped before it started' });
		const jobDir = posix.join(await host.dataDir(), 'sessions', session.id, turnId);
		this.store.db.update(t.turns).set({ jobDir }).where(eq(t.turns.id, turnId)).run();
		const pid = await startJob(host, jobDir, { argv: command.argv, cwd: session.cwd, env: command.env, stdin: command.stdin });
		if (this.stopped) return;
		this.store.db.update(t.turns).set({ pid, status: 'running', startedAt: Date.now() }).where(eq(t.turns.id, turnId)).run();
		this.store.updateSession(session.id, { status: 'running', activity: 'Working' });
		if (this.cancelled.has(turnId)) await host.signalTree(pid, 'TERM');
		await this.watch(turnId);
	}

	/** Tails the job from the beginning; storage deduplicates anything seen before. */
	private async watch(turnId: string): Promise<void> {
		const turn = this.turn(turnId);
		const initial = this.store.session(turn.sessionId)!;
		const adapter = ADAPTERS[initial.provider as Provider];
		const baseline = (turn.baseline ?? {}) as { resumed?: number; counters?: Record<string, number | null> | null };
		const parser: Parser = adapter.createParser({
			turnId,
			resumed: baseline.resumed === 1,
			baseline: baseline.counters ?? null
		});
		let offset = 0;
		let carry = Buffer.alloc(0);
		let result: { ok: boolean; text: string; error?: string } | null = null;
		let lastError = '';
		let lostAt = 0;
		const interval = this.machines.get(initial.machineId).kind === 'local' ? 150 : 1000;

		while (!this.stopped) {
			let poll;
			let alive = true;
			const host = this.machines.host(initial.machineId);
			try {
				poll = await pollJob(host, turn.jobDir, offset);
				if (poll.exitCode === null && poll.data.length === 0 && turn.pid) {
					alive = await jobAlive(host, turn.pid, turn.jobDir);
					// It may have finished between the two checks.
					if (!alive) poll = await pollJob(host, turn.jobDir, offset);
				}
				if (lostAt) {
					lostAt = 0;
					this.store.updateSession(turn.sessionId, { status: 'running', activity: 'Reconnected' });
				}
			} catch (error) {
				if (!lostAt) {
					lostAt = Date.now();
					this.store.updateSession(turn.sessionId, {
						status: 'disconnected',
						activity: `Machine unreachable; last known state kept. ${(error as Error).message}`
					});
				}
				await sleep(Math.min(15_000, 1000 + (Date.now() - lostAt) / 4));
				continue;
			}
			if (this.stopped || !this.store.open) return;

			if (poll.data.length) {
				offset += poll.data.length;
				carry = Buffer.concat([carry, poll.data]);
				const end = carry.lastIndexOf(0x0a);
				const complete = poll.exitCode !== null && poll.data.length === 0 ? carry.length : end + 1;
				const lines = carry.subarray(0, Math.max(0, complete)).toString('utf8').split('\n');
				carry = carry.subarray(Math.max(0, complete));
				for (const line of lines) {
					if (!line.trim()) continue;
					let parsed: Record<string, unknown>;
					try {
						parsed = JSON.parse(line);
					} catch {
						continue;
					}
					for (const event of parser.push(parsed)) {
						if (event.kind === 'result') result = event;
						if (event.kind === 'error') lastError = event.message;
						this.apply(turnId, event, workflowOf(this.store, turn));
					}
				}
				continue;
			}

			if (poll.exitCode !== null || !alive) {
				const stderr = await jobErrors(host, turn.jobDir).catch(() => '');
				const ok = poll.exitCode === 0 && result !== null && result.ok;
				const killed = await jobOutOfMemory(host, turn.jobDir).catch(() => 0);
				if (killed) {
					this.store.addEvent({
						runId: initial.runId, sessionId: initial.id, turnId, type: 'system', dedupeKey: `${turnId}:memory`,
						payload: { resource: 'memory', message: `${killed} process(es) of this agent were ended because its memory allowance was used up` }
					});
				}
				const error = ok
					? null
					: (killed ? 'The memory allowance for one agent was used up. ' : '') + ((result?.error ?? lastError) || stderr.trim() || (poll.exitCode === null ? 'The process disappeared' : `Exited with code ${poll.exitCode}`));
				return this.finish(turnId, {
					ok,
					text: result?.text ?? '',
					error,
					exitCode: poll.exitCode,
					missingSession: !ok && baseline.resumed === 1 && adapter.isMissingSession(`${error}\n${stderr}`),
					interrupted: !ok && (this.cancelled.has(turnId) || poll.exitCode === null)
				});
			}
			await sleep(interval);
		}
	}

	private apply(turnId: string, event: ProviderEvent, workflowId: string | null): void {
		const turn = this.turn(turnId);
		const session = this.store.session(turn.sessionId)!;
		const base = { runId: session.runId, sessionId: session.id, turnId };
		switch (event.kind) {
			case 'session':
				this.store.updateSession(session.id, {
					nativeSessionId: event.nativeSessionId,
					...(event.model ? { model: event.model } : {})
				});
				if (event.permissionMode) {
					this.store.addEvent({ ...base, type: 'system', payload: { permissionMode: event.permissionMode }, dedupeKey: `${turnId}:permission-mode` });
				}
				break;
			case 'message':
				this.store.addEvent({ ...base, type: 'message', payload: { text: event.text }, dedupeKey: `${event.key}:message:${event.text.length}` });
				this.store.updateSession(session.id, { activity: event.text.split('\n')[0] });
				break;
			case 'tool': {
				const { kind: _kind, key, ...payload } = event;
				this.store.addEvent({ ...base, type: 'tool', payload, dedupeKey: `${key}:${event.status}` });
				this.store.updateSession(session.id, { activity: `${event.name}: ${event.command ?? event.path ?? event.status}` });
				break;
			}
			case 'usage':
				recordUsage(this.store, session, turnId, event, workflowId);
				break;
			case 'cumulative':
				this.store.setSetting(this.cumulativeKey(session), event.snapshot);
				break;
			case 'quota':
				this.machines.recordQuota(session.provider as Provider, session.machineId, event.windows);
				break;
			case 'error':
				this.store.addEvent({ ...base, type: 'error', payload: { message: event.message }, dedupeKey: `${turnId}:error:${event.message.slice(0, 80)}` });
				break;
		}
	}

	private async finish(
		turnId: string,
		result: { ok: boolean; text?: string; error?: string | null; exitCode?: number | null; missingSession?: boolean; interrupted?: boolean }
	): Promise<void> {
		this.watching.delete(turnId);
		if (this.stopped || !this.store.open) return;
		const turn = this.turn(turnId);
		if (!turn || !['starting', 'running'].includes(turn.status)) return;
		const session = this.store.session(turn.sessionId)!;
		const interrupted = result.interrupted ?? this.cancelled.has(turnId);
		const status = result.ok ? 'completed' : interrupted ? 'interrupted' : 'failed';
		const error = result.error ? clip(redact(result.error), 2000) : null;
		this.cancelled.delete(turnId);
		this.store.db
			.update(t.turns)
			.set({ status, exitCode: result.exitCode ?? null, endedAt: Date.now() })
			.where(eq(t.turns.id, turnId))
			.run();
		if (error) {
			this.store.addEvent({ runId: session.runId, sessionId: session.id, turnId, type: 'error', payload: { message: error }, dedupeKey: `${turnId}:failed` });
		}
		this.store.updateSession(session.id, { status, activity: error ?? 'Turn finished' });
		if (turn.jobDir) await cleanJob(this.machines.host(session.machineId), turn.jobDir).catch(() => {});
		await this.onFinished({
			turnId,
			sessionId: session.id,
			taskId: turn.taskId,
			ok: result.ok,
			text: result.text ?? '',
			error,
			missingSession: result.missingSession ?? false,
			interrupted
		});
	}

	private activeTurns(sessionId?: string): TurnRow[] {
		const open = inArray(t.turns.status, ['starting', 'running']);
		return this.store.db
			.select()
			.from(t.turns)
			.where(sessionId ? and(eq(t.turns.sessionId, sessionId), open) : open)
			.all();
	}

	isBusy(sessionId: string): boolean {
		return this.activeTurns(sessionId).length > 0;
	}

	/** `interrupt` asks the agent to stop; `terminate` forces it. */
	async stop(sessionId: string, how: 'interrupt' | 'terminate'): Promise<boolean> {
		const turns = this.activeTurns(sessionId);
		for (const turn of turns) {
			this.cancelled.add(turn.id);
			if (!turn.pid) continue;
			const host = this.machines.host(this.store.session(sessionId)!.machineId);
			await host.signalTree(turn.pid, how === 'interrupt' ? 'INT' : 'TERM');
			if (how === 'terminate') {
				setTimeout(() => {
					if (!this.stopped && this.watching.has(turn.id)) void host.signalTree(turn.pid!, 'KILL').catch(() => {});
				}, 5000).unref();
			}
		}
		return turns.length > 0;
	}

	/**
	 * Reattaches to jobs that outlived the previous server process. Nothing is ever
	 * started again here: a turn that never got a process is reported as interrupted.
	 */
	recover(): void {
		for (const turn of this.activeTurns()) {
			if (this.watching.has(turn.id)) continue;
			this.watching.add(turn.id);
			if (!turn.pid) {
				void this.finish(turn.id, { ok: false, interrupted: true, error: 'The server stopped before this turn started. It was not repeated.' });
				continue;
			}
			void this.watch(turn.id).catch((error: Error) => this.finish(turn.id, { ok: false, error: error.message }));
		}
	}

	shutdown(): void {
		this.stopped = true;
	}
}

/** The workflow a turn belongs to, for usage breakdowns. */
function workflowOf(store: Store, turn: TurnRow): string | null {
	const session = store.session(turn.sessionId);
	if (!session?.runId) return null;
	return store.db.select({ id: t.runs.workflowId }).from(t.runs).where(eq(t.runs.id, session.runId)).get()?.id ?? null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
