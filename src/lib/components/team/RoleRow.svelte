<script lang="ts">
	import Copy from '@lucide/svelte/icons/copy';
	import Trash from '@lucide/svelte/icons/trash-2';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { PROVIDERS, PROVIDER_LABEL, type RoleSpec, type Skill } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { ROLE_HELP } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';

	let {
		role = $bindable(),
		title,
		skills,
		problems = [],
		onduplicate,
		onremove
	}: {
		role: RoleSpec;
		title: string;
		skills: Skill[];
		problems?: string[];
		onduplicate?: () => void;
		onremove?: () => void;
	} = $props();

	let more = $state(false);
	const machine = $derived(ui.machines.find((m) => m.id === role.machineId));
	const cliFor = (provider: string) => machine?.clis?.find((c) => c.provider === provider);
	const cli = $derived(cliFor(role.provider));
	const model = $derived(cli?.models.find((m) => m.id === role.model));
	const efforts = $derived(model?.reasoning ?? [...new Set(cli?.models.flatMap((m) => m.reasoning ?? []) ?? [])]);
	const several = $derived(ui.machines.length > 1);
	// Only implementers are told apart by name; the other roles are one of a kind.
	const named = $derived(title === 'Implementer' || title === 'Terminal');

	// Each machine is inspected separately the first time it is chosen.
	let asked = '';
	$effect(() => {
		if (machine && !machine.clis && asked !== machine.id) {
			asked = machine.id;
			void attempt(() => api('POST', `/api/machines/${machine.id}/detect`).then(() => ui.reload()));
		}
	});
</script>

<div class="border-border border-t py-3" role="group" aria-label={title}>
	<div class="grid items-start gap-2 @xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_auto] {several ? '@3xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_auto]' : ''}">
		<div class="min-w-0">
			{#if named}
				<input class="control w-full font-medium" aria-label="Name" bind:value={role.name} />
			{:else}
				<p class="min-h-8 pt-1.5 leading-5 font-medium">{title}</p>
			{/if}
			<p class="hint text-xs">{ROLE_HELP[role.kind]}</p>
		</div>
		<div class="flex min-w-0 items-center gap-2">
			<ProviderIcon provider={role.provider} />
			<select aria-label="Provider" class="control w-full" bind:value={role.provider} onchange={() => ((role.model = ''), (role.reasoning = ''))}>
				{#each PROVIDERS as provider (provider)}
					{const info = $derived(cliFor(provider))}
					<option value={provider} disabled={info ? !info.available : false}>{PROVIDER_LABEL[provider]}{info && !info.available ? ' (not available here)' : ''}</option>
				{/each}
			</select>
		</div>
		<div class="min-w-0">
			{#if cli?.modelsListed}
				<select class="control w-full" aria-label="Model" bind:value={role.model} onchange={() => (role.reasoning = '')}>
					<option value="">Default model</option>
					{#each cli.models as m (m.id)}<option value={m.id}>{m.label}</option>{/each}
					{#if role.model && !model}<option value={role.model}>{role.model} (not available here)</option>{/if}
				</select>
			{:else}
				<input class="control w-full" aria-label="Model" bind:value={role.model} placeholder="Default model" list="models-{role.id}" />
				<datalist id="models-{role.id}">{#each cli?.models ?? [] as m (m.id)}<option value={m.id}>{m.label}</option>{/each}</datalist>
			{/if}
		</div>
		{#if several}
			<select aria-label="Machine" class="control w-full" bind:value={role.machineId} onchange={() => ((role.model = ''), (role.cwd = undefined))}>
				{#each ui.machines as m (m.id)}<option value={m.id}>{m.name}</option>{/each}
			</select>
		{/if}
		<button type="button" class="text-muted-foreground hover:text-foreground hover:bg-muted flex h-8 items-center gap-1 justify-self-start rounded-md px-2" aria-expanded={more} aria-label="More options for {role.name}" onclick={() => (more = !more)}>
			More <ChevronDown class="size-3.5 {more ? 'rotate-180' : ''}" />
		</button>
	</div>

	{#each problems as problem (problem)}<p class="text-destructive mt-1" role="alert">{problem}</p>{/each}

	{#if more}
		<div class="bg-surface border-border mt-2 flex flex-col gap-3 rounded-lg border p-3">
			<div class="flex flex-wrap gap-3">
				{#if !named}<label class="field w-48"><span>Name</span><input class="control" bind:value={role.name} /></label>{/if}
				<label class="field w-48"><span>Reasoning effort</span>
					{#if efforts.length}
						<select class="control" bind:value={role.reasoning}>
							<option value="">Default</option>
							{#each efforts as effort (effort)}<option>{effort}</option>{/each}
						</select>
					{:else}
						<input class="control" bind:value={role.reasoning} placeholder={cli && !cli.capabilities.reasoningSetting ? 'Not supported' : 'Default'} disabled={cli ? !cli.capabilities.reasoningSetting : false} />
					{/if}
				</label>
			</div>
			<label class="field"><span>Folder (empty means the project folder)</span><input class="control mono" value={role.cwd ?? ''} onchange={(e) => (role.cwd = e.currentTarget.value || undefined)} /></label>
			<label class="field"><span>Instructions for this role</span><textarea class="control" rows="4" bind:value={role.instructions}></textarea></label>
			<div class="field"><span>Skills</span>
				<div class="flex max-h-28 flex-wrap gap-x-3 gap-y-1 overflow-auto">
					{#each skills.filter((s) => s.enabled && s.machineId === role.machineId) as skill (skill.id)}
						<label class="flex items-center gap-1.5" title={skill.compatibility[role.provider]?.notes.join(' ')}>
							<input type="checkbox" checked={role.skills.includes(skill.id)} onchange={(e) => (role.skills = e.currentTarget.checked ? [...role.skills, skill.id] : role.skills.filter((s) => s !== skill.id))} />
							{skill.name}{skill.compatibility[role.provider]?.level === 'adapt' ? ' (needs adapting)' : ''}
						</label>
					{:else}
						<span class="hint">No skills added for this machine yet.</span>
					{/each}
				</div>
			</div>
			{#each PROVIDERS as provider (provider)}
				{const info = $derived(cliFor(provider))}
				{#if info && !info.available}
					<p class="hint">{PROVIDER_LABEL[provider]} is off on {machine?.name}: {info.error ?? 'the tool was not found'}</p>
				{/if}
			{/each}
			{#if cli?.capabilities.notes.length}
				<ul class="hint list-disc pl-4">{#each cli.capabilities.notes as note (note)}<li>{note}</li>{/each}</ul>
			{/if}
			{#if onduplicate || onremove}
				<div class="flex gap-4">
					{#if onduplicate}<button type="button" class="hint hover:text-foreground flex items-center gap-1.5" aria-label="Duplicate {role.name}" onclick={onduplicate}><Copy class="size-4" strokeWidth={1.5} />Duplicate</button>{/if}
					{#if onremove}<button type="button" class="text-destructive flex items-center gap-1.5" aria-label="Remove {role.name}" onclick={onremove}><Trash class="size-4" strokeWidth={1.5} />Remove</button>{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>
