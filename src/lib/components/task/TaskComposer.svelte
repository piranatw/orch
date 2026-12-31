<script lang="ts">
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import { onMount, tick } from 'svelte';
	import { PERMISSION_LABEL, PERMISSION_MODES, PROVIDERS, type PermissionMode, type Provider, type WorkspaceChoice } from '$shared/types';
	import { draft } from '$lib/stores/draft.svelte';
	import { PROVIDER_NAME, shortPath } from '$lib/format';
	import { composing, MOD, modKey, ownsKeys } from '$lib/keys';
	import { ui } from '$lib/stores/state.svelte';
	import PolicyFields from '$lib/components/team/PolicyFields.svelte';
	import RoutingPreview from '$lib/components/team/RoutingPreview.svelte';

	let promptEl = $state<HTMLTextAreaElement | null>(null);
	let limitsOpen = $state(false);

	const current = $derived(draft.current);
	const project = $derived(ui.projects.find((p) => p.id === current.projectId) ?? null);
	const definition = $derived(draft.definition);
	const team = $derived(definition?.team ?? null);
	const manual = $derived(team?.mode === 'manual');
	const solo = $derived(team?.mode === 'solo');
	const lead = $derived(team?.orchestrator ?? null);
	const planFirst = $derived(!manual && current.leadMode === 'plan');

	const blocked = $derived(
		!project
			? 'Choose a project folder first'
			: !definition
				? 'Loading team…'
				: !current.prompt.trim()
					? 'Describe what you want done'
					: draft.problems.length
						? 'Fix the problem listed above'
						: project && !draft.folder
							? 'Reading the folder…'
							: ''
	);
	const ready = $derived(!blocked && !draft.checking && !draft.launching);

	onMount(() => void tick().then(() => promptEl?.focus()));

	function supports(provider: Provider, machineId: string, mode: PermissionMode): boolean {
		if (mode !== 'auto') return true;
		return Boolean(ui.machines.find((m) => m.id === machineId)?.clis?.find((c) => c.provider === provider)?.capabilities.permissionModes?.includes('auto'));
	}

	async function openFolder() {
		const opened = await ui.openProject(project?.machineId);
		if (opened) draft.setProject(opened.id);
	}

	function toggleLimits(open: boolean) {
		limitsOpen = open;
		// The limits are copied into the draft the first time you look at them.
		if (open && !current.policies && definition) current.policies = structuredClone(definition.policies);
	}

	function setCheck(value: string) {
		if (!definition) return;
		current.policies ??= structuredClone(definition.policies);
		current.policies.checkCommands = value.trim() ? [value] : [];
	}

	$effect(() => {
		ui.screenCommands = [
			{ id: 'draft-start', label: planFirst ? 'Plan the task' : 'Start task', hint: `${MOD} Enter`, run: () => ready && void draft.launch() },
			{ id: 'draft-save', label: 'Save draft', run: () => void draft.save() },
			{ id: 'draft-team', label: 'Edit team', hint: draft.teamLabel, run: () => ui.open('team') },
			{ id: 'draft-folder', label: 'Choose project folder', hint: project ? shortPath(project.path) : '', run: () => void openFolder() }
		];
		return () => (ui.screenCommands = []);
	});

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (composing(event) || ownsKeys(event.target)) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			ui.back();
		} else if (event.key === 'Enter' && modKey(event) && !event.repeat) {
			event.preventDefault();
			if (ready) void draft.launch();
		}
	}
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay composer-overlay">
	<form
		class="modal composer-modal"
		aria-label="New task"
		onsubmit={(e) => {
			e.preventDefault();
			if (ready) void draft.launch();
		}}
	>
		<div class="line composer-head">
			<b>{draft.saved ? 'Draft' : 'New task'}</b>
			<span class="push"></span>
			{#if draft.saved}<button type="button" onclick={() => draft.remove()}>Delete draft</button>{/if}
			<button type="button" onclick={() => ui.back()}>Cancel</button>
		</div>

		<div class="composer-body">
		<textarea
			aria-label="Task description"
			placeholder="What should the team work on?"
			bind:this={promptEl}
			bind:value={current.prompt}
		></textarea>
		{#if ui.attachments.length}
			<p class="note">
				Attached: {ui.attachments.map(shortPath).join(', ')}
				<button type="button" onclick={() => (ui.attachments = [])}>Clear</button>
			</p>
		{/if}

		<div class="fields composer-fields">
			<label>
				Project
				<select value={current.projectId ?? ''} onchange={(e) => draft.setProject(e.currentTarget.value || null)}>
					{#if !project}<option value="">No folder open</option>{/if}
					{#each ui.projects as p (p.id)}<option value={p.id}>{p.name}{ui.machines.length > 1 ? ` · ${ui.machineName(p.machineId)}` : ''}</option>{/each}
				</select>
			</label>
			<label>
				Team execution
				<select value={current.custom ? (solo ? 'solo' : 'workflow') : current.execution} onchange={(e) => draft.choose({ execution: e.currentTarget.value as 'solo' | 'auto' | 'workflow', lead: current.lead })}>
					<option value="workflow">Workflow</option>
					<option value="solo">Solo</option>
					<option value="auto">Auto delegation</option>
				</select>
			</label>
			{#if current.execution === 'workflow'}
				<label class="wide">
					Workflow{current.custom ? ' (edited for this task)' : ''}
					<select value={current.workflowId ?? project?.defaultWorkflowId ?? 'codex-gemini-claude'} onchange={(e) => draft.choose({ execution: 'workflow', workflowId: e.currentTarget.value, lead: null })}>
						{#each ui.workflows as workflow (workflow.id)}<option value={workflow.id}>{workflow.name}</option>{/each}
					</select>
				</label>
			{/if}
			<label>
				Lead
				<select value={lead?.provider ?? ''} onchange={(e) => draft.choose({ execution: current.execution, workflowId: current.workflowId, lead: e.currentTarget.value as Provider })}>
					{#each PROVIDERS as provider (provider)}<option value={provider}>{PROVIDER_NAME[provider]}</option>{/each}
				</select>
			</label>
			{#if !manual}
				<label>
					Lead mode
					<select bind:value={current.leadMode} onchange={() => draft.scheduleValidate()}>
						{#each PERMISSION_MODES as mode (mode)}
							{const off = $derived(Boolean(lead) && mode === 'auto' && !supports(lead!.provider, lead!.machineId, mode))}
							<option value={mode} disabled={off}>{PERMISSION_LABEL[mode]}{off ? ' (not supported)' : ''}</option>
						{/each}
					</select>
				</label>
			{/if}
			{#if planFirst && team?.mode !== 'manual' && lead}
				<label>
					After approval
					<select bind:value={current.afterPlan}>
						<option value="edit">{PERMISSION_LABEL.edit}</option>
						<option value="auto" disabled={!supports(lead.provider, lead.machineId, 'auto')}>{PERMISSION_LABEL.auto}</option>
					</select>
				</label>
			{/if}
			<label class="wide">
				Working folder
				{#if !project || !draft.folder}
					<select disabled><option>Reading…</option></select>
				{:else if !draft.folder.git}
					<select disabled><option>Project folder · No Git</option></select>
				{:else if manual}
					<select disabled><option>Shared checkout (manual terminals)</option></select>
				{:else}
					<select value={current.workspace} onchange={(e) => (current.workspace = e.currentTarget.value as WorkspaceChoice)}>
						<option value="worktree">New isolated worktree</option>
						<option value="shared">Shared checkout</option>
					</select>
				{/if}
			</label>
		</div>

		{#if project}
			<p class="note" data-testid="launch-location">
				{ui.machineName(project.machineId)} · {project.path}{draft.folder?.branch ? ` · on ${draft.folder.branch}` : ''}
				<button type="button" class="outlined" onclick={openFolder}>Change folder</button>
				<br />
				{#if draft.folder?.error}
					{draft.folder.error}
				{:else if draft.folder && !draft.folder.git}
					Agents edit this folder directly. There is no diff, worktree or Apply step.
				{:else if manual}
					Manual mode opens one terminal per agent in the checkout.
				{:else if definition?.policies.workerAccess === 'read-only'}
					This team cannot edit files.
				{:else if current.workspace === 'shared'}
					Edits go straight into your checkout, one writing agent at a time.
				{:else}
					Writing agents work in their own worktrees. You review the combined changes and choose Apply. Ignored files such as installed packages are not copied.
				{/if}
			</p>
		{:else}
			<p class="note"><button type="button" class="outlined" onclick={openFolder}>Open folder</button></p>
		{/if}
		<p class="note">
			{planFirst
				? 'The lead proposes a plan first. Everyone is read-only until you approve it.'
				: team?.mode === 'team'
					? 'The lead coordinates the team. All other agents work in Auto within their roles.'
				: current.leadMode === 'auto'
					? 'Auto runs within the CLI’s permissions. Check the working folder before starting.'
					: 'File edits are allowed. Command permissions depend on the provider.'}
		</p>

		{#if draft.problems.length}
			<div role="alert">
				{#each draft.problems as problem (problem.roleId + problem.message)}
					<p class="warn"><b>{problem.name}:</b> {problem.message}</p>
				{/each}
			</div>
		{/if}

		{#if definition}
			<label class="note">
				Check command
				<input
					style="width:100%"
					aria-label="Check"
					placeholder="Optional command that proves it works (e.g. npm test)"
					value={definition.policies.checkCommands.join(' && ')}
					oninput={(e) => setCheck(e.currentTarget.value)}
				/>
			</label>

			<details>
				<summary>Team · {draft.teamLabel} · {draft.summary}</summary>
				<RoutingPreview {definition} />
				{#if team?.mode === 'team'}<p class="note">Everyone except the lead works in Auto. Planners and reviewers cannot edit files.</p>{/if}
				<div class="line" style="margin-top:0.625rem"><button type="button" class="outlined" onclick={() => ui.open('team')}>Edit team</button></div>
			</details>

			<details open={limitsOpen} ontoggle={(e) => toggleLimits(e.currentTarget.open)}>
				<summary>Limits and rules</summary>
				{#if current.policies}<PolicyFields bind:policies={current.policies} commands={false} />{/if}
			</details>
		{/if}
		</div>

		<div class="line composer-foot">
			<small role="status">{draft.launching ? 'Sending the task to the server' : draft.checking ? 'Checking tools…' : blocked || `${MOD} Enter to ${planFirst ? 'plan' : 'run'}`}</small>
			<span class="push"></span>
			<button type="button" class="outlined" disabled={draft.saving || draft.launching} onclick={() => draft.save()}>{draft.saving ? 'Saving…' : 'Save draft'}</button>
			<button type="submit" class="primary" disabled={!ready}>{#if draft.launching}<LoaderCircle class="spin" />{/if}{draft.launching ? 'Creating task…' : planFirst ? 'Plan' : 'Run'}</button>
		</div>
	</form>
</div>

<style>
	.line.composer-foot {
		margin-top: 1rem;
	}

	@media (max-width: 47.5rem), (max-height: 31rem) and (pointer: coarse) {
		.overlay.composer-overlay {
			position: fixed;
			inset: 0;
			z-index: 25;
			display: flex;
			flex-direction: column;
			padding: 0;
			background: #202125;
		}

		.modal.composer-modal {
			width: 100%;
			height: 100%;
			max-height: 100dvh;
			display: flex;
			flex-direction: column;
			overflow: hidden;
			padding: 0;
			border-radius: 0;
			box-shadow: none;
		}

		.line.composer-head {
			flex: none;
			flex-wrap: nowrap;
			gap: 0.5rem;
			padding: calc(0.5rem + env(safe-area-inset-top, 0px)) calc(0.875rem + env(safe-area-inset-right, 0px)) 0.5rem calc(0.875rem + env(safe-area-inset-left, 0px));
			border-bottom: 1px solid var(--line, #2a2b30);
			background: #202125;
		}

		.line.composer-head b {
			font-size: 0.9375rem;
			font-weight: 600;
		}

		.line.composer-head button {
			min-height: 2.5rem;
			padding: 0.375rem 0.6875rem;
			font-size: 0.875rem;
		}

		.composer-body {
			flex: 1 1 auto;
			min-height: 0;
			overflow-y: auto;
			overscroll-behavior: contain;
			-webkit-overflow-scrolling: touch;
			padding: 0.75rem calc(0.875rem + env(safe-area-inset-right, 0px)) 1rem calc(0.875rem + env(safe-area-inset-left, 0px));
		}

		.composer-modal textarea {
			height: 6rem;
			min-height: 5rem;
			margin: 0 0 0.75rem;
			padding: 0.625rem 0.75rem;
			font-size: 1rem;
			line-height: 1.45;
		}

		.fields.composer-fields {
			gap: 0.625rem;
		}

		.fields.composer-fields label {
			gap: 0.25rem;
			font-size: 0.75rem;
			line-height: 1.3;
		}

		.fields.composer-fields select,
		.composer-body input {
			min-height: 2.625rem;
			padding: 0.5rem 0.6875rem;
			font-size: 1rem;
			line-height: 1.35;
			touch-action: manipulation;
		}

		.composer-modal .note {
			margin: 0.5rem 0;
			font-size: 0.75rem;
			line-height: 1.45;
		}

		.composer-body label.note input {
			margin-top: 0.25rem;
		}

		.composer-body button {
			min-height: 2.25rem;
			padding: 0.35rem 0.65rem;
			font-size: 0.8125rem;
		}

		.composer-modal details {
			margin-top: 0.5rem;
		}

		.composer-modal summary {
			display: flex;
			align-items: center;
			min-height: 2.5rem;
			font-size: 0.8125rem;
			touch-action: manipulation;
			user-select: none;
			-webkit-user-select: none;
		}

		.composer-modal button {
			touch-action: manipulation;
			user-select: none;
			-webkit-user-select: none;
			-webkit-tap-highlight-color: transparent;
		}

		.composer-modal button:active:not(:disabled) {
			transform: scale(0.98);
		}

		.line.composer-foot {
			flex: none;
			position: sticky;
			bottom: 0;
			z-index: 2;
			margin-top: 0;
			gap: 0.5rem;
			padding: 0.625rem calc(0.875rem + env(safe-area-inset-right, 0px)) calc(0.625rem + env(safe-area-inset-bottom, 0px)) calc(0.875rem + env(safe-area-inset-left, 0px));
			background: #202125;
			border-top: 1px solid var(--line, #2a2b30);
			box-shadow: 0 -8px 20px #00000033;
		}

		.line.composer-foot small {
			flex: 1 0 100%;
			font-size: 0.75rem;
			line-height: 1.3;
		}

		.line.composer-foot .push {
			display: none;
		}

		.line.composer-foot button {
			flex: 1 1 0;
			justify-content: center;
			min-height: 2.75rem;
			padding: 0.5rem 0.75rem;
			font-size: 0.875rem;
		}
	}

	@media (orientation: landscape) and (min-width: 32rem) and (max-height: 31rem) and (pointer: coarse) {
		.composer-modal textarea {
			height: 4.25rem;
			min-height: 3.75rem;
		}

		.fields.composer-fields {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}

		.line.composer-foot {
			flex-wrap: nowrap;
		}

		.line.composer-foot small {
			flex: 1 1 auto;
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}

		.line.composer-foot button {
			flex: none;
			min-height: 2.5rem;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.composer-modal button:active:not(:disabled) {
			transform: none;
		}
	}
</style>
