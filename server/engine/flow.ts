// The workflow state machine as a pure function of the definition, the finished stage
// and its results. No providers, database or UI.

import type { RoleSpec, WorkflowDefinition } from '../../shared/types.ts';

export type Stage = 'intake' | 'plan' | 'implement' | 'review' | 'verify' | 'solo' | 'done';

export interface TaskSpec {
	kind: 'intake' | 'plan' | 'implement' | 'correct' | 'review' | 'verify' | 'solo';
	role: RoleSpec;
	title: string;
	instructions: string;
	files: string[];
}

export interface Assignment {
	worker: string;
	title: string;
	instructions: string;
	files: string[];
}

export interface Correction {
	worker: string;
	instructions: string;
}

export interface StageResults {
	assignments?: Assignment[];
	/** Verdict of the review or verification that just finished. */
	approved?: boolean;
	corrections?: Correction[];
	answer?: string;
	/** Failed checks and integration conflicts measured by the engine. */
	problems: string[];
	/** Workers that were given work, for corrections that name nobody. */
	activeWorkers: string[];
}

export type Step =
	| { type: 'tasks'; stage: Stage; round: number; tasks: TaskSpec[] }
	| { type: 'complete'; answer: string }
	| { type: 'fail'; blocker: string };

const task = (kind: TaskSpec['kind'], role: RoleSpec, title: string, instructions = '', files: string[] = []): TaskSpec => ({
	kind,
	role,
	title,
	instructions,
	files
});

const tasks = (stage: Stage, round: number, list: TaskSpec[]): Step => ({ type: 'tasks', stage, round, tasks: list });

export const plannerOf = (definition: WorkflowDefinition) => definition.team.planner ?? definition.team.orchestrator;

export function firstStep(definition: WorkflowDefinition): Step {
	const { team } = definition;
	if (team.mode === 'solo') return tasks('solo', 0, [task('solo', team.orchestrator, 'Handle the task')]);
	if (team.fastPath) {
		// Without a planner every worker would receive the same task, so only the first does.
		const [worker] = team.workers;
		return tasks('implement', 0, [task('implement', worker, 'Implement the task')]);
	}
	if (team.planner) return tasks('intake', 0, [task('intake', team.orchestrator, 'Define requirements and acceptance criteria')]);
	return tasks('plan', 0, [task('plan', team.orchestrator, 'Plan and assign the work')]);
}

export function nextStep(definition: WorkflowDefinition, stage: Stage, round: number, results: StageResults): Step {
	const { team, policies } = definition;
	const verify = () => tasks('verify', round, [task('verify', team.orchestrator, 'Verify the result and report')]);

	const correct = (): Step => {
		const outstanding = [
			...results.problems,
			...(results.corrections ?? []).map((c) => `${c.worker}: ${c.instructions}`)
		];
		if (round >= policies.maxCorrectionRounds) {
			return {
				type: 'fail',
				blocker: `The correction budget of ${policies.maxCorrectionRounds} round(s) is used up. Outstanding: ${outstanding.join(' | ') || 'the reviewer did not approve'}`
			};
		}
		const next = round + 1;
		if (team.mode === 'solo') {
			return tasks('solo', next, [task('solo', team.orchestrator, `Correction ${next}`, outstanding.join('\n'))]);
		}
		const named = (results.corrections ?? []).filter((c) => team.workers.some((w) => w.id === c.worker));
		const active = results.activeWorkers.length ? results.activeWorkers : [team.workers[0].id];
		const targets = named.length ? [...new Set(named.map((c) => c.worker))] : active;
		return tasks(
			'implement',
			next,
			targets.map((id) => {
				const worker = team.workers.find((w) => w.id === id)!;
				const asked = named.filter((c) => c.worker === id).map((c) => c.instructions);
				return task('correct', worker, `Correction ${next}`, [...asked, ...results.problems].join('\n') || 'The result was not approved; re-check your work.');
			})
		);
	};

	switch (stage) {
		case 'intake':
			return tasks('plan', 0, [task('plan', plannerOf(definition), 'Plan and assign the work')]);
		case 'plan': {
			const chosen = (results.assignments ?? []).filter((a) => team.workers.some((w) => w.id === a.worker));
			if (!chosen.length) return { type: 'fail', blocker: 'The plan assigned no work to any configured worker' };
			// One task per worker: several assignments to the same worker are combined.
			const ids = [...new Set(chosen.map((a) => a.worker))];
			return tasks(
				'implement',
				0,
				ids.map((id) => {
					const mine = chosen.filter((a) => a.worker === id);
					return task(
						'implement',
						team.workers.find((w) => w.id === id)!,
						mine.map((a) => a.title).join('; '),
						mine.map((a) => a.instructions).join('\n\n'),
						mine.flatMap((a) => a.files)
					);
				})
			);
		}
		case 'implement':
			return team.reviewer
				? tasks('review', round, [task('review', team.reviewer, 'Review the changes')])
				: verify();
		case 'review':
			// A failed check outranks an approval.
			return results.approved && !results.problems.length ? verify() : correct();
		case 'verify':
			return results.approved && !results.problems.length ? { type: 'complete', answer: results.answer ?? '' } : correct();
		case 'solo':
			return results.problems.length ? correct() : { type: 'complete', answer: results.answer ?? '' };
		default:
			return { type: 'fail', blocker: `Unknown stage ${stage}` };
	}
}
