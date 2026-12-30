import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, PROVIDER_BINARY, type Provider } from '../../shared/types.ts';
import { shellQuote } from '../../server/hosts/env.ts';

const SCRIPT = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url));

export interface Fixtures {
	dir: string;
	cliPaths: Record<Provider, string>;
	/** Replaces the scripted behaviour and resets the per-stage counters. */
	control(value: Record<string, unknown>): void;
	invocations(): { provider: Provider; args: string[]; cwd: string; prompt: string; stage: string; role: string; round: number; resume: string | null; access: string }[];
	mcpResults(): { role: string; stage: string; results: { name: string; isError: boolean; text: string }[] }[];
}

const lines = (file: string) =>
	existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

/** Writes wrapper executables that stand in for the three CLIs. Test data only. */
export function installFixtures(dir: string): Fixtures {
	const bin = join(dir, 'fixture-bin');
	mkdirSync(bin, { recursive: true });
	const cliPaths = {} as Record<Provider, string>;
	for (const provider of PROVIDERS) {
		const path = join(bin, PROVIDER_BINARY[provider]);
		writeFileSync(path, `#!/bin/sh\nFIXTURE_DIR=${shellQuote(bin)} exec ${shellQuote(process.execPath)} ${shellQuote(SCRIPT)} ${provider} "$@"\n`);
		chmodSync(path, 0o755);
		cliPaths[provider] = path;
	}
	return {
		dir: bin,
		cliPaths,
		control(value) {
			rmSync(join(bin, 'counters.json'), { force: true });
			writeFileSync(join(bin, 'control.json'), JSON.stringify(value));
		},
		invocations: () => lines(join(bin, 'invocations.jsonl')),
		mcpResults: () => lines(join(bin, 'mcp-results.jsonl'))
	};
}
