// Totals over stored usage records. Each record is one unique set of tokens, so sums
// never count a turn twice. Unknown values stay unknown.

import { and, eq, gte, lt } from 'drizzle-orm';
import type { UsageTotals } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import type { Store } from '../store.ts';

export type UsageRow = typeof t.usageRecords.$inferSelect;

const FIELDS = ['input', 'output', 'cachedInput', 'cacheCreation', 'reasoning', 'total', 'costUsd'] as const;

export const emptyTotals = (): UsageTotals => ({
	input: null,
	output: null,
	cachedInput: null,
	cacheCreation: null,
	reasoning: null,
	total: null,
	costUsd: null,
	partial: false
});

function accumulate(into: UsageTotals, from: Partial<Record<(typeof FIELDS)[number], number | null>>, partial: boolean) {
	for (const field of FIELDS) {
		const value = from[field];
		if (value !== null && value !== undefined) into[field] = (into[field] ?? 0) + value;
	}
	into.partial ||= partial;
}

export function sum(records: UsageRow[]): UsageTotals {
	const totals = emptyTotals();
	// A provisional record or one without a total makes the sum incomplete.
	for (const record of records) accumulate(totals, record, !record.final || record.total === null);
	return totals;
}

export interface TreeNode {
	id: string;
	parentId: string | null;
}

export interface NodeUsage {
	node: UsageTotals;
	subtree: UsageTotals;
}

/**
 * Node-only and whole-subtree totals. `expected` marks sessions that have run and so
 * should have usage; if one has none, the totals above it are partial, not zero.
 */
export function tree(nodes: TreeNode[], records: UsageRow[], expected: Set<string> = new Set()): Record<string, NodeUsage> {
	const own = new Map<string, UsageTotals>();
	for (const node of nodes) {
		const mine = sum(records.filter((r) => r.sessionId === node.id));
		if (mine.total === null && expected.has(node.id)) mine.partial = true;
		own.set(node.id, mine);
	}
	const result: Record<string, NodeUsage> = {};
	const visit = (node: TreeNode, seen: Set<string>): UsageTotals => {
		const subtree = emptyTotals();
		if (seen.has(node.id)) return subtree;
		seen.add(node.id);
		const mine = own.get(node.id)!;
		accumulate(subtree, mine, mine.partial);
		for (const child of nodes.filter((n) => n.parentId === node.id)) {
			const below = visit(child, seen);
			accumulate(subtree, below, below.partial);
		}
		result[node.id] = { node: mine, subtree };
		return subtree;
	};
	const ids = new Set(nodes.map((n) => n.id));
	const seen = new Set<string>();
	for (const node of nodes.filter((n) => !n.parentId || !ids.has(n.parentId))) visit(node, seen);
	return result;
}

export function runUsage(store: Store, runId: string) {
	const sessions = store.db.select().from(t.sessions).where(eq(t.sessions.runId, runId)).all();
	const records = store.db.select().from(t.usageRecords).where(eq(t.usageRecords.runId, runId)).all();
	const started = new Set(sessions.filter((s) => s.startedAt !== null).map((s) => s.id));
	const nodes = tree(sessions, records, started);
	// How full each conversation's context was at its latest report.
	const context: Record<string, { used: number; window: number | null }> = {};
	for (const r of [...records].sort((a, b) => a.ts - b.ts)) {
		if (r.contextUsed !== null) context[r.sessionId] = { used: r.contextUsed, window: r.contextWindow ?? context[r.sessionId]?.window ?? null };
	}
	const total = sum(records);
	total.partial ||= [...started].some((id) => !records.some((r) => r.sessionId === id));
	return { total, sessions: nodes, context };
}

export interface UsageFilter {
	from?: number;
	to?: number;
}

export type Dimension = 'provider' | 'model' | 'machine' | 'project' | 'workflow' | 'session' | 'run';

const KEY: Record<Dimension, (r: UsageRow) => string> = {
	provider: (r) => r.provider,
	model: (r) => r.model,
	machine: (r) => r.machineId,
	project: (r) => r.projectId ?? 'none',
	workflow: (r) => r.workflowId ?? 'none',
	session: (r) => r.sessionId,
	run: (r) => r.runId ?? 'none'
};

export function records(store: Store, filter: UsageFilter): UsageRow[] {
	const conditions = [];
	if (filter.from !== undefined) conditions.push(gte(t.usageRecords.ts, filter.from));
	if (filter.to !== undefined) conditions.push(lt(t.usageRecords.ts, filter.to));
	return store.db.select().from(t.usageRecords).where(conditions.length ? and(...conditions) : undefined).all();
}

export function breakdown(rows: UsageRow[], dimension: Dimension) {
	const groups = new Map<string, UsageRow[]>();
	for (const row of rows) {
		const key = KEY[dimension](row);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	return [...groups]
		.map(([key, group]) => ({ key, ...sum(group) }))
		.sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
}

/** Usage per local day (or hour), per provider. `offsetMinutes` is the viewer's timezone. */
export function series(rows: UsageRow[], bucket: 'hour' | 'day', offsetMinutes = 0) {
	const size = bucket === 'hour' ? 3600_000 : 86_400_000;
	const shift = offsetMinutes * 60_000;
	const buckets = new Map<number, Record<string, number>>();
	for (const row of rows) {
		if (row.total === null) continue;
		const start = Math.floor((row.ts + shift) / size) * size - shift;
		const entry = buckets.get(start) ?? {};
		entry[row.provider] = (entry[row.provider] ?? 0) + row.total;
		buckets.set(start, entry);
	}
	return [...buckets].sort(([a], [b]) => a - b).map(([start, providers]) => ({ start, providers }));
}
