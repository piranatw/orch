import type { Provider, RoleKind, RoleSpec, WorkflowDefinition } from '$shared/types';

/** A new role starts with the harness instructions used by the built-in preset. */
export function newRole(kind: RoleKind, definition: WorkflowDefinition, provider: Provider, machineId: string, instructions: string): RoleSpec {
	const taken = new Set([definition.team.orchestrator, definition.team.planner, ...definition.team.workers, definition.team.reviewer].map((r) => r?.id));
	let id: string = kind;
	if (kind === 'implementer') {
		let n = 1;
		while (taken.has(`worker-${n}`)) n++;
		id = `worker-${n}`;
	}
	const name = kind === 'implementer' ? `Worker ${id.split('-')[1]}` : kind[0].toUpperCase() + kind.slice(1);
	return { id, kind, name, machineId, provider, model: '', reasoning: '', skills: [], instructions };
}
