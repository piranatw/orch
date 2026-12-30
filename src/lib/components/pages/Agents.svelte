<script lang="ts">
	import Network from '@lucide/svelte/icons/network';
	import { Button } from '$lib/components/ui/button';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import type { Run } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { dateTime, usageLabel } from '$lib/format';
	import { draft } from '$lib/stores/draft.svelte';
	import { ui } from '$lib/stores/state.svelte';
	import Status from '$lib/components/common/Status.svelte';
	import AgentTree from '$lib/components/tools/activity/AgentTree.svelte';

	let runs = $state<(Run & { usage: { total: number | null; partial: boolean } })[]>([]);
	let open = $state<Record<string, any>>({});
	let onlyActive = $state(false);

	$effect(() => {
		void ui.version.run;
		void ui.version.session;
		void ui.version.usage;
		void attempt(async () => {
			runs = await api('GET', '/api/runs');
			for (const run of runs.slice(0, 8)) {
				if (!['completed', 'failed', 'interrupted'].includes(run.status) || open[run.id]) open[run.id] = await api('GET', `/api/runs/${run.id}`);
			}
		});
	});

	const manual = $derived(ui.sessions.filter((s) => !s.runId));
	const shown = $derived(runs.filter((r) => ui.projectIds.has(r.projectId) && (!onlyActive || !['completed', 'failed', 'interrupted'].includes(r.status))));
	const toggle = (id: string) =>
		attempt(async () => {
			if (open[id]) delete open[id];
			else open[id] = await api('GET', `/api/runs/${id}`);
		});
</script>

<div class="h-full overflow-auto">
	<div class="mx-auto flex max-w-5xl flex-col gap-3 p-6">
		<PageHeader title="Agents" description="Every task and the agents that worked on it. Select a task to see them.">
			{#snippet actions()}
				<label class="flex items-center gap-1.5"><input type="checkbox" bind:checked={onlyActive} /> Only running</label>
			{/snippet}
		</PageHeader>
		{#each shown as run (run.id)}
			<section class="card">
				<div class="flex flex-wrap items-center gap-2">
					<button class="min-w-0 flex-1 truncate text-left font-medium" aria-expanded={!!open[run.id]} onclick={() => toggle(run.id)}>{run.title}</button>
					<Status status={run.status} />
					<span class="hint">{usageLabel(run.usage)} tokens · {dateTime(run.createdAt)}</span>
					<button class="link" onclick={() => ui.openRun(run.id, null, run.projectId)}>Open</button>
				</div>
				{#if open[run.id]}
					<div class="mt-2"><AgentTree sessions={open[run.id].sessions} usage={open[run.id].usage.sessions} detailed /></div>
				{/if}
			</section>
		{:else}
			<EmptyState icon={Network} title={onlyActive ? 'Nothing is running' : 'No agents yet'} text="Agents appear here once you run a task.">
				<Button onclick={() => draft.startDraft()}>New task</Button>
			</EmptyState>
		{/each}
		{#if manual.length}
			<section class="card">
				<h2 class="mb-1 font-medium">Terminals you opened yourself</h2>
				<AgentTree sessions={manual.filter((s) => !onlyActive || ['running', 'starting', 'disconnected'].includes(s.status))} detailed />
			</section>
		{/if}
	</div>
</div>
