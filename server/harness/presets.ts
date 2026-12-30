// Built-in examples. They are editable starting points: no provider owns a role.

import {
	DEFAULT_POLICIES,
	PROVIDER_LABEL,
	type Policies,
	type Provider,
	type RoleKind,
	type RoleSpec,
	type Team,
	type WorkflowDefinition
} from '../../shared/types.ts';

export const ROLE_INSTRUCTIONS: Record<RoleKind, string> = {
	orchestrator:
		'You own the original requirements, acceptance criteria and the final answer. Verify claims against the diff and command results. Explain the outcome in plain English.',
	planner:
		'Break the work into small, independent assignments with explicit files. Launch only the workers that are needed.',
	implementer:
		'Investigate the relevant source before editing. Implement only your assignment, run appropriate tests and report honestly, including what you did not verify.',
	reviewer:
		'Review the diff and test evidence against the acceptance criteria. Request specific corrections; do not rewrite the code yourself.'
};

const NEON = 'gemini-4-neon-medium';

export function role(id: string, kind: RoleKind, provider: Provider, name?: string, model?: string): RoleSpec {
	return {
		id,
		kind,
		provider,
		name: name ?? `${kind[0].toUpperCase()}${kind.slice(1)}`,
		machineId: 'local',
		model: model ?? (provider === 'antigravity' ? NEON : ''),
		reasoning: '',
		skills: [],
		instructions: ROLE_INSTRUCTIONS[kind]
	};
}

function definition(team: Partial<Team> & Pick<Team, 'orchestrator'>, policies: Partial<Policies> = {}): WorkflowDefinition {
	return {
		team: { mode: 'team', planner: null, workers: [], reviewer: null, fastPath: false, ...team },
		policies: { ...DEFAULT_POLICIES, ...policies }
	};
}

const solo = (provider: Provider) => ({
	id: `solo-${provider}`,
	name: `Solo ${PROVIDER_LABEL[provider]}`,
	description: 'One agent handles the task directly.',
	definition: definition({ mode: 'solo', orchestrator: role('orchestrator', 'orchestrator', provider) })
});

export const BUILTIN_WORKFLOWS: { id: string; name: string; description: string; definition: WorkflowDefinition }[] = [
	{
		id: 'codex-gemini-claude',
		name: 'Codex → Antigravity → Claude',
		description: 'Codex orchestrates, Antigravity plans and reviews, Claude implements.',
		definition: definition({
			orchestrator: role('orchestrator', 'orchestrator', 'codex'),
			planner: role('planner', 'planner', 'antigravity'),
			workers: [role('worker-1', 'implementer', 'claude', 'Backend'), role('worker-2', 'implementer', 'claude', 'Frontend and tests')],
			reviewer: role('reviewer', 'reviewer', 'antigravity')
		})
	},
	{
		id: 'claude-codex-gemini',
		name: 'Claude → Codex → Antigravity',
		description: 'Claude orchestrates, Codex implements, Antigravity reviews.',
		definition: definition({
			orchestrator: role('orchestrator', 'orchestrator', 'claude'),
			workers: [role('worker-1', 'implementer', 'codex', 'Implementer')],
			reviewer: role('reviewer', 'reviewer', 'antigravity')
		})
	},
	{
		id: 'fast-path',
		name: 'Fast path (Codex → Claude → Codex)',
		description: 'Two providers, no planning or separate review. For small tasks.',
		definition: definition({
			orchestrator: role('orchestrator', 'orchestrator', 'codex'),
			workers: [role('worker-1', 'implementer', 'claude', 'Implementer')],
			fastPath: true
		})
	},
	solo('codex'),
	solo('antigravity'),
	solo('claude'),
	{
		id: 'manual',
		name: 'Manual sessions',
		description: 'Interactive terminals that you drive yourself; no automatic delegation.',
		definition: definition({
			mode: 'manual',
			orchestrator: role('orchestrator', 'orchestrator', 'codex'),
			workers: [role('worker-1', 'implementer', 'claude', 'Claude'), role('worker-2', 'implementer', 'antigravity', 'Antigravity')]
		})
	},
	{
		id: 'blank',
		name: 'Blank custom workflow',
		description: 'Start from one orchestrator and one worker.',
		definition: definition({
			orchestrator: role('orchestrator', 'orchestrator', 'codex'),
			workers: [role('worker-1', 'implementer', 'codex', 'Implementer')]
		})
	}
];
