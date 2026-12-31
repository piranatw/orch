// Live updates carry the changed data, only to signed-in browsers.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startServer, until, type TestServer } from '../helpers.ts';

let s: TestServer;
let messages: any[] = [];
let socket: WebSocket;
const id = 'run-live';

beforeAll(async () => {
	s = await startServer(0, { AW_ALLOWED_HOSTS: 'orch.test' });
	await s.login();
	socket = new WebSocket(`${s.url.replace('http', 'ws')}/ws`, { headers: { origin: s.url, cookie: s.cookie } });
	socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
	await new Promise((r) => socket.on('open', r));
});
afterAll(async () => {
	socket.close();
	await s.close();
});

const note = (text: string) => s.app.store.addEvent({ runId: id, sessionId: null, type: 'system', payload: { message: text } });
const texts = () => messages.flatMap((m) => m.task?.events ?? []).map((e: any) => e.payload.message);

it('answers the first screen in one compressed request', async () => {
	const response = await fetch(`${s.url}/api/snapshot`, { headers: { cookie: s.cookie, 'accept-encoding': 'gzip' } });
	expect(response.headers.get('content-encoding')).toBe('gzip');
	const { seq, data } = await response.json();
	expect(seq).toBeGreaterThan(0);
	expect(data.workflow).toEqual((await s.api('GET', '/api/workflows')).data);
	expect(Object.keys(data).sort()).toEqual(['draft', 'machine', 'permission', 'project', 'run', 'session', 'skill', 'workflow']);
});

it('sends the changed list itself', async () => {
	const before = (await s.api('GET', '/api/snapshot')).data.seq;
	const draft = { id: 'draft-live', projectId: null, prompt: 'Pushed', attachments: [], execution: 'solo', workflowId: null, lead: null, leadMode: 'edit', afterPlan: 'edit', workspace: 'worktree', modes: {}, custom: null, policies: null };
	const saved = await s.api('PUT', '/api/drafts/draft-live', draft);
	expect(saved.status, JSON.stringify(saved.data)).toBe(200);
	const update = await until(() => messages.find((m) => m.data.draft));
	expect(update.data.draft[0].prompt).toBe('Pushed');
	expect(Object.keys(update.data)).toEqual(['draft']);
	// A newly connected tab catches up without another full snapshot.
	const tab = new WebSocket(s.url.replace('http', 'ws') + '/ws', { headers: { origin: s.url, cookie: s.cookie } });
	try {
		const synced = new Promise<any>((resolve, reject) => {
			tab.once('error', reject);
			tab.once('message', (raw) => resolve(JSON.parse(raw.toString())));
			tab.once('open', () => tab.send(JSON.stringify({ type: 'sync', after: before })));
		});
		expect((await synced).data).toEqual(update.data);
	} finally {
		tab.close();
	}
});

it('follows one task from the last event the browser has, without repeating any', async () => {
	const project = (await s.api('POST', '/api/projects', { machineId: 'local', path: s.root })).data;
	const definition = (await s.api('GET', '/api/workflows')).data[0].definition;
	const { runs } = await import('../../server/db/schema.ts');
	const now = Date.now();
	s.app.store.db.insert(runs).values({ id, projectId: project.id, prompt: 'x', title: 'x', attachments: [], round: 0, workspaceState: {}, definition, status: 'completed', stage: 'done', createdAt: now, updatedAt: now } as never).run();
	note('one');
	const [first] = s.app.store.events({ runId: id });
	note('two');
	messages = [];
	socket.send(JSON.stringify({ type: 'watch', run: id, after: first.id }));
	await until(() => texts().includes('two'));
	note('three');
	await until(() => texts().includes('three'));
	expect(texts()).toEqual(['two', 'three']);
	// The unchanged state of the task is not sent again.
	expect(messages.filter((m) => m.task?.detail)).toHaveLength(1);
});

it('stops when you sign out', async () => {
	const closed = new Promise((r) => socket.on('close', r));
	messages = [];
	await s.api('POST', '/api/auth/logout');
	note('secret');
	await closed;
	expect(texts()).toEqual([]);
});
