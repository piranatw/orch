import type { EventRecord, Run, RunSummary, Session, UsageTotals } from '$shared/types';
import { onDestroy } from 'svelte';
import { api, attempt, query } from '$lib/api';
import { Recent } from '$lib/folders';
import { ui } from '$lib/stores/state.svelte';

export interface RunDetail {
	run: Run;
	sessions: Session[];
	tasks: { id: string; sessionId: string; error: string | null; kind: string; status: string; title: string; roleId: string; round: number; attempt: number }[];
	handoffs: { id: string; payload: Record<string, any> }[];
	evidence: { createdAt: number; round: number; status: string; diff: string; files: string[]; checks: { command: string; exitCode: number; output?: string }[]; problems: string[] }[];
	workspace: { mode: string; repo: string | null; workers: Record<string, { path: string; branch: string }> };
	summary: RunSummary;
	/** Delivery state of your messages. */
	messages: { id: string; sessionId: string; status: string }[];
	turns: { sessionId: string; kind: string; round: number; status: string; startedAt: number | null; endedAt: number | null }[];
	usage: {
		total: UsageTotals;
		sessions: Record<string, { node: UsageTotals; subtree: UsageTotals }>;
		context: Record<string, { used: number; window: number | null }>;
	};
}

/** What the server sends about the open task as it changes. */
export interface TaskPush {
	run: string;
	seq: number;
	/** The events follow this one. */
	from: number;
	events: EventRecord[];
	detail: RunDetail | null;
}

const PAGE = 2000;
/** Tasks opened before on this page: shown at once, then brought up to date. */
const opened = new Recent<{ detail: RunDetail; events: EventRecord[]; seq: number }>(20);

/** One run's state and its event log. Changes arrive by themselves while connected. */
export class RunView {
	detail = $state.raw<RunDetail | null>(null);
	events = $state.raw<EventRecord[]>([]);
	private id: string | null = null;
	private seq = 0;
	private running: Promise<void> | null = null;
	private again = false;

	/** Create it while a component is being set up; it stops listening with that component. */
	constructor() {
		onDestroy(ui.onTask((push) => this.receive(push)));
	}

	private get last() {
		return this.events.at(-1)?.id ?? 0;
	}

	/** Shows a run. Asking again for the same one only reads it when no updates are arriving. */
	async load(id: string | null): Promise<void> {
		if (id === this.id) return id && !ui.connected ? this.refresh() : undefined;
		this.id = id;
		const known = id ? opened.get(id) : undefined;
		this.detail = known?.detail ?? null;
		this.events = known?.events ?? [];
		this.seq = known?.seq ?? 0;
		ui.watch(id, () => this.last);
		if (id) await this.refresh();
	}

	/** Resolves once everything that had happened when it was called is shown. */
	async refresh(): Promise<void> {
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = this.fetch();
		return this.running;
	}

	private async fetch(): Promise<void> {
		const id = this.id;
		await attempt(async () => {
			for (;;) {
				if (!id) return;
				const view: { seq: number; detail: RunDetail; events: EventRecord[] } = await api('GET', `/api/runs/${id}/view${query({ after: this.last })}`);
				if (id !== this.id) return;
				this.apply(view.seq, view.detail, view.events);
				if (view.events.length < PAGE) return;
			}
		});
		if (this.again && this.id) {
			this.again = false;
			return this.fetch();
		}
		this.again = false;
		this.running = null;
	}

	private receive(push: TaskPush): void {
		if (push.run !== this.id) return;
		// Something in between is missing here, so it is read instead.
		if (push.from > this.last) return void this.refresh();
		this.apply(push.seq, push.detail, push.events);
	}

	private apply(seq: number, detail: RunDetail | null, events: EventRecord[]): void {
		const last = this.last;
		const fresh = events.filter((e) => e.id > last);
		if (fresh.length) this.events = [...this.events, ...fresh];
		if (detail && seq > this.seq) {
			this.detail = detail;
			this.seq = seq;
		}
		if (this.id && this.detail) opened.set(this.id, { detail: this.detail, events: this.events, seq: this.seq });
	}
}
