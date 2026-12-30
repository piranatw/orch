// Local and SSH operations of the launcher. Remote scripts are constants: user input only ever
// reaches ssh as one validated destination argument.
import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { get } from 'node:http';
import { connect as dial } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const LOCAL = 4317;
export const TUNNEL = 4318;
const TARGET = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const SSH = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=10', 'ForwardAgent=no',
	'ForwardX11=no', 'ControlMaster=no', 'ControlPath=none'].flatMap((o) => ['-o', o]);
// What a fresh install needs; anything else here (docs, .env, local data) is never sent.
const SOURCES = ['package.json', 'package-lock.json', 'server', 'shared', 'src', 'static', 'scripts', 'svelte.config.js',
	'vite.config.ts', 'tsconfig.json', 'tsconfig.server.json', 'components.json', 'drizzle.config.ts', 'README.md'];

export const job = { name: '', busy: false, error: '', lines: [] };
const log = (text) => {
	job.lines.push(...String(text).split('\n').filter((l) => l.trim()));
	job.lines.splice(0, job.lines.length - 200);
};

export function checkTarget(value) {
	if (typeof value !== 'string' || !TARGET.test(value)) throw new Error('Enter an SSH alias or user@host (letters, digits, . _ - only)');
	return value;
}

export function aliases() {
	try {
		const text = readFileSync(join(homedir(), '.ssh', 'config'), 'utf8');
		const names = [...text.matchAll(/^[ \t]*Host[ \t=]+(.+)$/gim)].flatMap((m) => m[1].trim().split(/\s+/));
		return [...new Set(names.filter((n) => TARGET.test(n)))];
	} catch {
		return [];
	}
}

/** True only if the port answers like Orch does. */
export const isOrch = (port) => new Promise((done) => {
	const req = get({ host: '127.0.0.1', port, path: '/api/auth/me', timeout: 4000 }, (res) => {
		let body = '';
		res.on('data', (d) => (body += d).length > 4096 && req.destroy());
		res.on('end', () => {
			try { done(typeof JSON.parse(body).tokenRequired === 'boolean'); } catch { done(false); }
		});
		res.on('error', () => done(false));
	});
	req.on('timeout', () => req.destroy());
	req.on('error', () => done(false));
	req.on('close', () => setImmediate(done, false));
});

const busyPort = (port) => new Promise((done) => {
	const socket = dial({ host: '127.0.0.1', port });
	socket.on('connect', () => { socket.destroy(); done(true); });
	socket.on('error', () => done(false));
});

function run(command, args, { input = '', timeout = 60_000, quiet = false } = {}) {
	return new Promise((done, fail) => {
		const child = spawn(command, args, { timeout });
		let out = '';
		let err = '';
		child.stdout.on('data', (d) => { out = (out + d).slice(-20000); if (!quiet) log(d); });
		child.stderr.on('data', (d) => { err = (err + d).slice(-4000); if (!quiet) log(d); });
		child.on('error', fail);
		child.stdin.on('error', () => {});
		child.stdin.end(input);
		child.on('close', (code) => {
			if (code === 0) return done(out);
			const hint = /host key verification failed|authenticity of host/i.test(err)
				? `The host key is not trusted yet. Run "ssh <target>" once in a terminal and verify the fingerprint.`
				: /permission denied/i.test(err) ? 'SSH sign-in failed. Set up a key (or load it with ssh-add); passwords are not supported.' : '';
			// The interactive remote shell warns about job control; that is never the cause.
			const real = err.split('\n').filter((l) => !/job control|terminal process group/.test(l)).join('\n').trim();
			fail(new Error(hint || (real || out.trim()).split('\n').slice(-3).join(' ') || `${command} failed or timed out`));
		});
	});
}

const remote = (target, script, options) =>
	run('ssh', [...SSH, '-o', 'ClearAllForwardings=yes', '--', target, 'exec bash -lic "bash -s"'], { ...options, input: script });

const PROBE = `
d="$HOME/orch"
echo "ORCH:os=$(uname -s)"
echo "ORCH:node=$(node -p process.versions.node 2>/dev/null)"
for c in npm git make g++ python3 tar ss tmux; do command -v $c >/dev/null && echo "ORCH:$c=yes" || echo "ORCH:$c=no"; done
if [ -f "$d/.launcher-incomplete" ]; then s=incomplete
elif [ -f "$d/build/index.html" ] && [ -f "$d/server/main.ts" ]; then s=ready
elif [ -e "$d" ] || [ -L "$d" ]; then s=other
else s=none; fi
echo "ORCH:install=$s"
l=$(ss -ltnpH "sport = :4317" 2>/dev/null)
pid=$(echo "$l" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p' | head -n 1)
if [ -z "$l" ]; then p=free; elif [ -n "$pid" ] && grep -qa server/main.ts "/proc/$pid/cmdline"; then p=orch; else p=other; fi
echo "ORCH:port=$p"
`;

const START = `
cd "$HOME/orch" || exit 1
d="$HOME/.agent-workspace"; mkdir -p "$d/logs"; chmod 700 "$d"
AW_HOST=127.0.0.1 AW_PORT=4317 AW_ROOTS="$HOME" setsid nohup node scripts/start.mjs >>"$d/logs/server.log" 2>&1 </dev/null &
pid=$!
for _ in $(seq 1 60); do
	sleep 0.5
	kill -0 "$pid" 2>/dev/null || break
	[ -n "$(ss -ltnH "sport = :4317")" ] && { echo Started; exit 0; }
done
echo "Orch did not start:"; tail -n 20 "$d/logs/server.log"; exit 1
`;

async function probe(target) {
	const out = await remote(target, PROBE, { quiet: true });
	return Object.fromEntries([...out.matchAll(/^ORCH:([\w+]+)=(.*)$/gm)].map((m) => [m[1], m[2].trim()]));
}

const check = (name, ok, hint = '', optional = false) => ({ name, ok: Boolean(ok), hint: ok ? '' : hint, optional });
const has = (command) => (process.env.PATH || '').split(delimiter).some((dir) => {
	try { accessSync(join(dir, command), constants.X_OK); return true; } catch { return false; }
});
const newNode = (version) => Number(String(version).split('.')[0]) >= 22;

const remoteChecks = (r) => [
	check('Linux', r.os === 'Linux', 'Fresh install supports Linux only'),
	check('Node 22+', newNode(r.node), 'Install Node 22 or newer on the server'),
	...['npm', 'git', 'make', 'g++', 'python3', 'tar', 'ss'].map((c) => check(c, r[c] === 'yes', 'Ubuntu: apt install git build-essential python3 iproute2')),
	check('tmux', r.tmux === 'yes', 'Recommended for persistent terminals', true)
];

export async function diagnose(target) {
	log('Checking this computer');
	const report = {
		local: [
			check('Node 22+', newNode(process.versions.node), 'Install Node 22 or newer'),
			...['npm', 'git', 'ssh', 'tar'].map((c) => check(c, has(c), `Install ${c}`)),
			check('App dependencies', existsSync(join(ROOT, 'node_modules')), 'For local use, run: npm install', true),
			check('Tailscale CLI', has('tailscale'), 'Only needed for Tailscale; the menu-bar app is enough', true)
		]
	};
	if (target) {
		log(`Checking ${target}`);
		const r = await probe(target);
		report.remote = remoteChecks(r);
		report.summary = `Orch on ${target}: install ${r.install}, port 4317 ${r.port}`;
	}
	return report;
}

export async function startLocal() {
	if (await isOrch(LOCAL)) return log('Orch is already running on this computer');
	if (await busyPort(LOCAL)) throw new Error(`Port ${LOCAL} is used by another program`);
	if (!existsSync(join(ROOT, 'node_modules'))) throw new Error(`Run "npm install" in ${ROOT} first`);
	const logs = join(resolve(process.env.AW_HOME || join(homedir(), '.agent-workspace')), 'logs');
	mkdirSync(logs, { recursive: true, mode: 0o700 });
	const file = join(logs, 'server.log');
	const fd = openSync(file, 'a', 0o600);
	log('Starting Orch (the first build can take a few minutes)');
	// Detached so closing the launcher does not stop running agents.
	const child = spawn(process.execPath, ['scripts/start.mjs'], {
		cwd: ROOT, detached: true, stdio: ['ignore', fd, fd],
		env: { ...process.env, AW_HOST: '127.0.0.1', AW_PORT: String(LOCAL) }
	});
	closeSync(fd);
	let exited = false;
	child.on('exit', () => (exited = true)).on('error', () => (exited = true));
	child.unref();
	for (let i = 0; i < 600 && !exited; i++) {
		if (await isOrch(LOCAL)) return log('Orch is running');
		await sleep(500);
	}
	throw new Error(`Orch did not start. See ${file}`);
}

export let tunnel = null;

export function disconnect() {
	const old = tunnel;
	tunnel = null;
	if (!old) return;
	clearTimeout(old.timer);
	old.child?.kill();
}

function openTunnel(target) {
	disconnect();
	const t = (tunnel = { target, delay: 5, error: '' });
	const go = () => {
		const began = Date.now();
		let ended = false;
		t.retrying = false;
		t.child = spawn('ssh', ['-N', ...SSH, '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
			'-o', 'ServerAliveCountMax=2', '-L', `127.0.0.1:${TUNNEL}:127.0.0.1:${LOCAL}`, '--', target],
		{ stdio: ['ignore', 'ignore', 'pipe'] });
		t.child.stderr.on('data', (d) => (t.error = String(d).trim().slice(-300)));
		const retry = () => {
			if (ended || tunnel !== t) return;
			ended = true;
			// Back off while unreachable; start over after a connection that lasted.
			if (Date.now() - began > 60_000) t.delay = 5;
			t.retrying = true;
			t.timer = setTimeout(go, t.delay * 1000);
			t.delay = Math.min(t.delay * 2, 60);
		};
		t.child.on('error', retry);
		t.child.on('exit', retry);
	};
	go();
}

export async function connectRemote(target) {
	if (await isOrch(TUNNEL)) {
		if (!tunnel) return log(`Orch already answers on port ${TUNNEL} through a tunnel this launcher did not open. It may lead to another computer. Using it as is.`);
		if (tunnel.target === target) return log('Already connected');
	}
	disconnect();
	// A tunnel that was just closed needs a moment to release the port.
	for (let i = 0; i < 20 && (await busyPort(TUNNEL)); i++) await sleep(100);
	if (await busyPort(TUNNEL)) throw new Error(`Port ${TUNNEL} is used by another program or a broken tunnel. Close it and retry.`);
	log(`Checking ${target}`);
	const r = await probe(target);
	if (r.port === 'other') throw new Error('Port 4317 on the server is used by another program or account');
	if (r.port === 'free') {
		if (r.install !== 'ready') throw new Error(`No ready install at ~/orch (${r.install}). Use "Install on server", or start your existing Orch there and connect again.`);
		log('Starting Orch on the server');
		await remote(target, START);
	}
	openTunnel(target);
	for (let i = 0; i < 30; i++) {
		if (await isOrch(TUNNEL)) return log('Connected. Keep this launcher running to keep the tunnel open.');
		await sleep(500);
	}
	throw new Error(`The tunnel is not answering yet and will keep retrying. ${tunnel?.error ?? ''}`);
}

function upload(target) {
	return new Promise((done, fail) => {
		const tar = spawn('tar', ['-czf', '-', '-C', ROOT, ...SOURCES.filter((f) => existsSync(join(ROOT, f)))],
			{ stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, COPYFILE_DISABLE: '1' }, timeout: 600_000 });
		const ssh = spawn('ssh', [...SSH, '-o', 'ClearAllForwardings=yes', '--', target,
			'test -f orch/.launcher-incomplete && tar -xzf - -C orch'], { stdio: ['pipe', 'ignore', 'pipe'], timeout: 600_000 });
		ssh.stderr.on('data', log);
		ssh.stdin.on('error', () => tar.kill());
		tar.stdout.pipe(ssh.stdin);
		const closed = (child) => new Promise((ok) => child.on('close', ok).on('error', (e) => { fail(e); ssh.kill(); tar.kill(); }));
		Promise.all([closed(tar), closed(ssh)]).then(([a, b]) => (a === 0 && b === 0 ? done() : fail(new Error('Copying the source failed'))));
	});
}

export async function install(target) {
	log(`Checking ${target}`);
	const r = await probe(target);
	const missing = remoteChecks(r).filter((c) => !c.ok && !c.optional);
	if (missing.length) throw new Error(`Missing on the server: ${missing.map((c) => c.name).join(', ')}`);
	if (r.install !== 'none' && r.install !== 'incomplete') throw new Error('~/orch already exists on the server; it will not be overwritten');
	// mkdir fails if the folder appeared meanwhile. The marker allows retrying only our own partial install.
	await remote(target, 'set -e\ncd "$HOME"\n[ -f orch/.launcher-incomplete ] || { mkdir orch; touch orch/.launcher-incomplete; }\n');
	log('Copying source');
	await upload(target);
	log('Installing and building on the server (several minutes)');
	await remote(target, 'set -e\ncd "$HOME/orch"\nnpm install </dev/null\nnpm run build </dev/null\nrm .launcher-incomplete\n', { timeout: 1_200_000 });
	log('Installed in ~/orch. Choose Connect.');
}
