// Shared persistence helpers. Every write that the UI should see goes through here,
// so redaction and change notification cannot be forgotten.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { and, asc, eq, gt } from 'drizzle-orm';
import type { EventRecord, Session, Status } from '../shared/types.ts';
import { TERMINAL_STATUSES } from '../shared/types.ts';
import type { Db } from './db/index.ts';
import * as t from './db/schema.ts';
import { redact, redactValue } from './security/redact.ts';

export const newId = (prefix: string) => `${prefix}-${randomUUID().slice(0, 12)}`;

export interface Change {
	topic: 'run' | 'session' | 'event' | 'machine' | 'permission' | 'usage' | 'project' | 'skill' | 'workflow' | 'draft';
	id: string;
	runId?: string | null;
}

export const MEMORY_SECTIONS = [
	'overview',
	'architecture',
	'decisions',
	'completed',
	'pending',
	'issues',
	'evidence',
	'files'
] as const;
export type MemorySection = (typeof MEMORY_SECTIONS)[number];

export class Bus {
	private emitter = new EventEmitter().setMaxListeners(100);
	publish(change: Change): void {
		this.emitter.emit('change', change);
	}
	subscribe(listener: (change: Change) => void): () => void {
		this.emitter.on('change', listener);
		return () => this.emitter.off('change', listener);
	}
}

export type SessionRow = typeof t.sessions.$inferSelect;

export function publicSession(row: SessionRow): Session {
	const { role, mcpTokenHash: _hash, ...rest } = row;
	return { ...rest, permission: row.mode === 'managed' ? (role?.permission ?? null) : null };
}

export class Store {
	constructor(
		readonly db: Db,
		readonly bus: Bus
	) {}

	/** False once the server is shutting down; late process callbacks are then ignored. */
	get open(): boolean {
		return this.db.$client.open;
	}

	session(id: string): SessionRow | undefined {
		return this.db.select().from(t.sessions).where(eq(t.sessions.id, id)).get();
	}

	createSession(values: Partial<SessionRow> & Pick<SessionRow, 'name' | 'provider' | 'machineId' | 'cwd' | 'mode' | 'roleId' | 'roleKind'>): SessionRow {
		const row = this.db
			.insert(t.sessions)
			.values({
				id: newId('s'),
				status: 'queued',
				createdAt: Date.now(),
				...values
			})
			.returning()
			.get();
		this.bus.publish({ topic: 'session', id: row.id, runId: row.runId });
		return row;
	}

	updateSession(id: string, patch: Partial<SessionRow>): void {
		if (!this.open) return;
		const values: Partial<SessionRow> = { ...patch, lastEventAt: Date.now() };
		if (values.activity !== undefined) values.activity = redact(values.activity).slice(0, 300);
		if (values.status === 'running') values.endedAt = null;
		if (values.status && TERMINAL_STATUSES.includes(values.status as Status)) values.endedAt = Date.now();
		this.db.update(t.sessions).set(values).where(eq(t.sessions.id, id)).run();
		this.bus.publish({ topic: 'session', id, runId: this.session(id)?.runId });
	}

	/** Inserts an event once; a repeated dedupeKey is ignored. */
	addEvent(event: {
		runId?: string | null;
		sessionId?: string | null;
		turnId?: string | null;
		type: string;
		payload: Record<string, unknown>;
		dedupeKey?: string;
		ts?: number;
	}): void {
		const result = this.db
			.insert(t.events)
			.values({ ...event, payload: redactValue(event.payload), ts: event.ts ?? Date.now() })
			.onConflictDoNothing()
			.run();
		if (result.changes) {
			this.bus.publish({ topic: 'event', id: event.sessionId ?? event.runId ?? '', runId: event.runId });
		}
	}

	events(filter: { runId?: string; sessionId?: string; after?: number; limit?: number }): EventRecord[] {
		const conditions = [gt(t.events.id, filter.after ?? 0)];
		if (filter.runId) conditions.push(eq(t.events.runId, filter.runId));
		if (filter.sessionId) conditions.push(eq(t.events.sessionId, filter.sessionId));
		return this.db
			.select()
			.from(t.events)
			.where(and(...conditions))
			.orderBy(asc(t.events.id))
			.limit(filter.limit ?? 2000)
			.all();
	}

	/** Shared project memory: short sections, not transcripts. */
	memory(projectId: string): Record<MemorySection, string> {
		const out = Object.fromEntries(MEMORY_SECTIONS.map((s) => [s, ''])) as Record<MemorySection, string>;
		for (const row of this.db.select().from(t.memory).where(eq(t.memory.projectId, projectId)).all()) {
			out[row.section as MemorySection] = row.content;
		}
		return out;
	}

	setMemory(projectId: string, section: string, content: string): void {
		if (!(MEMORY_SECTIONS as readonly string[]).includes(section)) {
			throw Object.assign(new Error('Unknown memory section'), { status: 400 });
		}
		const values = { projectId, section, content: redact(content).slice(-20_000), updatedAt: Date.now() };
		this.db.insert(t.memory).values(values).onConflictDoUpdate({ target: [t.memory.projectId, t.memory.section], set: values }).run();
		this.bus.publish({ topic: 'project', id: projectId });
	}

	projectVisibility(id: string) {
		return this.setting<'active' | 'archived' | 'removed'>(`projectVisibility:${id}`, 'active');
	}

	setProjectVisibility(id: string, visibility: 'active' | 'archived' | 'removed') {
		this.setSetting(`projectVisibility:${id}`, visibility);
		this.bus.publish({ topic: 'project', id });
	}

	setting<T>(key: string, fallback: T): T {
		const row = this.db.select().from(t.settings).where(eq(t.settings.key, key)).get();
		return row ? (row.value as T) : fallback;
	}

	setSetting(key: string, value: unknown): void {
		this.db.insert(t.settings).values({ key, value }).onConflictDoUpdate({ target: t.settings.key, set: { value } }).run();
	}
}
