// Email notifications, with a fake transport: nothing is ever sent.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../server/app.ts';
import { loadConfig } from '../../server/config.ts';
import { BUILTIN_WORKFLOWS } from '../../server/harness/presets.ts';
import { sendmail, type Mail } from '../../server/notifications/service.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { until, useFixtures, type TestServer } from '../helpers.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aw-mail-')));
const root = join(dir, 'root');
const sent: Mail[] = [];
let running: ReturnType<typeof createApp>;
let url = '';
let fixtures: Fixtures;
let count = 0;

async function start() {
	const config = loadConfig({ AW_HOME: join(dir, 'home'), AW_ROOTS: root, AW_PORT: '0', AW_RESOURCE_GUARD: 'off' });
	running = createApp(config, { mail: async (mail) => void sent.push(mail) });
	await new Promise<void>((r) => running.server.listen(0, '127.0.0.1', () => r()));
	url = `http://127.0.0.1:${(running.server.address() as AddressInfo).port}`;
}

async function api(method: string, path: string, body?: unknown) {
	const response = await fetch(url + path, {
		method,
		headers: { origin: url, 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, data: (await response.json()) as any };
}

beforeAll(async () => {
	mkdirSync(root);
	process.env.AW_TMUX_SOCKET = `aw-mail-${process.pid}`;
	await start();
	fixtures = await useFixtures({ dir, api, login: async () => {} } as unknown as TestServer);
});
afterAll(async () => {
	await running.close();
	rmSync(dir, { recursive: true, force: true });
});

async function launch(control: Record<string, unknown> = {}, permission?: 'plan') {
	fixtures.control(control);
	const path = join(root, `p${++count}`);
	mkdirSync(path);
	const project = (await api('POST', '/api/projects', { machineId: 'local', path })).data;
	const definition = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'solo-claude')!.definition);
	if (permission) definition.team.orchestrator.permission = permission;
	return (await api('POST', '/api/runs', { projectId: project.id, prompt: 'SECRET-PROMPT', definition })).data.id as string;
}
const reaches = (id: string, status: string) =>
	until(async () => (await api('GET', `/api/runs/${id}`)).data.run.status === status, 45_000, status);
const subjects = () => sent.map((m) => m.subject);

describe('email notifications', () => {
	it('is off by default and accepts exactly one address', async () => {
		expect((await api('GET', '/api/notifications')).data).toEqual({ enabled: false, email: '', configured: true });
		for (const email of ['', 'nope', 'a@b.com, c@d.com', 'a@b.com\nBcc: c@d.com', 'A <a@b.com>']) {
			expect((await api('PUT', '/api/notifications', { email })).status, email).toBe(400);
		}
		await reaches(await launch(), 'completed');
		expect(sent).toEqual([]);
	}, 60_000);

	it('reports a finished task once, without its contents, and nothing from the past', async () => {
		expect((await api('PUT', '/api/notifications', { email: 'owner@example.com' })).data.enabled).toBe(true);
		const id = await launch();
		await reaches(id, 'completed');
		running.app.store.bus.publish({ topic: 'event', id, runId: id });
		await reaches(await launch({ fail: ['solo'] }), 'failed');
		expect(subjects()).toEqual(['Orch: A task completed', 'Orch: A task failed']);
		expect(sent[0].to).toBe('owner@example.com');
		expect(JSON.stringify(sent)).not.toMatch(/SECRET|aw-mail-/);
	}, 90_000);

	it('reports a permission request of the solo agent but not of a worker', async () => {
		sent.length = 0;
		const id = await launch({ delayMs: { solo: 4000 } });
		await until(() => fixtures.invocations().some((c) => c.stage === 'solo'), 20_000, 'the turn');
		await until(async () => (await api('GET', `/api/runs/${id}`)).data.sessions[0].status === 'running', 20_000, 'running');
		const { store, engine } = running.app;
		const lead = store.session((await api('GET', `/api/runs/${id}`)).data.sessions[0].id)!;
		const { id: _id, createdAt: _at, mcpTokenHash: _hash, ...copy } = lead;
		const worker = store.createSession({ ...copy, roleId: 'some-worker', roleKind: 'implementer' });
		void engine.requestPermission(worker, 'Bash', { command: 'SECRET' });
		void engine.requestPermission(lead, 'Bash', { command: 'SECRET' });
		await until(() => sent.length, 5_000, 'the email');
		expect(subjects()).toEqual(['Orch: A task needs your permission']);
		await reaches(id, 'completed');
		expect(subjects()).toEqual(['Orch: A task needs your permission', 'Orch: A task completed']);
	}, 60_000);

	it('reports a waiting plan once, also after a restart', async () => {
		sent.length = 0;
		const id = await launch({}, 'plan');
		await reaches(id, 'waiting_input');
		await until(() => sent.length, 5_000, 'the email');
		await running.close();
		await start();
		running.app.store.bus.publish({ topic: 'run', id, runId: id });
		expect((await api('GET', '/api/notifications')).data.email).toBe('owner@example.com');
		expect(subjects()).toEqual(['Orch: A plan is waiting for your approval']);
	}, 60_000);

	it('forgets the address and stops at once', async () => {
		sent.length = 0;
		expect((await api('DELETE', '/api/notifications')).data).toMatchObject({ enabled: false, email: '' });
		await reaches(await launch(), 'completed');
		expect(sent).toEqual([]);
	}, 60_000);

	it('runs only an absolute sendmail, with fixed arguments', async () => {
		expect(sendmail({ ORCH_SENDMAIL: 'sendmail' })).toBeNull();
		expect(sendmail({ ORCH_SENDMAIL: join(dir, 'missing') })).toBeNull();
		const program = join(dir, 'fake-sendmail');
		const output = join(dir, 'mail.txt');
		writeFileSync(program, `#!/bin/sh\necho "$@" > '${output}'\ncat >> '${output}'\n`);
		chmodSync(program, 0o755);
		await sendmail({ ORCH_SENDMAIL: program })!({ to: 'owner@example.com', subject: 'S', text: 'Body' }, new AbortController().signal);
		expect(existsSync(output) && readFileSync(output, 'utf8')).toMatch(/^-t -i\nTo: owner@example\.com\nSubject: S\n[\s\S]*\n\nBody\n$/);
	});
});
