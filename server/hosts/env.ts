// Variables set by a surrounding agent session must not leak into the agents we start,
// otherwise a child CLI can believe it is nested inside another one.
const STRIP = /^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT|AI_AGENT|CODEX_SANDBOX|CODEX_THREAD|AW_)/;

export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !STRIP.test(key)) env[key] = value;
	}
	return { ...env, ...extra };
}

/** POSIX single-quote escaping; only needed for SSH, which accepts a command string. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}
