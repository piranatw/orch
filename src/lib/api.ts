import { ui } from './stores/state.svelte.ts';

export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly problems?: { roleId: string; name: string; message: string }[]
	) {
		super(message);
	}
}

/** Checks the interface makes by itself. */
const QUIET = ['/runs/preview', '/available-skills'];

async function send(method: string, path: string, body?: unknown): Promise<Response> {
	const binary = body instanceof Blob;
	const request = fetch(path, {
		method,
		headers: body === undefined || binary ? {} : { 'content-type': 'application/json' },
		body: body === undefined ? undefined : binary ? body : JSON.stringify(body)
	});
	// Reading happens all the time in the background; only what you asked for is announced.
	const quiet = method === 'GET' || QUIET.some((end) => path.endsWith(end));
	return (quiet ? request : ui.track(request)).catch(() => {
		throw new TypeError(
			method === 'GET'
				? 'Could not reach the server.'
				: 'The connection dropped before the server answered. Check whether it went through before you try again.'
		);
	});
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
	let response = await send(method, path, body);
	// Actions that reach a shell ask for the terminal unlock, then continue.
	if (response.status === 423 && (await ui.requestUnlock())) response = await send(method, path, body);
	const data = await response.json().catch(() => null);
	if (!response.ok) {
		if (response.status === 401 && !path.startsWith('/api/auth/')) ui.authenticated = false;
		throw new ApiError(data?.error ?? `Request failed (${response.status})`, response.status, data?.problems);
	}
	return data as T;
}

export const query = (params: Record<string, string | number | undefined | null>) => {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) search.set(key, String(value));
	return `?${search}`;
};

/** Runs an action and shows any failure instead of losing it. */
export async function attempt<T>(action: () => Promise<T>): Promise<T | undefined> {
	try {
		return await action();
	} catch (error) {
		ui.notify((error as Error).message, true);
		return undefined;
	}
}
