<script lang="ts">
	import { onMount, tick } from 'svelte';
	import AlertCircle from '@lucide/svelte/icons/alert-circle';
	import FolderOpen from '@lucide/svelte/icons/folder-open';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import Terminal from '@lucide/svelte/icons/terminal';
	import { shortPath } from '$lib/format';
	import { composing, MOD, modKey, ownsKeys } from '$lib/keys';
	import { draft } from '$lib/draft.svelte';
	import { ui } from '$lib/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import PolicyFields from '$lib/components/app/PolicyFields.svelte';
	import Panel from './Panel.svelte';

	let promptEl = $state<HTMLTextAreaElement | null>(null);

	const project = $derived(ui.projects.find((p) => p.id === (draft.projectId ?? ui.projectId)) ?? ui.project);
	const hostName = $derived(project ? ui.machineName(project.machineId) : ui.machineName(ui.machineId));

	const blocked = $derived(
		!project
			? 'Choose a project folder first'
			: !draft.definition
				? 'Loading team…'
				: !draft.prompt.trim()
					? 'Describe what you want done'
					: draft.problems.length
						? 'Fix the unavailable tool or switch team'
						: ''
	);

	onMount(() => {
		void draft.ensureForProject(ui.projectId);
		void tick().then(() => promptEl?.focus());
	});

	$effect(() => {
		if (ui.projectId && ui.projectId !== draft.projectId) {
			void draft.ensureForProject(ui.projectId);
		}
	});

	$effect(() => {
		ui.screenCommands = [
			{ id: 'draft-start', label: 'Start task', hint: `${MOD} Enter`, run: () => !blocked && !draft.checking && void draft.launch() },
			{ id: 'draft-team', label: 'Change team', hint: draft.teamLabel, run: () => ui.open('team') },
			{ id: 'draft-folder', label: 'Choose project folder', hint: project ? shortPath(project.path) : hostName, run: () => void ui.openProject() },
			{ id: 'draft-back', label: 'Back to home', hint: 'Esc', run: () => ui.back() }
		];
	});

	async function start() {
		if (blocked || draft.checking || draft.launching) return;
		await draft.launch();
	}

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (composing(event) || ownsKeys(event.target)) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			ui.back();
			return;
		}
		if (event.key === 'Enter' && modKey(event) && !event.repeat) {
			event.preventDefault();
			void start();
		}
	}
</script>

<svelte:window onkeydown={onKey} />

<Panel
	primaryLabel={draft.launching ? 'Starting…' : 'Start task'}
	primaryKey={`${MOD} ↵`}
	onPrimary={() => void start()}
	primaryDisabled={!!blocked || draft.checking || draft.launching}
>
	{#snippet header()}
		<span class="text-foreground truncate text-xl leading-7 font-normal">{draft.title}</span>
	{/snippet}

	{#snippet headerRight()}
		<button
			type="button"
			class="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm transition-colors"
			onclick={() => ui.open('team')}
		>
			<span>Team</span>
			<span class="text-muted-foreground/50">/</span>
			<span class="text-foreground font-medium">{draft.teamLabel}</span>
		</button>
	{/snippet}

	<div class="flex flex-col divide-y divide-border">
		<div class="px-5 py-4">
			<label for="draft-prompt" class="sr-only">Task description</label>
			<textarea
				id="draft-prompt"
				bind:this={promptEl}
				bind:value={draft.prompt}
				rows="4"
				class="text-foreground placeholder:text-muted-foreground w-full resize-none bg-transparent text-base leading-6 outline-none"
				placeholder="Describe the task. Press {MOD} + Enter or click Start task when ready…"
			></textarea>
			{#if ui.attachments.length}
				<div class="text-muted-foreground mt-2 flex flex-wrap items-center gap-2 text-xs">
					<span class="mono">Attached: {ui.attachments.map(shortPath).join(', ')}</span>
					<button type="button" class="action-link" onclick={() => (ui.attachments = [])}>Clear</button>
				</div>
			{/if}
		</div>

		<div class="px-2 py-1.5">
			<button
				type="button"
				class="hover:bg-muted/70 flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors"
				onclick={() => void ui.openProject()}
			>
				<FolderOpen class="text-action size-4 shrink-0" strokeWidth={1.75} />
				<span class="text-foreground text-base font-medium">Folder</span>
				<span class="text-muted-foreground min-w-0 flex-1 truncate text-sm">
					{project ? `${hostName} / ${shortPath(project.path)}` : `No project folder selected (${hostName})`}
				</span>
				<span class="action-link shrink-0 text-sm">{project ? 'Change' : 'Open folder'}</span>
			</button>

			<button
				type="button"
				class="hover:bg-muted/70 flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors"
				onclick={() => ui.open('team')}
			>
				<SlidersHorizontal class="text-action size-4 shrink-0" strokeWidth={1.75} />
				<span class="text-foreground text-base font-medium">Team</span>
				<span class="text-muted-foreground min-w-0 flex-1 truncate text-sm">
					{draft.teamLabel === draft.summary ? draft.teamLabel : `${draft.teamLabel} · ${draft.summary}`}{draft.customized ? ' · This task only' : ''}
				</span>
				<span class="action-link shrink-0 text-sm">Change team</span>
			</button>

			{#if draft.definition}
				<div class="flex min-h-12 items-center gap-3 rounded-lg px-3 py-2">
					<Terminal class="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
					<label for="draft-check" class="text-foreground shrink-0 text-base font-medium">Check</label>
					<input
						id="draft-check"
						type="text"
						class="mono text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
						placeholder="Optional command that proves it works (e.g. npm test)"
						value={draft.definition.policies.checkCommands.join(' && ')}
						oninput={(e) => {
							// Kept on every keystroke: the start shortcut can be pressed from inside this field.
							const v = e.currentTarget.value;
							if (draft.definition) draft.definition.policies.checkCommands = v.trim() ? [v] : [];
						}}
					/>
				</div>
			{/if}
		</div>

		{#if draft.problems.length}
			<div class="px-5 py-3" role="alert">
				<ul class="text-destructive space-y-1 text-sm">
					{#each draft.problems as problem (problem.roleId + problem.message)}
						<li class="flex items-start gap-2">
							<AlertCircle class="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
							<span><strong>{problem.name}:</strong> {problem.message}</span>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if draft.definition}
			<details class="px-5 py-3">
				<summary class="text-muted-foreground hover:text-foreground text-sm font-medium">Limits and rules</summary>
				<div class="pt-3">
					<PolicyFields bind:policies={draft.definition.policies} commands={false} />
				</div>
			</details>
		{/if}

		<div class="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
			<span class="text-muted-foreground text-sm">
				{#if draft.checking}
					Checking tools…
				{:else if blocked}
					{blocked}
				{:else}
					Ready to start on {hostName}
				{/if}
			</span>
			<div class="flex items-center gap-2">
				<Button variant="ghost" onclick={() => ui.back()}>Cancel</Button>
				<Button onclick={() => void start()} disabled={!!blocked || draft.checking || draft.launching}>
					{draft.launching ? 'Starting…' : 'Start task'}
				</Button>
			</div>
		</div>
	</div>
</Panel>
