import { totalmem } from 'node:os';
import { posix } from 'node:path';
import { z } from 'zod';
import type { ProjectResources, ResourceSettings } from '../../shared/resources.ts';
import type { Store } from '../store.ts';

const KEY = 'resources';
const mb = z.number().int().min(64).max(16_000_000);
const weight = z.number().int().min(1).max(10_000);
const path = z.string().refine((p) => posix.isAbsolute(p) && !p.includes('\0'), 'Use an absolute path');

const project = z.object({
	maxConcurrent: z.number().int().min(0).max(64).default(0),
	keepDays: z.number().int().min(0).max(3650).default(0),
	removeAppliedAfterDays: z.number().int().min(0).max(3650).default(0),
	workers: z.array(z.object({ machineId: z.string().min(1), cwd: path })).max(20).default([])
});

const shape = {
	enabled: z.boolean(),
	isolation: z.enum(['auto', 'required', 'off']),
	allowDocker: z.boolean(),
	hiddenPaths: z.array(path).max(50),
	cpuPercent: z.number().int().min(1).max(100),
	cpuWeight: weight,
	ioWeight: weight,
	ioMaxMbps: z.number().int().min(0).max(100_000),
	memoryHighMb: mb,
	memoryMaxMb: mb,
	swapMaxMb: z.number().int().min(0).max(16_000_000),
	jobMemoryMaxMb: mb,
	maxProcesses: z.number().int().min(64).max(1_000_000),
	jobMaxProcesses: z.number().int().min(32).max(1_000_000),
	maxGlobal: z.number().int().min(1).max(256),
	maxPerHost: z.number().int().min(1).max(64),
	maxPerProject: z.number().int().min(1).max(64),
	reserveMb: mb,
	minAvailableMb: mb,
	diskElevatedPercent: z.number().min(1).max(90),
	diskCriticalPercent: z.number().min(1).max(90),
	cooldownSeconds: z.number().int().min(0).max(3600),
	shedAfterSeconds: z.number().int().min(0).max(3600),
	maxSheds: z.number().int().min(0).max(20),
	backoffSeconds: z.number().int().min(1).max(3600),
	keepDays: z.number().int().min(1).max(3650),
	projects: z.record(z.string(), project)
};
const patch = z.object(shape).partial().strict();

export const NO_PROJECT: ProjectResources = { maxConcurrent: 0, keepDays: 0, removeAppliedAfterDays: 0, workers: [] };

/** Deliberately modest: less than a third of the memory and half of the processors. */
export function defaults(totalMb = Math.round(totalmem() / 1048576)): ResourceSettings {
	const max = Math.max(1024, Math.round(totalMb * 0.3));
	return {
		enabled: true,
		isolation: 'auto',
		allowDocker: false,
		hiddenPaths: [],
		cpuPercent: 50,
		cpuWeight: 20,
		ioWeight: 20,
		ioMaxMbps: 0,
		memoryHighMb: Math.round(max * 0.8),
		memoryMaxMb: max,
		swapMaxMb: 1024,
		jobMemoryMaxMb: Math.round(max * 0.6),
		maxProcesses: 4096,
		jobMaxProcesses: 2048,
		maxGlobal: 6,
		maxPerHost: 4,
		maxPerProject: 3,
		reserveMb: Math.min(1024, Math.round(max / 4)),
		minAvailableMb: Math.round(totalMb * 0.1),
		diskElevatedPercent: 15,
		diskCriticalPercent: 8,
		cooldownSeconds: 60,
		shedAfterSeconds: 30,
		maxSheds: 3,
		backoffSeconds: 60,
		keepDays: 90,
		projects: {}
	};
}

export function readSettings(store: Store): ResourceSettings {
	const saved = patch.safeParse(store.setting<unknown>(KEY, {}));
	return { ...defaults(), ...(saved.success ? saved.data : {}) };
}

/** Only what differs from the defaults is stored, so better defaults reach you later. */
export function saveSettings(store: Store, change: unknown): ResourceSettings {
	const parsed = patch.safeParse(change);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw Object.assign(new Error(`${issue.path.join('.') || 'settings'}: ${issue.message}`), { status: 400 });
	}
	const next = { ...readSettings(store), ...parsed.data };
	const wrong = (message: string) => Object.assign(new Error(message), { status: 400 });
	if (next.memoryHighMb > next.memoryMaxMb) throw wrong('The soft memory limit must not exceed the hard limit');
	if (next.jobMemoryMaxMb > next.memoryMaxMb) throw wrong('One agent cannot have more memory than all agents together');
	if (next.diskCriticalPercent >= next.diskElevatedPercent) throw wrong('The critical disk level must be below the warning level');
	const base = defaults() as unknown as Record<string, unknown>;
	const changed = Object.entries(next).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(base[key]));
	store.setSetting(KEY, Object.fromEntries(changed));
	return next;
}
