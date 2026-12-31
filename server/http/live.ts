// Live updates: the changed data itself is sent, so a browser far away does not have to ask for it.

import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import type { App } from '../app.ts';
import type { Change } from '../store.ts';
import type { Router } from './router.ts';

type Topic = Change['topic'];

/** The list each topic changes. Read through the ordinary routes, so both always agree. */
const LISTS: Partial<Record<Topic, string>> = {
	machine: '/api/machines',
	project: '/api/projects?includeArchived=1',
	run: '/api/runs',
	draft: '/api/drafts',
	session: '/api/sessions',
	permission: '/api/permissions',
	workflow: '/api/workflows',
	skill: '/api/skills'
};
/** Topics that can change what an open task shows. */
const TASK_TOPICS: Topic[] = ['run', 'session', 'event', 'permission', 'usage'];
const BATCH_MS = 100;
/** A connection this far behind gets the newest state later instead of every step now. */
const MAX_BUFFERED = 1024 * 1024;
export const EVENT_PAGE = 2000;

// Starts at the clock so that numbers also grow across restarts.
let last = Date.now() * 1000;
/** Taken just before reading: of two answers, the higher number is the newer one. */
export const nextSeq = () => ++last;

interface Client {
	ws: WebSocket;
	req: IncomingMessage;
	owed: Set<Topic>;
	sent: Map<string, string>;
	watch: { run: string; after: number } | null;
}

export interface RunView {
	seq: number;
	detail: unknown;
	events: { id: number }[];
}

export class Live {
	private started = nextSeq();
	private changed = new Map<Topic, number>();
	private clients = new Set<Client>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stop: () => void;

	constructor(
		private app: App,
		private router: Router
	) {
		this.stop = app.store.bus.subscribe((change) => {
			this.changed.set(change.topic, nextSeq());
			for (const client of this.clients) client.owed.add(change.topic);
			this.schedule();
		});
		router.add('GET', '/api/snapshot', () => this.lists(Object.keys(LISTS) as Topic[]));
	}

	close(): void {
		this.stop();
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.clients.clear();
	}

	connect(ws: WebSocket, req: IncomingMessage): void {
		const client: Client = { ws, req, owed: new Set(), sent: new Map(), watch: null };
		this.clients.add(client);
		ws.on('close', () => this.clients.delete(client));
		ws.on('message', (raw) => {
			try {
				const message = JSON.parse(raw.toString()) as { type?: string; run?: unknown; after?: unknown };
				if (message.type === 'sync') {
					// Cover changes between the initial HTTP snapshot and socket open.
					const after = Number(message.after);
					for (const topic of Object.keys(LISTS) as Topic[]) {
						if (!Number.isSafeInteger(after) || after < this.started || after > last || (this.changed.get(topic) ?? 0) > after)
							client.owed.add(topic);
					}
					if (client.owed.size) this.schedule();
					return;
				}
				if (message.type !== 'watch') return;
				client.sent.delete('detail');
				client.watch = typeof message.run === 'string' ? { run: message.run, after: Number(message.after) || 0 } : null;
				if (!client.watch) return;
				// Whatever happened before the watch began is sent once.
				client.owed.add('event');
				this.schedule();
			} catch {
				// A malformed frame is ignored.
			}
		});
	}

	private read(path: string): unknown {
		const url = new URL(path, 'http://localhost');
		const match = this.router.match('GET', url.pathname)!;
		return match.route.handler({ params: match.params, query: url.searchParams, body: {}, raw: Buffer.alloc(0) } as never);
	}

	private async lists(topics: Topic[]) {
		const seq = nextSeq();
		const wanted = topics.filter((topic) => LISTS[topic]);
		const values = await Promise.all(wanted.map((topic) => this.read(LISTS[topic]!)));
		return { seq, data: Object.fromEntries(wanted.map((topic, i) => [topic, values[i]])) as Partial<Record<Topic, unknown>> };
	}

	private schedule(ms = BATCH_MS): void {
		this.timer ??= setTimeout(() => {
			this.timer = null;
			void this.flush().catch((error: Error) => this.app.log(error.stack ?? error.message));
		}, ms);
	}

	private async flush(): Promise<void> {
		const ready: { client: Client; topics: Topic[] }[] = [];
		for (const client of this.clients) {
			if (!client.owed.size || client.ws.readyState !== WebSocket.OPEN) continue;
			// Signing out, or an expired sign-in, ends the updates as well.
			if (!this.app.auth.isAuthenticated(client.req)) {
				client.ws.close();
				continue;
			}
			if (client.ws.bufferedAmount > MAX_BUFFERED) {
				this.schedule(500);
				continue;
			}
			ready.push({ client, topics: [...client.owed] });
			client.owed.clear();
		}
		if (!ready.length) return;
		const { seq, data } = await this.lists([...new Set(ready.flatMap((r) => r.topics))]);
		const json = new Map(Object.entries(data).map(([topic, value]) => [topic, JSON.stringify(value)]));
		for (const { client, topics } of ready) {
			const changed = topics.filter((topic) => json.has(topic) && client.sent.get(topic) !== json.get(topic));
			for (const topic of changed) client.sent.set(topic, json.get(topic)!);
			const task = client.watch && topics.some((topic) => TASK_TOPICS.includes(topic)) ? await this.task(client) : null;
			if (client.ws.readyState !== WebSocket.OPEN) continue;
			const parts = changed.map((topic) => `${JSON.stringify(topic)}:${json.get(topic)}`);
			client.ws.send(`{"seq":${seq},"topics":${JSON.stringify(topics)},"data":{${parts.join(',')}},"task":${task ?? 'null'}}`);
		}
	}

	/** The watched task: new events, and its state when that differs from what was sent before. */
	private async task(client: Client): Promise<string | null> {
		const { run, after } = client.watch!;
		let view: RunView;
		try {
			view = (await this.read(`/api/runs/${encodeURIComponent(run)}/view?after=${after}`)) as RunView;
		} catch {
			return null;
		}
		// Another task was opened meanwhile.
		if (client.watch?.run !== run || client.watch.after !== after) return null;
		const detail = JSON.stringify(view.detail);
		const same = client.sent.get('detail') === detail;
		client.sent.set('detail', detail);
		client.watch.after = view.events.at(-1)?.id ?? after;
		if (view.events.length >= EVENT_PAGE) {
			client.owed.add('event');
			this.schedule();
		}
		return `{"run":${JSON.stringify(run)},"seq":${view.seq},"from":${after},"events":${JSON.stringify(view.events)},"detail":${same ? 'null' : detail}}`;
	}
}
