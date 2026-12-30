import { describe, expect, it } from 'vitest';
import { firstStep, nextStep, type StageResults } from '../../server/engine/flow.ts';
import { extractJson, parseAs } from '../../server/engine/parse.ts';
import { BUILTIN_WORKFLOWS } from '../../server/harness/presets.ts';

const preset = (id: string) => structuredClone(BUILTIN_WORKFLOWS.find((w) => w.id === id)!.definition);
const results = (patch: Partial<StageResults> = {}): StageResults => ({ problems: [], activeWorkers: ['worker-1', 'worker-2'], ...patch });
const kinds = (step: ReturnType<typeof firstStep>) => (step.type === 'tasks' ? step.tasks.map((t) => `${t.kind}:${t.role.id}`) : step.type);

describe('workflow transitions', () => {
	const full = preset('codex-gemini-claude');

	it('starts according to the optional stages', () => {
		expect(kinds(firstStep(full))).toEqual(['intake:orchestrator']);
		expect(kinds(firstStep(preset('claude-codex-gemini')))).toEqual(['plan:orchestrator']);
		expect(kinds(firstStep(preset('fast-path')))).toEqual(['implement:worker-1']);
		expect(kinds(firstStep(preset('solo-claude')))).toEqual(['solo:orchestrator']);
	});

	it('routes planner to assigned workers only, combining repeats and ignoring unknown ids', () => {
		expect(kinds(nextStep(full, 'intake', 0, results()))).toEqual(['plan:planner']);
		const assignment = (worker: string) => ({ worker, title: 't', instructions: 'i', files: [] });
		const step = nextStep(full, 'plan', 0, results({ assignments: [assignment('worker-2'), assignment('worker-2'), assignment('ghost')] }));
		expect(kinds(step)).toEqual(['implement:worker-2']);
		expect(nextStep(full, 'plan', 0, results({ assignments: [assignment('ghost')] })).type).toBe('fail');
	});

	it('reviews, or goes straight to verification when review is skipped', () => {
		expect(kinds(nextStep(full, 'implement', 0, results()))).toEqual(['review:reviewer']);
		expect(kinds(nextStep(preset('fast-path'), 'implement', 0, results()))).toEqual(['verify:orchestrator']);
	});

	it('sends corrections to the named workers', () => {
		const step = nextStep(full, 'review', 0, results({ approved: false, corrections: [{ worker: 'worker-2', instructions: 'fix it' }] }));
		expect(kinds(step)).toEqual(['correct:worker-2']);
		expect(step.type === 'tasks' && step.round).toBe(1);
	});

	it('never approves over a failed check', () => {
		expect(kinds(nextStep(full, 'review', 0, results({ approved: true, problems: ['check failed'] })))).toEqual(['correct:worker-1', 'correct:worker-2']);
		expect(kinds(nextStep(full, 'verify', 0, results({ approved: true, problems: ['check failed'] })))).toContain('correct:worker-1');
		expect(nextStep(full, 'verify', 0, results({ approved: true, answer: 'ok' }))).toEqual({ type: 'complete', answer: 'ok' });
	});

	it('stops when the correction budget is used up and says what is outstanding', () => {
		const step = nextStep(full, 'verify', full.policies.maxCorrectionRounds, results({ approved: false, problems: ['tests fail'] }));
		expect(step).toMatchObject({ type: 'fail', blocker: expect.stringContaining('tests fail') });
	});

	it('corrects solo runs when checks fail', () => {
		const solo = preset('solo-codex');
		expect(kinds(nextStep(solo, 'solo', 0, results({ problems: ['x'] })))).toEqual(['solo:orchestrator']);
		expect(nextStep(solo, 'solo', 0, results({ answer: 'done' }))).toEqual({ type: 'complete', answer: 'done' });
	});
});

describe('reading agent results', () => {
	it('takes the last JSON block, with or without a fence', () => {
		expect(extractJson('a {"x":1} b\n```json\n{"x":2}\n```')).toEqual({ x: 2 });
		expect(extractJson('Verdict: {"verdict":"approved","summary":"has } brace"} done')).toEqual({ verdict: 'approved', summary: 'has } brace' });
		expect(extractJson('no json here')).toBeNull();
	});

	it('rejects a verdict outside the contract', () => {
		expect(parseAs('review', '{"verdict":"looks fine"}')).toBeNull();
		expect(parseAs('verify', '{"verdict":"verified","answer":"yes"}')?.answer).toBe('yes');
	});
});
