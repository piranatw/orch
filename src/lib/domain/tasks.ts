// How runs and drafts are described on the overview. Pure, so it is checked without a browser.

import type { Project, RunSummary, TaskDraft } from '../../../shared/types.ts';

export const BUCKETS = [
	{ id: 'attention', label: 'Needs attention', tone: '#edb96a' },
	{ id: 'running', label: 'Running', tone: '#84b6ff' },
	{ id: 'review', label: 'Ready for review', tone: '#75d2ad' },
	{ id: 'drafts', label: 'Drafts', tone: '#b4b5be' },
	{ id: 'done', label: 'Done', tone: '#75d2ad' }
] as const;
export type Bucket = (typeof BUCKETS)[number]['id'];
export const toneOf = (bucket: Bucket) => BUCKETS.find((b) => b.id === bucket)!.tone;

/** What is happening right now, beyond the run's own status. */
export interface Activity {
	/** A permission request is waiting for you. */
	asking: boolean;
	/** An agent is working, for example on a follow-up to a finished run. */
	busy: boolean;
}

const isOver = (run: RunSummary) => run.status === 'completed' || run.status === 'failed' || run.status === 'interrupted';

/** Finished changes that are still only in the run's worktrees. */
export const reviewable = (run: RunSummary) =>
	run.status === 'completed' && run.workspace.mode === 'worktree' && !run.workspace.applied && !run.workspace.removed && run.files > 0;

export function bucketOf(run: RunSummary, activity: Activity): Bucket {
	if (activity.asking || run.status === 'waiting_permission') return 'attention';
	if (isOver(run)) {
		if (activity.busy) return 'running';
		if (run.status === 'completed' && run.problems) return 'attention';
		if (run.status === 'completed') return reviewable(run) ? 'review' : 'done';
		// Stopping a task yourself is not something you still have to deal with.
		return run.status === 'interrupted' && run.blocker === 'Stopped by you' ? 'done' : 'attention';
	}
	if (run.status === 'waiting_input' || run.status === 'disconnected') return 'attention';
	return 'running';
}

const STAGE: Record<string, string> = {
	propose: 'Planning',
	intake: 'Scoping',
	plan: 'Planning',
	implement: 'Building',
	review: 'Reviewing',
	verify: 'Checking',
	manual: 'Terminals'
};

export function stateLabel(run: RunSummary, activity: Activity): string {
	if (activity.asking || run.status === 'waiting_permission') return 'Permission';
	if (isOver(run)) {
		if (activity.busy) return 'Working';
		if (run.status === 'failed') return 'Failed';
		if (run.status === 'interrupted') return 'Stopped';
		if (run.problems) return 'Checks failed';
		return reviewable(run) ? `${run.files} ${run.files === 1 ? 'file' : 'files'}` : 'Done';
	}
	if (run.status === 'disconnected') return 'Unreachable';
	if (run.gate === 'approval') return run.status === 'waiting_input' ? 'Review plan' : 'Revising plan';
	if (run.gate === 'planning') return 'Planning';
	if (run.status === 'waiting_input') return 'Reply needed';
	return STAGE[run.stage] ?? 'Working';
}

export interface Location {
	kind: 'branch' | 'folder';
	text: string;
	/** The full branch name, for tooltips. */
	full: string;
	/** Worktrees beyond the one named. */
	extra: number;
}

/** Keep part of the run ID so different tasks with the same worker name stay distinct. */
export const shortBranch = (branch: string) => branch.replace(/^aw\/run-([a-f0-9]{6})[a-f0-9-]+\//, 'aw/$1/');

const folder = (text: string): Location => ({ kind: 'folder', text, full: text, extra: 0 });

export function locationOf(run: RunSummary): Location {
	const space = run.workspace;
	if (space.mode === 'none') return folder('Project folder');
	if (space.mode === 'shared') {
		if (!space.branch) return folder('Shared checkout');
		return { kind: 'branch', text: `${space.branch} · shared`, full: `${space.branch} (shared checkout)`, extra: 0 };
	}
	const main = space.trees.find((t) => t.kind === 'integration') ?? space.trees[0];
	if (main) return { kind: 'branch', text: shortBranch(main.branch), full: main.branch, extra: space.trees.length - 1 };
	if (space.removed) return folder('Worktrees removed');
	if (!space.writes) return folder('Read only');
	// Worktrees are created when an agent first needs one.
	return folder(isOver(run) ? 'No worktree used' : 'Worktree pending');
}

export interface Item {
	key: string;
	title: string;
	projectId: string | null;
	bucket: Bucket;
	label: string;
	time: number;
	run: RunSummary | null;
	draft: TaskDraft | null;
}

export const draftTitle = (prompt: string) => {
	const first = prompt.trim().split('\n')[0]?.trim() ?? '';
	return first ? (first.length > 80 ? `${first.slice(0, 79)}…` : first) : 'Untitled draft';
};

const EXECUTION = { solo: 'Solo', auto: 'Auto', workflow: 'Workflow' };

export function itemsOf(runs: RunSummary[], drafts: TaskDraft[], activity: (runId: string) => Activity): Item[] {
	return [
		...runs.map((run): Item => {
			const now = activity(run.id);
			return {
				key: run.id,
				title: run.title,
				projectId: run.projectId,
				bucket: bucketOf(run, now),
				label: stateLabel(run, now),
				time: run.updatedAt,
				run,
				draft: null
			};
		}),
		...drafts.map((draft): Item => ({
			key: draft.id,
			title: draftTitle(draft.prompt),
			projectId: draft.projectId,
			bucket: 'drafts',
			label: draft.custom ? 'Custom team' : EXECUTION[draft.execution],
			time: draft.updatedAt,
			run: null,
			draft
		}))
	].sort((a, b) => b.time - a.time);
}

export function matches(item: Item, query: string, projectName: string): boolean {
	const wanted = query.trim().toLowerCase();
	if (!wanted) return true;
	const trees = item.run?.workspace.trees.map((t) => t.branch).join(' ') ?? '';
	const branch = item.run ? locationOf(item.run).full : 'draft';
	return [item.title, item.label, projectName, branch, trees, item.run?.prompt ?? item.draft?.prompt ?? ''].join(' ').toLowerCase().includes(wanted);
}

export interface Group {
	id: string;
	label: string;
	tone: string;
	items: Item[];
}

const PROJECT_TONES = ['#a997ff', '#64bdfa', '#f59483', '#75d2ad', '#edb96a', '#e590c4'];
export const projectTone = (projects: Project[], id: string | null) => {
	const at = projects.findIndex((p) => p.id === id);
	return at < 0 ? '#b4b5be' : PROJECT_TONES[at % PROJECT_TONES.length];
};

export function groupItems(items: Item[], by: 'project' | 'status', projects: Project[]): Group[] {
	if (by === 'status') {
		return BUCKETS.map((b) => ({ id: b.id, label: b.label, tone: b.tone, items: items.filter((i) => i.bucket === b.id) }));
	}
	const known = new Set(projects.map((p) => p.id));
	return [
		...projects.map((p) => ({ id: p.id, label: p.name, tone: projectTone(projects, p.id), items: items.filter((i) => i.projectId === p.id) })),
		{ id: 'none', label: 'No project', tone: '#b4b5be', items: items.filter((i) => !i.projectId || !known.has(i.projectId)) }
	].filter((g) => g.items.length);
}
