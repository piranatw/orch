import type { IncomingMessage, ServerResponse } from 'node:http';

export interface Ctx {
	req: IncomingMessage;
	res: ServerResponse;
	params: Record<string, string>;
	query: URLSearchParams;
	/** Parsed JSON body; empty for uploads. */
	body: Record<string, any>;
	raw: Buffer;
}

export interface Route {
	method: string;
	pattern: RegExp;
	keys: string[];
	handler: (ctx: Ctx) => unknown;
	public: boolean;
	terminal: boolean;
}

export const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

export class Router {
	private routes: Route[] = [];

	add(method: string, path: string, handler: Route['handler'], options: { public?: boolean; terminal?: boolean } = {}): void {
		const keys: string[] = [];
		const pattern = new RegExp(
			`^${path.replace(/:(\w+)/g, (_m, key: string) => {
				keys.push(key);
				return '([^/]+)';
			})}$`
		);
		this.routes.push({ method, pattern, keys, handler, public: !!options.public, terminal: !!options.terminal });
	}

	match(method: string, path: string) {
		for (const route of this.routes) {
			if (route.method !== method) continue;
			const found = path.match(route.pattern);
			if (found) {
				const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(found[i + 1])]));
				return { route, params };
			}
		}
		return null;
	}
}

export function readBody(req: IncomingMessage, limit = 30 * 1024 * 1024): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				reject(httpError(413, 'Request is too large'));
				req.destroy();
			} else chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}
