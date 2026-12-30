// Optional email to the single owner of this installation. Off until opted in.
// Messages are deliberately generic: no prompts, titles, paths or tool input.

import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { and, eq, gt, sql } from 'drizzle-orm';
import * as t from '../db/schema.ts';
import { httpError, type Router } from '../http/router.ts';
import type { Change, Store } from '../store.ts';

export interface Mail {
	to: string;
	subject: string;
	text: string;
}
export type MailTransport = (mail: Mail, signal: AbortSignal) => Promise<void>;

/** The server's sendmail, or null when there is none that can be run. */
export function sendmail(env: NodeJS.ProcessEnv): MailTransport | null {
	const path = env.ORCH_SENDMAIL || '/usr/sbin/sendmail';
	try {
		if (!isAbsolute(path) || !statSync(path).isFile()) return null;
		accessSync(path, constants.X_OK);
	} catch {
		return null;
	}
	return (mail, signal) =>
		new Promise((resolve, reject) => {
			const child = execFile(path, ['-t', '-i'], { timeout: 30_000, signal }, (error) => (error ? reject(error) : resolve()));
			// A program that exits early is reported by the callback above.
			child.stdin?.on('error', () => {});
			child.stdin?.end(
				`To: ${mail.to}\nSubject: ${mail.subject}\nAuto-Submitted: auto-generated\nMIME-Version: 1.0\nContent-Type: text/plain; charset=utf-8\n\n${mail.text}\n`
			);
		});
}

/** One plain address: nothing that could add a recipient or a header. */
const EMAIL = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const KEY = 'emailNotifications';
/** `since` is the last event that existed at opt-in; nothing up to it is reported. */
const OFF = { email: '', since: 0 };

const SUBJECTS = {
	completed: 'A task completed',
	failed: 'A task failed',
	permission: 'A task needs your permission',
	plan: 'A plan is waiting for your approval'
};

type Gate = { gate?: string; version?: number } | undefined;
const gateOf = (state: Record<string, unknown>) => state.control as Gate;

export class Notifications {
	private sending = new AbortController();
	private unsubscribe: () => void;

	constructor(
		private store: Store,
		private transport: MailTransport | null,
		private log: (message: string) => void
	) {
		// Deferred, so neither a slow nor a failing check can hold up the engine.
		this.unsubscribe = store.bus.subscribe((change) =>
			queueMicrotask(() => {
				try {
					this.observe(change);
				} catch {
					this.log('Email notification check failed');
				}
			})
		);
	}

	register(router: Router): void {
		router.add('GET', '/api/notifications', () => this.status());
		router.add('PUT', '/api/notifications', ({ body }) => this.enable(body.email));
		router.add('DELETE', '/api/notifications', () => this.disable());
	}

	close(): void {
		this.unsubscribe();
		this.sending.abort();
	}

	private settings() {
		return this.store.setting(KEY, OFF);
	}

	private status() {
		const { email } = this.settings();
		return { enabled: Boolean(email), email, configured: Boolean(this.transport) };
	}

	private enable(value: unknown) {
		const email = typeof value === 'string' ? value.trim() : '';
		if (email.length > 254 || !EMAIL.test(email)) throw httpError(400, 'Enter one valid email address');
		const current = this.settings();
		this.cancel();
		let { since } = current;
		if (!current.email) {
			const { db } = this.store;
			since = db.select({ id: sql<number>`coalesce(max(${t.events.id}), 0)` }).from(t.events).get()!.id;
			// What is already waiting for you is not news.
			for (const row of db.select().from(t.permissions).where(eq(t.permissions.status, 'pending')).all()) {
				this.first(`permission:${row.id}`);
			}
			for (const row of db.select({ id: t.runs.id, state: t.runs.workspaceState }).from(t.runs).all()) {
				const control = gateOf(row.state);
				if (control?.gate === 'approval') this.first(`plan:${row.id}:${control.version}`);
			}
		}
		this.store.setSetting(KEY, { email, since });
		return this.status();
	}

	private disable() {
		this.cancel();
		this.store.setSetting(KEY, OFF);
		return this.status();
	}

	private cancel(): void {
		this.sending.abort();
		this.sending = new AbortController();
	}

	/** True only the first time, also across restarts. */
	private first(key: string): boolean {
		if (this.store.setting(`notified:${key}`, false)) return false;
		this.store.setSetting(`notified:${key}`, true);
		return true;
	}

	private observe({ topic, id, runId }: Change): void {
		if (!this.store.open || !runId || !this.settings().email) return;
		if (topic === 'permission') this.permission(id, runId);
		else if (topic === 'run' || topic === 'session') this.plan(runId);
		// Events of the run itself, not of one agent: the final report is among them.
		else if (topic === 'event' && id === runId) this.finished(runId);
	}

	private finished(runId: string): void {
		const report = this.store.db
			.select({ payload: t.events.payload })
			.from(t.events)
			.where(and(eq(t.events.runId, runId), eq(t.events.type, 'report'), gt(t.events.id, this.settings().since)))
			.all()
			.at(-1);
		const status = report?.payload.status;
		if (status === 'completed' || status === 'failed') this.send(`finished:${runId}`, status, runId);
	}

	/** Only the lead (or solo agent) is reported; workers are not. */
	private permission(id: string, runId: string): void {
		const request = this.store.db.select().from(t.permissions).where(eq(t.permissions.id, id)).get();
		if (request?.status !== 'pending') return;
		const run = this.store.db.select({ definition: t.runs.definition }).from(t.runs).where(eq(t.runs.id, runId)).get();
		const team = run?.definition.team;
		if (!team || team.mode === 'manual' || this.store.session(request.sessionId)?.roleId !== team.orchestrator.id) return;
		this.send(`permission:${id}`, 'permission', runId);
	}

	private plan(runId: string): void {
		const run = this.store.db.select({ status: t.runs.status, state: t.runs.workspaceState }).from(t.runs).where(eq(t.runs.id, runId)).get();
		const control = run && gateOf(run.state);
		if (control?.gate !== 'approval' || run!.status === 'failed' || run!.status === 'interrupted') return;
		this.send(`plan:${runId}:${control.version}`, 'plan', runId);
	}

	private send(key: string, kind: keyof typeof SUBJECTS, runId: string): void {
		// Marked before sending: a lost email is better than a repeated one.
		if (!this.first(key) || !this.transport) return;
		const { signal } = this.sending;
		const mail = {
			to: this.settings().email,
			subject: `Orch: ${SUBJECTS[kind]}`,
			text: `${SUBJECTS[kind]}. Open Orch to see the details.\n\nReference: ${runId}\nYou can turn these emails off in Orch Settings.`
		};
		const failed = () => {
			// The error is not logged: it can repeat the address.
			if (!signal.aborted) this.log('An email notification could not be delivered');
		};
		try {
			void this.transport(mail, signal).catch(failed);
		} catch {
			failed();
		}
	}
}
