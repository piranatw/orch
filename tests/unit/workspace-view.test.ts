// How the overview and the conversation describe states that are awkward to stage end to end.
import { describe, expect, it } from 'vitest';
import type { EventRecord, RunSummary, Session } from '../../shared/types.ts';
import { readable, threadOf } from '../../src/lib/domain/chat.ts';
import { bucketOf, locationOf, stateLabel } from '../../src/lib/domain/tasks.ts';

const idle = { asking: false, busy: false };

function run(patch: Partial<RunSummary> = {}, workspace: Partial<RunSummary['workspace']> = {}): RunSummary {
	return {
		status: 'completed',
		stage: 'done',
		blocker: null,
		gate: null,
		files: 2,
		problems: false,
		workspace: { mode: 'worktree', branch: 'main', trees: [], removed: false, applied: false, writes: true, ...workspace },
		...patch
	} as RunSummary;
}

describe('overview states', () => {
	it('separates what needs you from what is finished', () => {
		expect(bucketOf(run(), idle)).toBe('review');
		expect(bucketOf(run({}, { applied: true }), idle)).toBe('done');
		expect(bucketOf(run({}, { removed: true }), idle)).toBe('done');
		expect(bucketOf(run({ status: 'interrupted', blocker: 'Stopped by you' }), idle)).toBe('done');
		expect(bucketOf(run({ status: 'interrupted', blocker: 'The server restarted' }), idle)).toBe('attention');
		expect(bucketOf(run(), { asking: true, busy: false })).toBe('attention');
		expect(bucketOf(run(), { asking: false, busy: true })).toBe('running');
	});

	it('says whether a plan is waiting for you or being revised', () => {
		expect(stateLabel(run({ status: 'waiting_input', gate: 'approval' }), idle)).toBe('Review plan');
		expect(stateLabel(run({ status: 'running', gate: 'approval' }), idle)).toBe('Revising plan');
		expect(stateLabel(run({ status: 'running', gate: 'planning' }), idle)).toBe('Planning');
		expect(stateLabel(run({ problems: true }), idle)).toBe('Checks failed');
	});

	it('names no branch where there is none', () => {
		expect(locationOf(run({}, { mode: 'none' })).text).toBe('Project folder');
		expect(locationOf(run({}, { mode: 'shared', branch: null })).text).toBe('Shared checkout');
		expect(locationOf(run({ status: 'running' }, { writes: false })).text).toBe('Read only');
		expect(locationOf(run()).text).toBe('No worktree used');
	});
});

describe('conversation', () => {
	it('hides the result block agents end with, but keeps other JSON', () => {
		expect(readable('Done.\n```json\n{"status":"ready_for_review"}\n```')).toBe('Done.');
		expect(readable('{"verdict":"approved"}')).toBe('');
		const example = 'Use this:\n```json\n{"name":"x"}\n```';
		expect(readable(example)).toBe(example);
	});

	it('does not repeat a final answer and keeps replaced sessions in the same thread', () => {
		const event = (id: number, sessionId: string | null, type: string, payload: unknown) => ({ id, ts: id, sessionId, type, payload }) as EventRecord;
		const thread = threadOf({
			events: [
				event(1, null, 'request', { text: 'Go' }),
				event(2, 'old', 'message', { text: 'First try' }),
				event(3, 'new', 'message', { text: 'All done' }),
				event(4, null, 'report', { status: 'completed', answer: 'All done' })
			],
			sessions: ['old', 'new'].map((id) => ({ id, roleId: 'orchestrator', name: 'Lead' }) as Session),
			roleId: 'orchestrator',
			lead: true,
			queued: new Set()
		});
		expect(thread.map((e) => e.type)).toEqual(['you', 'agent', 'report']);
	});
});
