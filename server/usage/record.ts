import { and, eq } from 'drizzle-orm';
import type { Provider } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import type { ProviderEvent } from '../providers/types.ts';
import { redactValue } from '../security/redact.ts';
import type { SessionRow, Store } from '../store.ts';

export type UsageEvent = Extract<ProviderEvent, { kind: 'usage' }>;

/**
 * Stores one usage observation. The event key identifies the tokens, so replaying a log
 * or receiving the same snapshot twice overwrites a row and never adds to a total.
 */
export function recordUsage(
	store: Store,
	session: SessionRow,
	turnId: string,
	event: UsageEvent,
	workflowId: string | null = null
): void {
	const { db } = store;
	const records = t.usageRecords;
	db.transaction((tx) => {
		if (!event.final) {
			const settled = tx.select({ key: records.key }).from(records).where(and(eq(records.turnId, turnId), eq(records.final, true))).get();
			if (settled) return;
		}
		if (event.replaces) {
			const provisional = tx.select({ key: records.key }).from(records).where(and(eq(records.turnId, turnId), eq(records.final, false))).all();
			for (const row of provisional) {
				if (row.key.startsWith(event.replaces)) tx.delete(records).where(eq(records.key, row.key)).run();
			}
		}
		const values = {
			key: event.key,
			sessionId: session.id,
			runId: session.runId,
			turnId,
			provider: session.provider as Provider,
			model: event.model || session.model || 'default',
			machineId: session.machineId,
			projectId: session.projectId,
			workflowId,
			...event.usage,
			costUsd: event.costUsd ?? null,
			contextUsed: event.contextUsed ?? null,
			contextWindow: event.contextWindow ?? null,
			final: event.final,
			ts: Date.now()
		};
		// A replayed event keeps the time and turn at which the tokens were first seen.
		const { ts: _ts, turnId: _turn, ...update } = values;
		tx.insert(records).values(values).onConflictDoUpdate({ target: records.key, set: update }).run();
		const raw = { key: event.key, sessionId: session.id, payload: redactValue(event.raw), ts: values.ts };
		tx.insert(t.usageRaw).values(raw).onConflictDoUpdate({ target: t.usageRaw.key, set: { payload: raw.payload } }).run();
	});
	store.bus.publish({ topic: 'usage', id: session.id, runId: session.runId });
}
