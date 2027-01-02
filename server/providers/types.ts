import type { Capabilities, CliInfo, ModelInfo, PermissionMode, Provider, TokenUsage } from '../../shared/types.ts';
import { PROVIDER_BINARY } from '../../shared/types.ts';
import type { Host } from '../hosts/types.ts';

export interface TurnRequest {
	binary: string;
	prompt: string;
	cwd: string;
	model: string;
	reasoning: string;
	/** Provider conversation to continue, or null for a new one. */
	resume: string | null;
	/** Identifier to request for a new conversation, where the CLI allows it. */
	newSessionId: string;
	access: Access;
	mcp: { url: string; token: string } | null;
	addDirs: string[];
}

/** plan is the planning gate: stricter than a role that only reads, where the CLI allows. */
export type Access = 'plan' | 'read-only' | 'edit' | 'auto' | 'coordinate-auto' | 'review-auto';

/** Unattended: the CLI decides by its own safety rules instead of asking. */
export const isAuto = (access: Access) => access === 'auto' || access === 'coordinate-auto' || access === 'review-auto';

export const mayWrite = (access: Access) => access === 'edit' || access === 'auto';

export interface TurnCommand {
	argv: string[];
	stdin: string;
	env: Record<string, string>;
}

export interface QuotaReading {
	name: string;
	usedPercent: number | null;
	remainingPercent: number | null;
	resetsAt: number | null;
}

export type ProviderEvent =
	| { kind: 'session'; nativeSessionId: string; model?: string; permissionMode?: string }
	| { kind: 'message'; key: string; text: string }
	| {
			kind: 'tool';
			key: string;
			name: string;
			status: 'started' | 'completed' | 'failed';
			command?: string;
			path?: string;
			exitCode?: number | null;
			output?: string;
	  }
	| {
			kind: 'usage';
			/** Deduplication key: the same key always means the same tokens. */
			key: string;
			model?: string;
			usage: TokenUsage;
			costUsd?: number | null;
			contextUsed?: number | null;
			contextWindow?: number | null;
			final: boolean;
			/** Provisional records with this key prefix are superseded by this one. */
			replaces?: string;
			raw: Record<string, unknown>;
	  }
	/** Provider counters that accumulate over the whole conversation. */
	| { kind: 'cumulative'; snapshot: Record<string, number | null> }
	| { kind: 'quota'; windows: QuotaReading[] }
	| { kind: 'result'; ok: boolean; text: string; error?: string }
	| { kind: 'error'; message: string };

export interface ParserContext {
	turnId: string;
	resumed: boolean;
	/** Cumulative counters recorded after the previous turn of this conversation. */
	baseline: Record<string, number | null> | null;
}

export interface Parser {
	push(line: Record<string, unknown>): ProviderEvent[];
}

export interface InteractiveRequest {
	binary: string;
	model: string;
	reasoning: string;
	resume: string | null;
	newSessionId: string;
}

export interface ProviderAdapter {
	readonly id: Provider;
	readonly capabilities: Capabilities;
	/** Flags this application relies on, verified against the installed CLI's help. */
	readonly helpChecks: { args: string[]; flags: string[] }[];
	buildTurn(request: TurnRequest): TurnCommand;
	buildInteractive(request: InteractiveRequest): { argv: string[]; nativeSessionId: string | null };
	createParser(context: ParserContext): Parser;
	isMissingSession(output: string): boolean;
	listModels(host: Host, binary: string): Promise<{ models: ModelInfo[]; listed: boolean }>;
	/** Asks the CLI for the account's current quota. Empty when it gives none. */
	readQuota?(host: Host, binary: string): Promise<QuotaReading[]>;
	hostNotes?(host: Host): Promise<string[]>;
	/** Modes this installed version offers, read from its help. Defaults to the static list. */
	permissionModes?(help: string): PermissionMode[];
}

const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]*$/;

/** Model and effort names end up in flags and config overrides. */
export function safeValue(value: string, what: string): string {
	if (!SAFE_VALUE.test(value)) throw new Error(`Invalid ${what}: ${value}`);
	return value;
}

export const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Sums known values; null only when nothing is known. */
export function add(...values: (number | null)[]): number | null {
	const known = values.filter((v): v is number => v !== null);
	return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

export function obj(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export const str = (value: unknown): string => (typeof value === 'string' ? value : '');

export const clip = (text: string, max = 4000) => (text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text);

export async function findBinary(host: Host, provider: Provider): Promise<string | null> {
	const configured = host.machine.cliPaths[provider];
	if (configured) return (await host.stat(configured)) ? configured : null;
	const name = PROVIDER_BINARY[provider];
	// A login shell sees the same PATH the user does, also over SSH.
	for (const argv of [
		['/bin/sh', '-c', 'command -v "$1"', 'sh', name],
		['/bin/sh', '-c', 'exec "${SHELL:-/bin/sh}" -lc "command -v $1"', 'sh', name]
	]) {
		const result = await host.exec(argv, { timeoutMs: 15_000 });
		const path = result.stdout.trim().split('\n').pop() ?? '';
		if (result.code === 0 && path.startsWith('/')) return path;
	}
	return null;
}

export async function detectCli(adapter: ProviderAdapter, host: Host): Promise<CliInfo> {
	const info: CliInfo = {
		provider: adapter.id,
		available: false,
		path: null,
		version: null,
		models: [],
		modelsListed: false,
		capabilities: { ...adapter.capabilities, notes: [...adapter.capabilities.notes] }
	};
	try {
		info.path = await findBinary(host, adapter.id);
		if (!info.path) return { ...info, error: `${PROVIDER_BINARY[adapter.id]} was not found on this machine` };
		const version = await host.exec([info.path, '--version'], { timeoutMs: 30_000 });
		if (version.code !== 0) return { ...info, error: clip(version.stderr || 'Version check failed', 300) };
		info.version = version.stdout.trim().split('\n')[0];
		let documented = '';
		for (const check of adapter.helpChecks) {
			const help = await host.exec([info.path, ...check.args], { timeoutMs: 30_000 });
			const text = help.stdout + help.stderr;
			documented += text;
			const missing = check.flags.filter((flag) => !text.includes(flag));
			if (missing.length) {
				return { ...info, error: `This version does not document ${missing.join(', ')}` };
			}
		}
		const listed = await adapter.listModels(host, info.path);
		info.models = listed.models;
		info.modelsListed = listed.listed;
		info.capabilities.notes.push(...((await adapter.hostNotes?.(host)) ?? []));
		info.capabilities.permissionModes = adapter.permissionModes?.(documented) ?? adapter.capabilities.permissionModes;
		info.available = true;
		return info;
	} catch (error) {
		return { ...info, error: (error as Error).message };
	}
}
