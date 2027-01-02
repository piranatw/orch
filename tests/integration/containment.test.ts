import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanJob, jobOutOfMemory, pollJob, startJob } from '../../server/jobs/job.ts';
import { defaults } from '../../server/resources/settings.ts';
import { Isolation } from '../../server/resources/isolation.ts';
import { startServer, until, type TestServer } from '../helpers.ts';

// Uses real systemd scopes in a slice of its own with small limits. It creates no load.
const slice = `orch-test${process.pid}.slice`;
const limits = { ...defaults(), memoryHighMb: 200, memoryMaxMb: 256, jobMemoryMaxMb: 128, swapMaxMb: 0, jobMaxProcesses: 64, maxProcesses: 128 };
const check = new Isolation(() => limits, true, slice);
await check.ready();
const possible = check.status.limits && check.status.sandbox;

let s: TestServer;
const jobs: string[] = [];
const start = async (name: string, script: string) => {
	const host = s.app.machines.host('local');
	const dir = join(s.app.config.home, 'sessions', 's-test', `${name}-${process.pid}`);
	jobs.push(dir);
	const pid = await startJob(host, dir, { argv: ['/bin/sh', '-c', script], cwd: s.root, env: {}, stdin: '' });
	return { host, dir, pid };
};
const output = async (name: string, script: string) => {
	const { host, dir } = await start(name, script);
	const done = await until(async () => {
		const poll = await pollJob(host, dir, 0);
		return poll.exitCode === null ? null : poll;
	}, 20_000, name);
	return { ...done, text: done.data.toString(), dir, host };
};

describe.skipIf(!possible)('containment', () => {
	beforeAll(async () => {
		s = await startServer(0, { AW_RESOURCE_GUARD: 'on', AW_WORKER_SLICE: slice });
		s.app.store.setSetting('resources', { ...limits, projects: {} });
	});
	afterAll(async () => {
		for (const dir of jobs) await cleanJob(s.app.machines.host('local'), dir);
		await s?.close();
		execFileSync('systemctl', ['--user', 'stop', slice], { stdio: 'ignore' });
	});

	it('runs a job in its own limited scope, and the server outside of it', async () => {
		const { text } = await output('limits', 'g=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup); echo "$g"; cat "$g/memory.max" "$g/pids.max" "${g%/*}/memory.max" "${g%/*}/memory.high"');
		const [group, memory, pids, shared, soft] = text.trim().split('\n');
		expect(group).toContain(`/${slice}/orch-job-limits-`);
		expect([memory, pids, shared, soft].map(Number)).toEqual([128 * 1048576, 64, 256 * 1048576, 200 * 1048576]);
		expect(readFileSync('/proc/self/cgroup', 'utf8')).not.toContain(slice);
	});

	it('closes the ways out: Docker, the service manager, other cgroups, sudo and unmounting', async () => {
		const { text } = await output('escape', `
			[ -S /run/docker.sock ] && echo docker
			systemd-run --user --scope --quiet true 2>/dev/null && echo systemd-run
			for p in /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/app.slice/cgroup.procs; do (echo $$ >"$p") 2>/dev/null && echo cgroup; done
			sudo -n true 2>/dev/null && echo sudo
			umount /run/docker.sock 2>/dev/null && echo umount
			unshare -Urm umount /run/docker.sock 2>/dev/null && echo nested-umount
			id -u`);
		expect(text.trim()).toBe(String(process.getuid!()));
	});

	it('keeps a process that detaches itself inside, and ends it with the job', async () => {
		const { text, dir, host } = await output('detach', 'setsid sh -c "sleep 300" >/dev/null 2>&1 & sleep 0.3; echo $!; cat /proc/$!/cgroup');
		const pid = Number(text.split('\n')[0]);
		expect(text).toContain(`/${slice}/orch-job-detach-`);
		expect(existsSync(`/proc/${pid}`)).toBe(true);
		await cleanJob(host, dir);
		await until(() => !existsSync(`/proc/${pid}`), 15_000, 'the detached process to end');
	});

	it('starts nothing when isolation is required but not available', async () => {
		const broken = new Isolation(() => ({ ...limits, isolation: 'required' }), true, 'not a slice name');
		await broken.ready();
		await expect(broken.contain(['true'], { name: 'orch-job-x' })).rejects.toThrow(/isolation is required/);
	});

	// A real memory shortage, only ever inside a 128 MB scope. Run it on a spare computer: ORCH_STRESS=1.
	it.runIf(process.env.ORCH_STRESS === '1')('ends a job that exceeds its memory and says why, without touching the server', async () => {
		const { dir, host } = await output('hungry', `${JSON.stringify(process.execPath)} -e 'const a=[];for(;;)a.push(Buffer.alloc(8e6,1))'`);
		expect(await jobOutOfMemory(host, dir)).toBeGreaterThan(0);
		expect((await s.api('GET', '/api/machines')).status).toBe(200);
	});
});
