import type { Run, Status } from '$shared/types';

/** Unknown is shown as unknown, never as zero. */
export const tokens = (value: number | null | undefined) => {
	if (value === null || value === undefined) return '—';
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
	return String(value);
};

export const usageLabel = (usage: { total: number | null; partial: boolean } | undefined) =>
	!usage || usage.total === null ? 'unavailable' : `${tokens(usage.total)}${usage.partial ? ' (partial)' : ''}`;

export const cost = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `$${value.toFixed(value < 1 ? 4 : 2)}`);

export function duration(milliseconds: number) {
	const seconds = Math.max(0, Math.round(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
	return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}

/** Timeline ticks: tenths of a second while the whole span is short. */
export const tick = (milliseconds: number, span: number) => (span < 10_000 ? `${(milliseconds / 1000).toFixed(1)}s` : duration(milliseconds));

export const elapsed = (start: number | null, end: number | null, now: number) => (start ? duration((end ?? now) - start) : '—');

const hourMinute = (time: number) => new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

export const clock = (time: number | null) => (time ? hourMinute(time) : '—');

/** "Today 14:02", "Yesterday 09:10", then the date. */
export function dateTime(time: number | null) {
	if (!time) return '—';
	const day = new Date(time).toDateString();
	const today = new Date();
	if (day === today.toDateString()) return `Today ${hourMinute(time)}`;
	today.setDate(today.getDate() - 1);
	if (day === today.toDateString()) return `Yesterday ${hourMinute(time)}`;
	return `${new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} ${hourMinute(time)}`;
}

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "Verified" is only said when a check command actually ran and passed. */
export function answerTitle(run: Run, checks: { exitCode: number | null }[]) {
	if (run.status !== 'completed') return 'Partial results';
	if (checks.length && checks.every((c) => c.exitCode === 0)) return 'Verified answer';
	return run.definition.team.mode === 'solo' ? 'Finished, not checked' : 'Reviewed by agents, no check was run';
}

/** Plain words for each state. */
const STATUS_LABEL: Record<Status, string> = {
	queued: 'Waiting to start',
	starting: 'Starting',
	running: 'Working',
	waiting_input: 'Needs your reply',
	waiting_permission: 'Needs your approval',
	waiting_children: 'Waiting for others',
	reviewing: 'Reviewing',
	completed: 'Done',
	failed: 'Failed',
	interrupted: 'Stopped',
	disconnected: 'Machine unreachable'
};

export const label = (status: string) => STATUS_LABEL[status as Status] ?? status.replace(/_/g, ' ');

export const PROVIDER_COLOR: Record<string, string> = {
	codex: 'var(--codex)',
	antigravity: 'var(--antigravity)',
	claude: 'var(--claude)',
	shell: 'var(--muted-foreground)'
};

export const PROVIDER_SHORT: Record<string, string> = { codex: 'Cx', antigravity: 'Gm', claude: 'Cl', shell: '>_' };

/** What each role does, in one sentence. */
export const ROLE_HELP: Record<string, string> = {
	orchestrator: 'Leads the task: reads your request, checks the result and answers you.',
	planner: 'Splits the task into pieces. Without one, the orchestrator does this.',
	implementer: 'Does the work. Add more to work on separate pieces at the same time.',
	reviewer: 'Checks the changes and asks for fixes if something is wrong.'
};

/** Friendly provider name first; the CLI's own name is shown beside it. */
export const PROVIDER_NAME: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity (agy)', shell: 'Shell' };

export const ROLE_NAME: Record<string, string> = { orchestrator: 'Lead', planner: 'Planner', implementer: 'Builder', reviewer: 'Reviewer', manual: 'Terminal' };

export const ROLE_DOES: Record<string, string> = {
	orchestrator: 'Coordinates the task',
	planner: 'Breaks work into steps',
	implementer: 'Writes the code',
	reviewer: 'Checks changes'
};

/** A home folder reads as ~, the way a shell prints it. */
export const shortPath = (path: string) => path.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, '~');

export function ago(time: number, now = Date.now()) {
	const minutes = Math.floor((now - time) / 60_000);
	if (minutes < 1) return 'Just now';
	if (minutes < 60) return `${minutes} min ago`;
	const day = new Date(time);
	if (day.toDateString() === new Date(now).toDateString()) return `${Math.floor(minutes / 60)} h ago`;
	if (day.toDateString() === new Date(now - 86_400_000).toDateString()) return 'Yesterday';
	if (now - time < 6 * 86_400_000) return day.toLocaleDateString(undefined, { weekday: 'long' });
	return day.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
