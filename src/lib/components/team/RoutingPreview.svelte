<script lang="ts">
	import Repeat from '@lucide/svelte/icons/repeat';
	import { PROVIDER_LABEL, type RoleSpec, type WorkflowDefinition } from '$shared/types';
	import { plural } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';

	let { definition }: { definition: WorkflowDefinition } = $props();
	const team = $derived(definition.team);

	const stages = $derived.by(() => {
		const o = team.orchestrator;
		if (team.mode === 'solo') return [{ label: 'Does the task', roles: [o] }];
		if (team.mode === 'manual') return [{ label: 'Terminals you drive yourself', roles: [o, ...team.workers] }];
		const list: { label: string; roles: RoleSpec[] }[] = [];
		if (!team.fastPath) {
			if (team.planner) list.push({ label: 'Read request', roles: [o] }, { label: 'Plan', roles: [team.planner] });
			else list.push({ label: 'Plan', roles: [o] });
		}
		list.push({ label: !team.fastPath && team.workers.length > 1 ? 'Build in parallel' : 'Build', roles: team.fastPath ? team.workers.slice(0, 1) : team.workers });
		if (team.reviewer) list.push({ label: 'Review', roles: [team.reviewer] });
		list.push({ label: 'Check and answer', roles: [o] });
		return list;
	});
	const rounds = $derived(definition.policies.maxCorrectionRounds);
</script>

<div data-testid="routing-preview">
	<ol class="flex flex-col">
		{#each stages as stage, i (i)}
			{#if i}<li aria-hidden="true" class="bg-input mx-4 h-3 w-px"></li>{/if}
			<li class="border-border bg-background rounded-lg border px-3 py-2">
				<p class="hint text-xs">{stage.label}</p>
				{#each stage.roles as role (role.id)}
					<p class="flex min-w-0 flex-wrap items-center gap-x-2">
						<ProviderIcon provider={role.provider} />
						<span class="shrink-0 font-medium">{role.name}</span>
						<span class="hint min-w-0 break-words" title="{PROVIDER_LABEL[role.provider]} · {role.model || 'default model'} · {ui.machineName(role.machineId)}">
							{PROVIDER_LABEL[role.provider]}{role.model ? ` · ${role.model}` : ''}{ui.machines.length > 1 ? ` · ${ui.machineName(role.machineId)}` : ''}
						</span>
					</p>
				{/each}
			</li>
		{/each}
	</ol>
	{#if team.mode === 'team'}
		<p class="hint mt-3 flex items-start gap-2">
			<Repeat class="mt-0.5 size-4 shrink-0" strokeWidth={1.5} />
			<span>If {team.reviewer ? 'the review or a check' : 'a check'} finds a problem, it goes back to the same implementer, at most {plural(rounds, 'time')}.</span>
		</p>
	{:else if team.mode === 'solo' && definition.policies.checkCommands.length}
		<p class="hint mt-3">A failed check goes back to the same agent, at most {plural(rounds, 'time')}.</p>
	{/if}
</div>
