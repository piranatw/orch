// Folders already read on this page. They are shown at once and read again in the background.

import type { FileEntry, FolderInfo } from '../../shared/types.ts';
import { api, query } from './api.ts';

/** Keeps the newest entries; the oldest make room. */
export class Recent<T> {
	private items = new Map<string, T>();
	constructor(private limit: number) {}
	get(key: string): T | undefined {
		return this.items.get(key);
	}
	set(key: string, value: T): T {
		this.items.delete(key);
		this.items.set(key, value);
		if (this.items.size > this.limit) this.items.delete(this.items.keys().next().value!);
		return value;
	}
}

const listings = new Recent<FileEntry[]>(400);
const reading = new Map<string, Promise<FileEntry[]>>();
const keyOf = (machine: string, path: string) => `${machine}:${path.replace(/(.)\/+$/, '$1')}`;

export const knownFolder = (machine: string, path: string) => listings.get(keyOf(machine, path));

/** Reads a folder. `join` waits for a reading already under way instead of starting another. */
export function readFolder(machine: string, path: string, join = false): Promise<FileEntry[]> {
	const key = keyOf(machine, path);
	const running = reading.get(key);
	if (join && running) return running;
	const request = api<FileEntry[]>('GET', `/api/files${query({ machine, path })}`)
		.then((entries) => listings.set(key, entries))
		.finally(() => {
			if (reading.get(key) === request) reading.delete(key);
		});
	reading.set(key, request);
	return request;
}

/** Pointing at a folder reads it, so that opening it is usually instant. */
export function prefetchFolder(machine: string, path: string): void {
	if (!knownFolder(machine, path) && !reading.has(keyOf(machine, path))) void readFolder(machine, path).catch(() => {});
}

/** Whether a project's folder is a Git repository, as last seen. */
export const projectFolders = new Recent<FolderInfo>(100);
