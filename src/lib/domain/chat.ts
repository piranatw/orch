// One private conversation per agent, rebuilt from the run's stored events. Pure.

import type { EventRecord, Session } from '../../../shared/types.ts';

export interface ToolUse {
	kind: 'command' | 'edit' | 'read' | 'other';
	/** Short enough for one row. */
	label: string;
	/** The command or path as the agent gave it. */
	full: string;
	failed: boolean;
}

export type Entry =
	| { id: number; ts: number; type: 'you'; from: string; text: string; queued: boolean }
	| { id: number; ts: number; type: 'agent'; name: string; provider: string; text: string }
	| { id: number; ts: number; type: 'report'; status: string; provider: string; text: string }
	| { id: number; ts: number; type: 'tools'; tools: ToolUse[] }
	| { id: number; ts: number; type: 'note'; kind: NoteKind; text: string; error: boolean };

export type NoteKind = 'info' | 'permission' | 'approved' | 'applied' | 'check';

const CONTRACT_KEYS = ['requirements', 'assignments', 'verdict', 'status'];
const isContract = (text: string) => {
	try {
		const value = JSON.parse(text);
		return Boolean(value) && typeof value === 'object' && CONTRACT_KEYS.some((key) => key in value);
	} catch {
		return false;
	}
};

/** Drops the machine-readable block agents end their replies with. */
export function readable(text: string): string {
	const trimmed = text.trim();
	const block = trimmed.match(/```json\s*\n((?:(?!```)[\s\S])*?)\n```$/);
	if (block && isContract(block[1])) return trimmed.slice(0, block.index).trim();
	return isContract(trimmed) ? '' : trimmed;
}

/** A path inside the agent's folder without that folder; any other path by its last parts. */
export function shortPath(path: string, cwd: string): string {
	if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
	const parts = path.split('/').filter(Boolean);
	return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path;
}

function toolUse(payload: Record<string, any>, cwd: string): ToolUse {
	const failed = typeof payload.exitCode === 'number' && payload.exitCode !== 0;
	if (payload.command) {
		const full = String(payload.command);
		return { kind: 'command', label: full.replace(/\s+/g, ' ').trim(), full, failed };
	}
	const name = String(payload.name ?? (payload.path ? 'file' : 'tool'));
	if (!payload.path) return { kind: 'other', label: name, full: name, failed };
	const path = String(payload.path);
	return {
		kind: /read|view|glob|grep|list|search/i.test(name) ? 'read' : 'edit',
		label: `${name} ${shortPath(path, cwd)}`,
		full: `${name} ${path}`,
		failed
	};
}

const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

const list = (values: unknown): string[] => (Array.isArray(values) ? values.map(String) : []);
const words = (value: unknown) => String(value ?? '').replace(/_/g, ' ');

/** The structured results agents hand in, written out in plain Markdown. */
function resultText(type: string, payload: Record<string, any>): string {
	if (type === 'plan') {
		const assignments = Array.isArray(payload.assignments) ? payload.assignments : [];
		if (!assignments.length) return '';
		return `**Assigned work**\n\n${assignments.map((a) => `- **${a.worker}**: ${a.title ?? a.instructions ?? ''}`).join('\n')}`;
	}
	if (type === 'handoff') {
		const files = list(payload.files_changed);
		return [`**Report · ${words(payload.status)}**`, String(payload.summary ?? ''), files.length ? `Files: ${files.join(', ')}` : ''].filter(Boolean).join('\n\n');
	}
	const corrections = Array.isArray(payload.corrections) ? payload.corrections : [];
	return [
		`**${type === 'review' ? 'Review' : 'Final check'}: ${words(payload.verdict)}**`,
		// The final answer is repeated by the run's report.
		type === 'verify' && payload.verdict === 'verified' ? '' : String(payload.summary ?? payload.answer ?? ''),
		corrections.map((c) => `- **${c.worker}**: ${c.instructions}`).join('\n')
	]
		.filter(Boolean)
		.join('\n\n');
}

export interface ThreadInput {
	events: EventRecord[];
	sessions: Session[];
	/** The role whose conversation is shown; replaced sessions share it. */
	roleId: string;
	/** The lead also carries your request and the run's final report. */
	lead: boolean;
	/** Ids of your messages that have not reached the agent yet. */
	queued: Set<string>;
	/** Queued messages you changed (new text) or cancelled (null). */
	revised?: Map<string, string | null>;
}

export const SLASH_COMMANDS = [
	{ name: 'model', hint: 'Choose this agent’s model' },
	{ name: 'plan', hint: 'Switch this agent to Plan mode' },
	{ name: 'skills', hint: 'Insert a skill' },
	{ name: 'status', hint: 'Provider status' },
	{ name: 'login', hint: 'Sign in to the provider' },
	{ name: 'interrupt', hint: 'Interrupt the current turn' },
	{ name: 'steer', hint: 'Guide the current turn' },
	{ name: 'queue', hint: 'Send on the next turn' }
] as const;

/** A leading /word. Paths such as /tmp/x are ordinary messages. */
export function slashCommand(text: string): { name: string; rest: string } | null {
	const found = text.trim().match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/);
	return found ? { name: found[1], rest: found[2] ?? '' } : null;
}

/** The $skill word that ends at the caret. */
export function skillToken(text: string, caret: number): { start: number; query: string } | null {
	const found = text.slice(0, caret).match(/(?:^|\s)\$([\w.:-]*)$/);
	return found ? { start: caret - found[1].length - 1, query: found[1] } : null;
}

export interface QueuedMessage {
	id: string;
	sessionId: string;
	text: string;
}

/** Your messages still waiting for these agents. */
export function queuedMessages(
	events: EventRecord[],
	messages: { id: string; sessionId: string; status: string; content?: string }[],
	sessionIds: Set<string>,
	revised: Map<string, string | null>
): QueuedMessage[] {
	const sent = new Map<string, string>();
	for (const event of events) {
		const payload = event.payload as Record<string, any>;
		if (event.type === 'instruction' && payload.sender === 'you') sent.set(String(payload.messageId), String(payload.text ?? ''));
	}
	return messages.flatMap(({ id, sessionId, status, content }) => {
		const text = revised.has(id) ? revised.get(id) : sent.has(id) ? (content ?? sent.get(id)) : null;
		return status === 'queued' && sessionIds.has(sessionId) && text != null ? [{ id, sessionId, text }] : [];
	});
}

export function threadOf({ events, sessions, roleId, lead, queued, revised }: ThreadInput): Entry[] {
	const own = new Map(sessions.filter((s) => s.roleId === roleId).map((s) => [s.id, s]));
	const entries: Entry[] = [];
	const instructions = new Map<string, Entry>();
	for (const event of events) {
		const mine = event.sessionId ? own.has(event.sessionId) : lead;
		if (!mine) continue;
		const payload = event.payload as Record<string, any>;
		const at = { id: event.id, ts: event.ts };
		const speaker = own.get(event.sessionId ?? '') ?? [...own.values()].at(-1);
		const name = own.get(event.sessionId ?? '')?.name ?? 'Lead';
		const provider = speaker?.provider ?? '';
		const note = (text: string, error = false, kind: NoteKind = 'info') => entries.push({ ...at, type: 'note', kind, text, error });
		switch (event.type) {
			case 'request':
				entries.push({ ...at, type: 'you', from: 'You', text: String(payload.text ?? ''), queued: false });
				break;
			case 'instruction': {
				const id = String(payload.messageId ?? event.id);
				const changed = revised?.get(id);
				if (changed === null || payload.cancelled) break;
				const entry: Entry = {
					...at,
					type: 'you',
					from: payload.sender === 'you' ? 'You' : String(payload.sender),
					text: changed ?? String(payload.text ?? ''),
					queued: queued.has(id)
				};
				// An edited message may be recorded again; it stays one entry.
				const earlier = instructions.get(id);
				if (earlier) entries[entries.indexOf(earlier)] = entry;
				else entries.push(entry);
				instructions.set(id, entry);
				break;
			}
			case 'message': {
				const text = readable(String(payload.text ?? ''));
				if (text) entries.push({ ...at, type: 'agent', name, provider, text });
				break;
			}
			case 'plan':
			case 'review':
			case 'verify':
			case 'handoff': {
				const text = resultText(event.type, payload);
				if (text) entries.push({ ...at, type: 'agent', name, provider, text });
				break;
			}
			case 'report': {
				const text = String(payload.answer || payload.blocker || '');
				// A single agent's answer is often its last message word for word.
				const same = entries.findLastIndex((e) => e.type === 'agent' && e.text === text.trim());
				if (same >= 0) entries.splice(same, 1);
				entries.push({ ...at, type: 'report', status: String(payload.status), provider, text });
				break;
			}
			case 'tool': {
				if (payload.status === 'started') break;
				const tool = toolUse(payload, speaker?.cwd ?? '');
				const last = entries.at(-1);
				if (last?.type === 'tools') last.tools.push(tool);
				else entries.push({ ...at, type: 'tools', tools: [tool] });
				break;
			}
			case 'error':
				note(String(payload.message ?? 'Something went wrong'), true);
				break;
			case 'permission':
				note(`Asked to use ${payload.tool}`, false, 'permission');
				break;
			case 'system':
				if (payload.message) note(String(payload.message), false, /\bapproved\b/i.test(String(payload.message)) ? 'approved' : 'info');
				else if (payload.applied) note(`Applied ${files(list(payload.applied).length)} to your folder`, false, 'applied');
				break;
			case 'evidence': {
				const checks = Array.isArray(payload.checks) ? payload.checks : [];
				const failed = list(payload.problems).length > 0;
				note(
					`${files(list(payload.files).length)} changed${checks.length ? ` · ${checks.map((c) => `${c.command} exit ${c.exitCode}`).join(' · ')}` : ''}`,
					failed,
					'check'
				);
				break;
			}
		}
	}
	return entries;
}
