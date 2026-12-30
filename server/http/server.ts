import { createGzip, gzip } from 'node:zlib';
import { pipeline } from 'node:stream';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { App } from '../app.ts';
import { APP_ROOT } from '../config.ts';
import { redact } from '../security/redact.ts';
import { Live } from './live.ts';
import { readBody, Router } from './router.ts';

const TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ttf': 'font/ttf',
	'.woff2': 'font/woff2'
};

function serveStatic(root: string, path: string, res: ServerResponse, encoding = ''): void {
	const relative = normalize(decodeURIComponent(path)).replace(/^([/\\]|\.\.)+/, '');
	let file = join(root, relative);
	if (!existsSync(file) || !statSync(file).isFile()) file = join(root, 'index.html');
	if (!existsSync(file)) {
		res.writeHead(503, { 'Content-Type': 'text/plain' }).end('The interface is not built. Run: npm run build');
		return;
	}
	const pack = encoding.split(',').some(value => value.trim() === 'gzip') &&
		['.js', '.css', '.svg', '.html'].includes(extname(file)) && statSync(file).size > 2048;
	res.writeHead(200, {
		'Vary': 'Accept-Encoding',
		...(pack ? { 'Content-Encoding': 'gzip' } : {}),
		'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
		'Cache-Control': relative.startsWith('_app/immutable') ? 'public, max-age=31536000, immutable' : 'no-cache'
	});
	const stream = createReadStream(file);
	if (pack) pipeline(stream, createGzip({ level: 4 }), res, () => {});
	else pipeline(stream, res, () => {});
}

function send(res: ServerResponse, status: number, value: unknown): void {
	const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
	const body = JSON.stringify(value ?? null);
	const accepted = String(res.req.headers['accept-encoding'] ?? '').split(',').some((v) => v.trim().split(';')[0] === 'gzip');
	if (!accepted || body.length < 1024) return void res.writeHead(status, headers).end(body);
	gzip(body, { level: 4 }, (error, packed) => {
		if (res.headersSent || res.destroyed) return;
		if (error) res.writeHead(status, headers).end(body);
		else res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip' }).end(packed);
	});
}

export function createHttpServer(app: App, router: Router): Server {
	const { auth } = app;
	const staticRoot = join(APP_ROOT, 'build');

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('X-Frame-Options', 'DENY');
		res.setHeader('Referrer-Policy', 'no-referrer');
		const url = new URL(req.url ?? '/', 'http://localhost');
		const method = req.method ?? 'GET';

		// Agents authenticate with their own bearer token, not a browser cookie.
		if (url.pathname === '/mcp') {
			if (!auth.checkOrigin(req, false)) return send(res, 403, { error: 'Forbidden' });
			return app.mcp(req, res);
		}
		if (!auth.checkOrigin(req, method !== 'GET' && method !== 'HEAD')) {
			return send(res, 403, { error: 'Request origin is not allowed' });
		}
		if (!url.pathname.startsWith('/api/')) return serveStatic(staticRoot, url.pathname, res, req.headers['accept-encoding']);

		if (auth.fromOtherSite(req)) return send(res, 403, { error: 'Request origin is not allowed' });

		const match = router.match(method, url.pathname);
		if (!match) return send(res, 404, { error: 'Not found' });
		const { route, params } = match;
		if (!route.public && !auth.isAuthenticated(req)) return send(res, 401, { error: 'Sign in required' });
		if (route.terminal && !auth.terminalUnlocked(req)) {
			return send(res, 423, { error: 'Unlock terminals first' });
		}

		const raw = method === 'GET' ? Buffer.alloc(0) : await readBody(req);
		let body: Record<string, any> = {};
		if (raw.length && (req.headers['content-type'] ?? '').includes('application/json')) {
			try {
				body = JSON.parse(raw.toString());
			} catch {
				return send(res, 400, { error: 'Invalid JSON' });
			}
		}
		const result = await route.handler({ req, res, params, query: url.searchParams, body, raw });
		if (!res.headersSent) send(res, 200, result);
	}

	const server = createServer((req, res) => {
		handle(req, res).catch((error: Error & { status?: number; code?: string; problems?: unknown }) => {
			const status = error.status ?? (error.code === 'ENOENT' ? 404 : error.code === 'EACCES' ? 403 : 500);
			if (status === 500) app.log(error.stack ?? error.message);
			if (!res.headersSent) send(res, status, { error: redact(error.message), problems: error.problems });
			else res.end();
		});
	});

	// Updates repeat most of the previous one, which compresses very well.
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 4 } } });
	const live = new Live(app, router);

	server.on('upgrade', (req, socket, head) => {
		const url = new URL(req.url ?? '/', 'http://localhost');
		const reject = (status: string) => {
			socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
			socket.destroy();
		};
		if (!auth.checkOrigin(req, true)) return reject('403 Forbidden');
		if (!auth.isAuthenticated(req)) return reject('401 Unauthorized');
		if (url.pathname === '/ws') {
			return sockets.handleUpgrade(req, socket, head, (ws) => live.connect(ws, req));
		}
		if (url.pathname === '/ws/terminal') {
			if (!auth.terminalUnlocked(req)) return reject('423 Locked');
			return sockets.handleUpgrade(req, socket, head, (ws) => void terminal(ws, url.searchParams));
		}
		reject('404 Not Found');
	});

	async function terminal(ws: WebSocket, query: URLSearchParams): Promise<void> {
		const size = (name: string, fallback: number) => Math.min(500, Math.max(2, Number(query.get(name)) || fallback));
		const pending: string[] = [];
		let attachment: Awaited<ReturnType<App['terminals']['attach']>> | null = null;
		let closed = false;
		const apply = (raw: string) => {
			try {
				const message = JSON.parse(raw) as { type: string; data?: string; cols?: number; rows?: number };
				if (message.type === 'input' && typeof message.data === 'string') attachment!.write(message.data);
				if (message.type === 'resize' && message.cols && message.rows) attachment!.resize(message.cols, message.rows);
			} catch {
				// A malformed frame is ignored.
			}
		};
		ws.on('message', (data) => (attachment ? apply(data.toString()) : pending.push(data.toString())));
		// Closing the browser only detaches; the worker keeps running.
		ws.on('close', () => {
			closed = true;
			attachment?.detach();
		});
		try {
			const opened = await app.terminals.attach(query.get('session') ?? '', size('cols', 100), size('rows', 30));
			if (closed) return opened.detach();
			opened.onData((data) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: 'data', data })));
			opened.onExit(() => {
				if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'exit' }));
				ws.close();
			});
			attachment = opened;
			pending.splice(0).forEach(apply);
		} catch (error) {
			ws.send(JSON.stringify({ type: 'error', message: redact((error as Error).message) }));
			ws.close();
		}
	}

	server.on('close', () => {
		live.close();
		sockets.clients.forEach((c) => c.terminate());
	});
	return server;
}
