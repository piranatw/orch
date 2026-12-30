// SMTP credentials stay in the server's private config directory.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import type { MailTransport } from './notifications.ts';

export function smtp(home: string): MailTransport | null {
	try {
		const { host, port = 587, from, user, password } = JSON.parse(readFileSync(join(home, 'config', 'smtp.json'), 'utf8'));
		if (typeof host !== 'string' || !host || !Number.isInteger(port) || typeof from !== 'string' || !from ||
			typeof user !== 'string' || !user || typeof password !== 'string' || !password) return null;
		return async (mail, signal) => {
			if (signal.aborted) return;
			const client = nodemailer.createTransport({
				host, port, secure: port === 465, requireTLS: true, auth: { user, pass: password },
				disableFileAccess: true, disableUrlAccess: true, connectionTimeout: 10000, socketTimeout: 30000
			});
			const close = () => client.close();
			signal.addEventListener('abort', close, { once: true });
			try {
				await client.sendMail({ from, ...mail, headers: { 'Auto-Submitted': 'auto-generated' } });
			} finally {
				signal.removeEventListener('abort', close);
				close();
			}
		};
	} catch {
		return null;
	}
}
