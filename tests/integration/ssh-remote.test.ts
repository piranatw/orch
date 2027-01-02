import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobErrors, pollJob, startJob } from '../../server/jobs/job.ts';
import { discoverAliases } from '../../server/hosts/ssh.ts';
import { codexAdapter } from '../../server/providers/codex.ts';
import { installFixtures } from '../fixtures/install.ts';
import { startServer, until, type TestServer } from '../helpers.ts';
import { startSshd } from '../sshd.ts';

let s: TestServer;
let sshd: Awaited<ReturnType<typeof startSshd>>;
let machineId = '';
let remote = '';

beforeAll(async () => {
	s = await startServer();
	process.env.AW_REMOTE_DIR = join(s.dir, 'remote data');
	sshd = await startSshd(join(s.dir, 'sshd'));
	remote = join(s.dir, 'remote root');
	mkdirSync(remote);
	await s.login(true);
});
afterAll(async () => {
	sshd?.stop();
	await s?.close();
	delete process.env.AW_REMOTE_DIR;
});

describe('SSH machines', () => {
	it('requires the host key to be verified before connecting', async () => {
		const created = await s.api('POST', '/api/machines', {
			name: 'Test host',
			kind: 'ssh',
			role: 'remote',
			host: '127.0.0.1',
			port: sshd.port,
			username: sshd.username,
			identityFile: sshd.identityFile,
			defaultCwd: remote,
			roots: [remote]
		});
		machineId = created.data.id;

		const first = await s.api('POST', `/api/machines/${machineId}/test`);
		expect(first.data.ok).toBe(false);
		expect(first.data.fingerprint).toMatch(/^SHA256:/);
		expect(first.data.mismatch).toBe(false);

		const trusted = await s.api('POST', `/api/machines/${machineId}/trust`, { hostKey: first.data.hostKey });
		expect(trusted.data, sshd.log()).toMatchObject({ ok: true });

		await s.api('POST', `/api/machines/${machineId}/trust`, { hostKey: Buffer.from('a different key').toString('base64') });
		const mismatch = await s.api('POST', `/api/machines/${machineId}/test`);
		expect(mismatch.data).toMatchObject({ ok: false, mismatch: true });
		await s.api('POST', `/api/machines/${machineId}/trust`, { hostKey: first.data.hostKey });
	});

	it('browses and edits over SFTP inside its roots', async () => {
		const q = (path: string) => `/api/files/content?machine=${machineId}&path=${encodeURIComponent(path)}`;
		await s.api('POST', '/api/files/create', { machine: machineId, path: join(remote, 'dir'), type: 'dir' });
		const saved = await s.api('PUT', '/api/files/content', { machine: machineId, path: join(remote, 'dir/r.txt'), content: 'remote text' });
		expect(saved.status, JSON.stringify(saved.data)).toBe(200);
		expect((await s.api('GET', q(join(remote, 'dir/r.txt')))).data.content).toBe('remote text');
		const list = await s.api('GET', `/api/files?machine=${machineId}&path=${encodeURIComponent(remote)}`);
		expect(list.data.map((e: any) => [e.name, e.type])).toEqual([['dir', 'dir']]);

		writeFileSync(join(s.dir, 'outside.txt'), 'private');
		symlinkSync(join(s.dir, 'outside.txt'), join(remote, 'link'));
		expect((await s.api('GET', q(join(remote, 'link')))).status).toBe(403);
		expect((await s.api('GET', q('/etc/hosts'))).status).toBe(403);
	});

	it('transfers between machines only when confirmed', async () => {
		const request = { fromMachine: machineId, fromPath: join(remote, 'dir/r.txt'), toMachine: 'local', toDir: s.root };
		expect((await s.api('POST', '/api/files/transfer', request)).status).toBe(400);
		expect((await s.api('POST', '/api/files/transfer', { ...request, confirm: true })).status).toBe(200);
		expect(readFileSync(join(s.root, 'r.txt'), 'utf8')).toBe('remote text');
	});

	it('runs a detached job remotely without parsing arguments as shell code', async () => {
		const host = s.app.machines.host(machineId);
		const dir = join(await host.dataDir(), 'sessions', 'job-1');
		const hostile = `'; touch ${join(remote, 'injected')}; echo "$(id)" \``;
		await startJob(host, dir, { argv: ['printf', '%s|', hostile, 'two words', 'line\n'], cwd: remote, env: { X: "it's" }, stdin: '' });
		const result = await until(async () => {
			const poll = await pollJob(host, dir, 0);
			return poll.exitCode === null ? null : poll;
		});
		expect(result.exitCode, await jobErrors(host, dir)).toBe(0);
		expect(result.data.toString()).toBe(`${hostile}|two words|line\n|`);
		expect(await host.stat(join(remote, 'injected'))).toBeNull();
	});

	it('reads Codex quota from a remote machine', async () => {
		const quota = await codexAdapter.readQuota!(s.app.machines.host(machineId), installFixtures(s.dir).cliPaths.codex);
		expect(quota.map((q) => [q.name, q.usedPercent])).toEqual([['five hour', 6], ['weekly', 7]]);
	});

	it('keeps a remote terminal running across disconnects and server restarts', async () => {
		const created = await s.api('POST', '/api/terminals', { machineId, cwd: remote });
		expect(created.status, JSON.stringify(created.data)).toBe(200);
		expect(created.data.tmuxName).toBeTruthy();
		const id = created.data.id;
		const send = async (command: string, expected: string, file: string) => {
			const ws = new WebSocket(`${s.url.replace('http', 'ws')}/ws/terminal?session=${id}&cols=100&rows=30`, {
				headers: { origin: s.url, cookie: s.cookie }
			});
			// tmux discards what is typed before its client is on screen.
			await new Promise((resolve, reject) => ws.once('message', resolve).on('error', reject));
			ws.send(JSON.stringify({ type: 'input', data: `${command}\r` }));
			await until(() => {
				try {
					return readFileSync(join(remote, file), 'utf8').trim() === expected;
				} catch {
					return false;
				}
			}, 30_000, file);
			ws.close();
		};
		await send('export AW_MARK=remote; pwd > where.txt', remote, 'where.txt');
		await s.restart();
		await send('echo "$AW_MARK" > again.txt', 'remote', 'again.txt');
		const sessions = await s.api('GET', '/api/sessions?refresh=1');
		expect(sessions.data.find((x: any) => x.id === id).status).toBe('running');
		await s.api('POST', `/api/terminals/${id}/terminate`, {});
	});

	it('reports an unreachable machine as disconnected, not failed', async () => {
		const created = await s.api('POST', '/api/terminals', { machineId, cwd: remote });
		sshd.stop();
		s.app.machines.disconnectAll();
		await until(async () => {
			const sessions = await s.api('GET', '/api/sessions?refresh=1');
			return sessions.data.find((x: any) => x.id === created.data.id).status === 'disconnected';
		});
		const test = await s.api('POST', `/api/machines/${machineId}/test`);
		expect(test.data.ok).toBe(false);
	});
});

describe('SSH aliases', () => {
	it('lists concrete Host entries only', async () => {
		const file = join(s.dir, 'ssh_config');
		writeFileSync(file, 'Host mac ubuntu\n  User a\nHost *\n  ForwardAgent no\nHost !x y?\n');
		expect(await discoverAliases(file)).toEqual(['mac', 'ubuntu']);
	});
});
