<script lang="ts">
	import Plus from '@lucide/svelte/icons/plus';
	import type { Skill, WorkflowDefinition } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { newRole } from '$lib/domain/team';
	import { ui } from '$lib/stores/state.svelte';
	import RoleRow from './RoleRow.svelte';

	let { definition = $bindable(), problems = [] }: { definition: WorkflowDefinition; problems?: { roleId: string; message: string }[] } = $props();
	let skills = $state<Skill[]>([]);
	let harness = $state<Record<string, string>>({});

	$effect(() => {
		void ui.version.skill;
		void attempt(async () => (skills = (await api('GET', '/api/skills')).skills));
		void attempt(async () => (harness = await api('GET', '/api/harness/roles')));
	});

	const team = $derived(definition.team);
	const issues = (id: string) => problems.filter((p) => p.roleId === id).map((p) => p.message);
	const add = (kind: 'planner' | 'implementer' | 'reviewer') =>
		newRole(kind, definition, team.orchestrator.provider, team.orchestrator.machineId, harness[kind] ?? '');

	const modes = [
		['team', 'A team', 'Plan, build and review'],
		['solo', 'One agent', 'Fastest for small tasks'],
		['manual', 'Terminals only', 'You drive each tool']
	] as const;
	function choose(mode: (typeof modes)[number][0]) {
		team.mode = mode;
		if (mode === 'team' && !team.workers.length) team.workers.push(add('implementer'));
	}
</script>

<div class="@container flex flex-col" data-testid="team-panel">
	<fieldset class="border-border mb-3 grid grid-cols-3 gap-0.5 rounded-lg border p-0.5">
		<legend class="sr-only">How should it run</legend>
		{#each modes as [mode, name, help] (mode)}
			<label class="has-focus-visible:outline-ring cursor-pointer rounded-md px-3 py-1.5 transition-colors has-focus-visible:outline-2 {team.mode === mode ? 'bg-accent' : 'text-muted-foreground hover:text-foreground'}">
				<input type="radio" class="sr-only" name="mode" checked={team.mode === mode} onchange={() => choose(mode)} />
				<span class="block font-medium">{name}</span>
				<span class="hint block text-xs">{help}</span>
			</label>
		{/each}
	</fieldset>

	<RoleRow bind:role={team.orchestrator} title={team.mode === 'team' ? 'Orchestrator' : 'Agent'} {skills} problems={issues(team.orchestrator.id)} />

	{#if team.mode !== 'solo'}
		{#if team.mode === 'team'}
			{#if team.planner}<RoleRow bind:role={team.planner} title="Planner" {skills} problems={issues(team.planner.id)} />{/if}
		{/if}
		{#each team.workers as worker, i (worker.id)}
			<RoleRow
				bind:role={team.workers[i]}
				title={team.mode === 'manual' ? 'Terminal' : 'Implementer'}
				{skills}
				problems={issues(worker.id)}
				onduplicate={() => team.workers.splice(i + 1, 0, { ...$state.snapshot(worker), id: add('implementer').id, name: `${worker.name} copy` })}
				onremove={team.workers.length > 1 || team.mode !== 'team' ? () => team.workers.splice(i, 1) : undefined}
			/>
		{/each}
		{#if team.mode === 'team' && team.reviewer}<RoleRow bind:role={team.reviewer} title="Reviewer" {skills} problems={issues(team.reviewer.id)} />{/if}

		<div class="border-border flex flex-wrap items-center gap-x-5 gap-y-2 border-t pt-3">
			<button type="button" class="hover:bg-muted flex items-center gap-1.5 rounded-md py-1 pr-2" onclick={() => team.workers.push(add('implementer'))}>
				<Plus class="size-4" strokeWidth={1.5} />{team.mode === 'manual' ? 'Add terminal' : 'Add implementer'}
			</button>
			{#if team.mode === 'team'}
				<span class="flex-1"></span>
				<label class="flex items-center gap-1.5" title="Without a planner the orchestrator plans">
					<input type="checkbox" checked={team.planner !== null} disabled={team.fastPath} onchange={(e) => (team.planner = e.currentTarget.checked ? add('planner') : null)} />
					Separate planner
				</label>
				<label class="flex items-center gap-1.5" title="Someone checks the changes before the task finishes">
					<input type="checkbox" checked={team.reviewer !== null} onchange={(e) => (team.reviewer = e.currentTarget.checked ? add('reviewer') : null)} />
					Review the work
				</label>
				<label class="flex items-center gap-1.5" title="The first implementer gets the task directly, with no planning step">
					<input type="checkbox" bind:checked={team.fastPath} />
					Skip planning
				</label>
			{/if}
		</div>
	{/if}
</div>
