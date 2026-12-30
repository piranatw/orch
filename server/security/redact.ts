// Removes likely secrets before anything is stored or streamed to the browser.

const PATTERNS: [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]'],
	[/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted key]'],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted token]'],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted token]'],
	[/\bAIza[0-9A-Za-z_-]{30,}/g, '[redacted key]'],
	[/\bya29\.[0-9A-Za-z_-]{20,}/g, '[redacted token]'],
	[/\bAKIA[0-9A-Z]{16}\b/g, '[redacted key]'],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[redacted token]'],
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted jwt]'],
	[/(\bBearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[redacted]'],
	[/(\b[a-z0-9_]*(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"',;}{]{6,}/gi, '$1[redacted]'],
	[/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, '$1[redacted]@']
];

export function redact(text: string): string {
	let out = text;
	for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
	return out;
}

/** Redacts every string inside a JSON-like value. */
export function redactValue<T>(value: T): T {
	if (typeof value === 'string') return redact(value) as T;
	if (Array.isArray(value)) return value.map((v) => redactValue(v)) as T;
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			const sensitive = /^(password|passwd|secret|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token)$/i.test(k);
			out[k] = sensitive && typeof v === 'string' ? '[redacted]' : redactValue(v);
		}
		return out as T;
	}
	return value;
}
