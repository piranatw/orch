import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN_WORKFLOWS, role } from '../../server/harness/presets.ts';
import type { Fixtures } from '../fixtures/install.ts';
import { startServer, until, useFixtures, type TestServer } from '../helpers.ts';
import { startSshd } from '../sshd.ts';

let s: TestServer;
let sshd: Awaited<ReturnType<typeof startSshd>>;
let fixtures: Fixtures;
let repo = '';
let clone = '';
let projectId = '';
let remoteId = '';

const git = (dir: string, ...args: string[]) =>
	execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });

beforeAll(async () => {
	s = await startServer();
	process.env.AW_REMOTE_DIR = join(s.dir, 'remote data');
	sshd = await startSshd(join(s.dir, 'sshd'));
	fixtures = await useFixtures(s);
	fixtures.control({});

	repo = join(s.root, 'repo');
	mkdirSync(repo);
	git(repo, 'init', '-q');
	writeFileSync(join(repo, 'README.md'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	clone = join(s.dir, 'remote root', 'clone');
	mkdirSync(join(s.dir, 'remote root'));
	execFileSync('git', ['clone', '-q', repo, clone]);
	// A failing checkout hook must not stop the app's internal worktrees.
	for (const dir of [repo, clone]) {
		writeFileSync(join(dir, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
		git(dir, 'config', 'core.hooksPath', join(dir, '.git', 'hooks'));
	}
	projectId = (await s.api('POST', '/api/projects', { machineId: 'local', path: repo })).data.id;

	remoteId = (
		await s.api('POST', '/api/machines', {
			name: 'Build host',
			kind: 'ssh',
			role: 'remote',
			host: '127.0.0.1',
			port: sshd.port,
			username: sshd.username,
			identityFile: sshd.identityFile,
			defaultCwd: join(s.dir, 'remote root'),
			roots: [join(s.dir, 'remote root')],
			// The "remote" host is this computer reached over SSH, so the fixtures are there too.
			cliPaths: fixtures.cliPaths
		})
	).data.id;
	const first = await s.api('POST', `/api/machines/${remoteId}/test`);
	await s.api('POST', `/api/machines/${remoteId}/trust`, { hostKey: first.data.hostKey });
});
afterAll(async () => {
	sshd?.stop();
	await s?.close();
	delete process.env.AW_REMOTE_DIR;
});

function definition() {
	const d = structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === 'claude-codex-gemini')!.definition);
	d.team.workers = [role('local', 'implementer', 'codex', 'Local'), { ...role('far', 'implementer', 'claude', 'Remote'), machineId: remoteId, cwd: clone }];
	d.policies.checkCommands = ['test -f local.txt -a -f far.txt'];
	return d;
}

const run = async () => {
	const created = await s.api('POST', '/api/runs', { projectId, prompt: 'work on both machines', definition: definition() });
	expect(created.status, JSON.stringify(created.data)).toBe(200);
	return until(async () => {
		const { data } = await s.api('GET', `/api/runs/${created.data.id}`);
		return ['completed', 'failed', 'interrupted'].includes(data.run.status) && data;
	}, 60_000, 'the run');
};

describe('teams across machines', () => {
	it('runs a worker over SSH and brings its changes back for review', async () => {
		const result = await run();
		expect(result.run.status, `${result.run.blocker}\n${sshd.log().slice(-500)}`).toBe('completed');
		expect(result.sessions.find((x: any) => x.roleId === 'far').machineId).toBe(remoteId);
		expect(result.evidence[0].files.sort()).toEqual(['far.txt', 'local.txt']);
		expect(result.evidence[0].checks[0].exitCode).toBe(0);
		// Neither checkout is modified until the reviewed changes are applied.
		expect(existsSync(join(repo, 'far.txt')) || existsSync(join(clone, 'far.txt'))).toBe(false);
		await s.api('POST', `/api/runs/${result.run.id}/apply`, { confirm: true });
		expect(readFileSync(join(repo, 'far.txt'), 'utf8')).toBe('round 0\n');
		await s.api('POST', `/api/runs/${result.run.id}/cleanup`, { confirm: true });
		expect(git(clone, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
		git(repo, 'clean', '-fdq');
	});

	it('refuses a remote clone at a different revision', async () => {
		writeFileSync(join(clone, 'extra.txt'), 'x\n');
		git(clone, 'add', '-A');
		git(clone, 'commit', '-q', '-m', 'diverge');
		const result = await run();
		expect(result.run.status).toBe('failed');
		expect(result.run.blocker).toContain('Base revision differs');
		git(clone, 'reset', '-q', '--hard', 'HEAD~1');
	});
});

describe('git', () => {
	const q = (extra = '') => `machine=local&path=${encodeURIComponent(repo)}${extra}`;

	it('reports status, history, file versions and switches existing branches only', async () => {
		writeFileSync(join(repo, 'README.md'), 'changed\n');
		const status = (await s.api('GET', `/api/git/status?${q()}`)).data;
		expect(status.files).toEqual([{ status: 'M', path: 'README.md' }]);
		expect((await s.api('GET', `/api/git/log?${q()}`)).data.map((c: any) => c.subject)).toEqual(['base']);
		expect((await s.api('GET', `/api/git/diff?${q('&file=README.md')}`)).data).toEqual({ original: 'base\n', modified: 'changed\n' });
		expect((await s.api('GET', `/api/git/diff?${q('&file=../../secret')}`)).status).toBe(403);
		expect((await s.api('POST', '/api/git/switch', { machine: 'local', path: repo, branch: '--force' })).status).toBe(400);
		git(repo, 'branch', 'other');
		// A switch you ask for runs your hooks as usual; remove the deliberately failing one.
		git(repo, 'config', '--unset', 'core.hooksPath');
		execFileSync('rm', [join(repo, '.git', 'hooks', 'post-checkout')]);
		const switched = await s.api('POST', '/api/git/switch', { machine: 'local', path: repo, branch: 'other' });
		expect(switched.data).toMatchObject({ branch: 'other' });
		expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('changed\n');
	});
});
