#!/usr/bin/env node
// Setup wizard served on this computer only. Usage: node scripts/launcher.mjs [--port N] [--no-open]
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as core from './launcher/core.mjs';

let port = 0;
let open = true;
const args = process.argv.slice(2);
while (args.length) {
	const arg = args.shift();
	if (arg === '--no-open') open = false;
	else if (arg === '--port' && /^\d{1,5}$/.test(args[0] ?? '') && Number(args[0]) <= 65535) port = Number(args.shift());
	else {
		console.log('Usage: node scripts/launcher.mjs [--port N] [--no-open]');
		process.exit(arg === '--help' ? 0 : 2);
	}
}

const token = randomBytes(24).toString('base64url');
const nonce = randomBytes(16).toString('base64');
const page = readFileSync(new URL('./launcher/index.html', import.meta.url), 'utf8').replaceAll('__NONCE__', nonce);
let origin = '';
let report = null;

const tokenOk = (value = '') => {
	const a = Buffer.from(String(value));
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
};

function start(name, work) {
	if (core.job.busy) throw Object.assign(new Error('Another step is still running'), { status: 409 });
	Object.assign(core.job, { name, busy: true, error: '', lines: [] });
	work().catch((e) => (core.job.error = e.message)).finally(() => (core.job.busy = false));
}

const actions = {
	diagnose: ({ target }) => {
		const checked = target ? core.checkTarget(target) : '';
		start('Diagnostics', async () => { report = null; report = await core.diagnose(checked); });
	},
	local: () => start('Local start', core.startLocal),
	connect: ({ target }) => { const t = core.checkTarget(target); start('Connect', () => core.connectRemote(t)); },
	install: ({ target, confirm }) => {
		const t = core.checkTarget(target);
		if (confirm !== t) throw new Error('Type the destination exactly to confirm the install');
		start('Install', () => core.install(t));
	},
	disconnect: () => {
		if (core.job.busy) throw Object.assign(new Error('Another step is still running'), { status: 409 });
		core.disconnect();
	}
};

async function state() {
	const [local, remote] = await Promise.all([core.isOrch(core.LOCAL), core.isOrch(core.TUNNEL)]);
	const t = core.tunnel;
	return {
		aliases: core.aliases(), job: core.job, report,
		local: local ? `http://127.0.0.1:${core.LOCAL}/?setup=1` : '',
		remote: remote ? `http://127.0.0.1:${core.TUNNEL}/?setup=1${t ? '#ssh=' + encodeURIComponent(t.target) : ''}` : '',
		tunnel: t && { target: t.target, state: remote && !t.retrying ? 'connected' : t.retrying ? 'reconnecting' : 'connecting', error: remote ? '' : t.error }
	};
}

const server = createServer(async (req, res) => {
	const send = (status, body, type = 'application/json') => {
		res.writeHead(status, {
			'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
			'x-content-type-options': 'nosniff',
			'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
		});
		res.end(typeof body === 'string' ? body : JSON.stringify(body));
	};
	try {
		if (req.headers.host !== new URL(origin).host) return send(403, { error: 'Forbidden host' });
		if (req.method === 'GET' && req.url === '/') return send(200, page, 'text/html');
		if (!tokenOk(req.headers['x-launcher-token'])) return send(403, { error: 'Open the launcher from the link printed in the terminal' });
		if (req.method === 'GET' && req.url === '/api/state') return send(200, await state());
		const name = req.url.replace('/api/', '');
		if (req.method !== 'POST' || !Object.hasOwn(actions, name)) return send(404, { error: 'Not found' });
		if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return send(403, { error: 'Forbidden request' });
		let body = '';
		for await (const chunk of req) if ((body += chunk).length > 4096) return send(413, { error: 'Too large' });
		actions[name](JSON.parse(body || '{}') ?? {});
		send(202, {});
	} catch (error) {
		send(error.status ?? 400, { error: error.message });
	}
});

server.on('error', (e) => { console.error(`Launcher could not start: ${e.message}`); process.exit(1); });
server.listen(port, '127.0.0.1', () => {
	origin = `http://127.0.0.1:${server.address().port}`;
	const url = `${origin}/#${token}`;
	console.log(`Orch launcher: ${url}\nKeep this running while you use a tunnel. Ctrl C to quit.`);
	if (open) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' }).on('error', () => {});
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { core.disconnect(); process.exit(0); });
process.on('exit', core.disconnect);
