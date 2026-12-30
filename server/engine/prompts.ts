// Text given to agents. Provider-neutral: the same contract applies to every role filler.

import type { RoleSpec, WorkflowDefinition } from '../../shared/types.ts';

export interface PromptContext {
	definition: WorkflowDefinition;
	role: RoleSpec;
	kind: string;
	round: number;
	request: string;
	attachments: string[];
	title: string;
	/** Why an earlier attempt at this step was cut off; empty on the first attempt. */
	cutOff: string;
	instructions: string;
	files: string[];
	skills: string;
	memory: string;
	intake: string;
	handoffs: string;
	evidence: string;
	/** Where the combined changes are, when that is not the working directory. */
	changesAt: string | null;
	messages: string[];
	childResults: string;
	canSpawn: boolean;
	/** True while the user has not approved a plan. */
	planning: boolean;
	approvedPlan: string;
}

const json = (example: string) => `End your reply with one fenced JSON block in exactly this shape:\n\`\`\`json\n${example}\n\`\`\``;

const CONTRACTS: Record<string, string> = {
	intake: json('{"requirements": ["..."], "acceptance_criteria": ["..."]}'),
	plan: json('{"assignments": [{"worker": "<worker id>", "title": "...", "instructions": "...", "files": ["relative/path"]}]}'),
	implement: json(
		'{"status": "ready_for_review", "summary": "...", "files_changed": [], "decisions": [], "checks": [{"command": "...", "exit_code": 0}], "risks": [], "pending": []}'
	),
	review: json('{"verdict": "approved | changes_requested", "summary": "...", "corrections": [{"worker": "<worker id>", "instructions": "..."}]}'),
	verify: json('{"verdict": "verified | needs_changes", "answer": "plain-English report to the user", "corrections": [{"worker": "<worker id>", "instructions": "..."}]}')
};

const section = (title: string, body: string) => (body.trim() ? `## ${title}\n${body.trim()}` : '');

export function buildPrompt(c: PromptContext): string {
	const { team, policies } = c.definition;
	const stage = c.kind;
	const workers = team.workers.map((w) => `- worker id: ${w.id} (${w.name})${w.skills.length ? `, skills: ${w.skills.join(', ')}` : ''}`);

	const duty: Record<string, string> = {
		propose:
			'Investigate without changing anything and propose a plan in Markdown: the goal, the steps, the files likely to change, the checks to run, risks and open questions. Do not edit files or start other agents. Nothing is carried out until the user approves your plan.',
		intake: 'Restate the requirements and testable acceptance criteria. Do not implement anything.',
		plan: `Plan the work and assign it to the workers below. Do not edit files yourself. ${policies.delegationRules}`,
		implement: 'Do your assignment in the working directory. Run the relevant checks and report them truthfully.',
		correct: 'Apply the corrections below in your working directory, rerun the checks and report again.',
		review: `Review the changes. Do not edit files. ${policies.reviewPolicy}`,
		verify: `Inspect the actual changes and check results before answering; do not rely on summaries. ${policies.completionCriteria} Do not edit files.`,
		solo: 'Handle the whole task yourself. Verify your work, then answer the user in plain English, saying what you checked and what you did not.',
		spawned: 'Do the task you were given and report the result.',
		message: 'Respond to the message below.'
	};

	return [
		`You are the ${c.role.kind} ("${c.role.name}") in a multi-agent run managed by Agent Workspace.\nSTAGE: ${stage}\nROLE: ${c.role.id}\nROUND: ${c.round}`,
		c.role.instructions,
		!c.planning && c.role.permission === 'auto'
			? 'Proceed independently within your assigned role and permissions. Report blockers if a required action is denied. Never bypass approvals or safeguards.'
			: '',
		duty[stage] ?? '',
		c.cutOff
			? section('This step was already started', `${c.cutOff}\nPart of it may already be done. Check the current state first, keep what is done and do only what is missing.`)
			: '',
		c.planning && stage === 'message'
			? 'The plan is not approved yet. Change nothing. Answer the message, then give the complete updated plan: your reply replaces the plan the user is asked to approve.'
			: '',
		c.skills,
		section('Project memory', c.memory),
		section("User's request", c.request),
		section('Attached files', c.attachments.join('\n')),
		section('Plan approved by the user', c.approvedPlan),
		section('Requirements and acceptance criteria', c.intake),
		stage === 'plan' ? section('Available workers', workers.join('\n')) : '',
		stage === 'review' || stage === 'verify' ? section('Workers', workers.join('\n')) : '',
		c.instructions || c.files.length
			? section(
					stage === 'correct' ? 'Corrections' : `Your assignment: ${c.title}`,
					`${c.instructions}${c.files.length ? `\nFiles you own: ${c.files.join(', ')}. Do not edit files owned by others.` : ''}`
				)
			: '',
		section('Worker reports', c.handoffs),
		section('Evidence measured by the application', c.evidence),
		c.changesAt ? `The combined changes are checked out at: ${c.changesAt}\nRead files and run checks there.` : '',
		section('Messages for you', c.messages.join('\n\n')),
		section('Results from agents you started', c.childResults),
		c.canSpawn
			? 'If the agent_workspace tools are available you may delegate with spawn_agent. After spawning, end your turn: you will be resumed with the results.'
			: '',
		CONTRACTS[stage === 'correct' ? 'implement' : stage] ?? ''
	]
		.filter(Boolean)
		.join('\n\n');
}

export const REPAIR = (kind: string, roleId: string, round: number) =>
	[
		`STAGE: ${kind}\nROLE: ${roleId}\nROUND: ${round}`,
		'Your previous reply did not contain the required JSON block. Do not redo the work. Reply with only that block.',
		CONTRACTS[kind === 'correct' ? 'implement' : kind] ?? ''
	].join('\n\n');
