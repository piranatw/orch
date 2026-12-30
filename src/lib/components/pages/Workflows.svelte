<script lang="ts">
	import Workflow_ from '@lucide/svelte/icons/workflow';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import type { Workflow } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import RoutingPreview from '$lib/components/team/RoutingPreview.svelte';
	import TeamPanel from '$lib/components/team/TeamEditor.svelte';

	let workflows = $state<Workflow[]>([]);
	let current = $state<Workflow | null>(null);
	let importer: HTMLInputElement;

	const load = () => attempt(async () => (workflows = await api('GET', '/api/workflows')));
	$effect(() => {
		void ui.version.workflow;
		void load();
	});

	const select = (workflow: Workflow) => (current = structuredClone($state.snapshot(workflow)) as Workflow);

	async function save() {
		await attempt(async () => {
			const saved = await api('PUT', `/api/workflows/${current!.id}`, { name: current!.name, description: current!.description, definition: $state.snapshot(current!.definition) });
			ui.notify(`Saved ${saved.name} as version ${saved.version}. Earlier runs keep the version they used.`);
			current = saved;
			await load();
		});
	}
	async function duplicate() {
		const name = await ui.ask({ title: 'Name for the copy', value: `${current!.name} copy`, confirm: 'Create' });
		if (!name) return;
		await attempt(async () => {
			const saved = await api('POST', '/api/workflows', { name, description: current!.description, definition: $state.snapshot(current!.definition) });
			await load();
			select(saved);
		});
	}
	async function remove() {
		if (!(await ui.confirm(`Delete preset ${current!.name}?`, 'Past runs keep their own copy of the team.', 'Delete'))) return;
		await attempt(async () => {
			await api('DELETE', `/api/workflows/${current!.id}`);
			current = null;
			await load();
		});
	}
	async function setDefault() {
		if (!ui.project) return ui.notify('Select a project in the Workspace first', true);
		await attempt(async () => {
			await api('PUT', `/api/projects/${ui.projectId}`, { defaultWorkflowId: current!.id, defaultDefinition: null });
			await ui.reload();
			ui.notify(`${current!.name} is now the default for ${ui.project!.name}`);
		});
	}
	async function exportAll() {
		await attempt(async () => {
			const data = await api('GET', '/api/workflows/export');
			const link = document.createElement('a');
			link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
			link.download = 'orch-workflows.json';
			link.click();
			URL.revokeObjectURL(link.href);
		});
	}
	async function importFile(file: File | undefined) {
		if (!file) return;
		await attempt(async () => {
			const added = await api('POST', '/api/workflows/import', JSON.parse(await file.text()));
			ui.notify(`Imported ${added.length} preset(s)`);
			await load();
		});
		importer.value = '';
	}
</script>

<div class="flex h-full max-md:flex-col">
	<aside class="bg-surface border-border w-64 shrink-0 overflow-auto border-r p-2 max-md:h-40 max-md:w-full max-md:border-b">
		<div class="panel-title px-2">Saved teams</div>
		{#each workflows as workflow (workflow.id)}
			<button class="row flex-col items-start !gap-0 !py-1.5" aria-current={current?.id === workflow.id} onclick={() => select(workflow)}>
				<span class="font-medium">{workflow.name}</span>
				<span class="hint text-xs">v{workflow.version}{workflow.builtin ? ' · built in' : ''}</span>
			</button>
		{/each}
		<div class="mt-3 flex gap-2 px-1">
			<Button size="xs" variant="outline" onclick={exportAll}>Export</Button>
			<Button size="xs" variant="outline" onclick={() => importer.click()}>Import</Button>
			<input type="file" accept="application/json" class="hidden" bind:this={importer} onchange={(e) => importFile(e.currentTarget.files?.[0])} />
		</div>
	</aside>
	<div class="min-w-0 flex-1 overflow-auto p-6">
		{#if current}
			<div class="mx-auto flex max-w-4xl flex-col gap-3">
				<PageHeader title={current.name} description="Change who does what, then save. Past tasks keep the version they used." />
				<div class="flex flex-wrap gap-2">
					<label class="field w-64"><span>Name</span><input class="control" bind:value={current.name} /></label>
					<label class="field min-w-0 flex-1"><span>Description</span><input class="control" bind:value={current.description} /></label>
				</div>
				<TeamPanel bind:definition={current.definition} />
				<RoutingPreview definition={current.definition} />
				<p class="hint">Instructions and limits for this team are on the Harness page.</p>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="ghost" onclick={duplicate}>Duplicate</Button>
					{#if !current.builtin}<Button variant="destructive" onclick={remove}>Delete</Button>{/if}
					<Button variant="outline" onclick={setDefault}>Set project default</Button>
					<Button onclick={save}>Save new version</Button>
				</div>
			</div>
		{:else}
			<div class="mx-auto flex max-w-4xl flex-col gap-4">
				<PageHeader title="Workflows" description="A saved team is a reusable choice of who plans, builds and reviews." />
				<EmptyState icon={Workflow_} title="Choose a team on the left" text="The built-in ones are a good start. Make a copy to change one without losing the original." />
			</div>
		{/if}
	</div>
</div>
