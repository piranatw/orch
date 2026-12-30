// Reads the JSON block agents are asked to return. Tolerant of prose around it.

import { z } from 'zod';

/** The last complete JSON object in the text, preferring fenced blocks. */
export function extractJson(text: string): Record<string, unknown> | null {
	const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]).reverse();
	for (const candidate of [...fenced, ...balancedObjects(text).reverse()]) {
		try {
			const value: unknown = JSON.parse(candidate);
			if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
		} catch {
			// Try the next candidate.
		}
	}
	return null;
}

function balancedObjects(text: string): string[] {
	const found: string[] = [];
	let depth = 0;
	let start = -1;
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			if (char === '\\') i++;
			else if (char === '"') quoted = false;
		} else if (char === '"' && depth > 0) quoted = true;
		else if (char === '{') {
			if (depth === 0) start = i;
			depth++;
		} else if (char === '}' && depth > 0 && --depth === 0) found.push(text.slice(start, i + 1));
	}
	return found;
}

const strings = z
	.array(z.unknown())
	.default([])
	.transform((list) => list.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))));

const corrections = z.array(z.object({ worker: z.string(), instructions: z.string() })).default([]);

export const schemas = {
	intake: z.object({ requirements: strings, acceptance_criteria: strings }),
	plan: z.object({
		assignments: z
			.array(z.object({ worker: z.string(), title: z.string().default('Assignment'), instructions: z.string(), files: strings }))
			.min(1)
	}),
	handoff: z.object({
		status: z.string().default('ready_for_review'),
		summary: z.string(),
		files_changed: strings,
		decisions: strings,
		checks: z.array(z.object({ command: z.string(), exit_code: z.number().nullable().default(null) })).default([]),
		risks: strings,
		pending: strings
	}),
	review: z.object({ verdict: z.enum(['approved', 'changes_requested']), summary: z.string().default(''), corrections }),
	verify: z.object({ verdict: z.enum(['verified', 'needs_changes']), answer: z.string().default(''), corrections })
};

export function parseAs<K extends keyof typeof schemas>(kind: K, text: string): z.infer<(typeof schemas)[K]> | null {
	const json = extractJson(text);
	const result = json && schemas[kind].safeParse(json);
	return result && result.success ? (result.data as z.infer<(typeof schemas)[K]>) : null;
}
