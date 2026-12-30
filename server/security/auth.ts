import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from '../config.ts';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const SESSION_MS = 7 * 24 * 3600_000;
const TERMINAL_MS = 8 * 3600_000;
const COOKIE = 'aw_session';

interface WebSession {
	expires: number;
	/** Terminals are unlocked separately because a shell has the OS account's full rights. */
	terminalUntil: number;
}

function safeEqual(a: string, b: string): boolean {
	return timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

export class Auth {
	private sessions = new Map<string, WebSession>();
	private failures: number[] = [];

	constructor(private config: Config) {}

	/** Rejects unexpected Host headers (DNS rebinding) and cross-site requests. */
	checkOrigin(req: IncomingMessage, requireOrigin: boolean): boolean {
		const host = req.headers.host ?? '';
		const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
		const allowed = ['localhost', '127.0.0.1', '::1', this.config.host, ...this.config.allowedHosts];
		if (!allowed.includes(hostname)) return false;
		const origin = req.headers.origin;
		if (!origin) return !requireOrigin;
		try {
			return new URL(origin).host === host;
		} catch {
			return false;
		}
	}

	/** Browsers label requests made by other sites, including ones that carry no Origin header. */
	fromOtherSite(req: IncomingMessage): boolean {
		const site = req.headers['sec-fetch-site'];
		return site !== undefined && site !== 'same-origin' && site !== 'none';
	}

	get tokenRequired(): boolean {
		return this.config.accessToken !== null;
	}

	private cookieValue(req: IncomingMessage): string | null {
		const match = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
		return match ? match[1] : null;
	}

	private current(req: IncomingMessage): WebSession | null {
		const value = this.cookieValue(req);
		if (!value) return null;
		const session = this.sessions.get(sha256(value));
		if (!session || session.expires < Date.now()) return null;
		return session;
	}

	isAuthenticated(req: IncomingMessage): boolean {
		return !this.tokenRequired || this.current(req) !== null;
	}

	terminalUnlocked(req: IncomingMessage): boolean {
		return !this.tokenRequired || (this.current(req)?.terminalUntil ?? 0) > Date.now();
	}

	private tokenOk(token: string): boolean {
		if (this.config.accessToken === null) return false;
		const now = Date.now();
		this.failures = this.failures.filter((t) => now - t < 60_000);
		if (this.failures.length >= 10) return false;
		const ok = safeEqual(token, this.config.accessToken);
		if (!ok) this.failures.push(now);
		return ok;
	}

	login(token: string, res: ServerResponse): boolean {
		if (!this.tokenOk(token)) return false;
		const value = randomBytes(32).toString('base64url');
		this.sessions.set(sha256(value), { expires: Date.now() + SESSION_MS, terminalUntil: 0 });
		res.setHeader(
			'Set-Cookie',
			`${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`
		);
		return true;
	}

	unlockTerminal(req: IncomingMessage, token: string): boolean {
		const session = this.current(req);
		if (!session || !this.tokenOk(token)) return false;
		session.terminalUntil = Date.now() + TERMINAL_MS;
		return true;
	}

	logout(req: IncomingMessage, res: ServerResponse): void {
		const value = this.cookieValue(req);
		if (value) this.sessions.delete(sha256(value));
		res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
	}
}
