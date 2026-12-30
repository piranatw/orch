<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Check from '@lucide/svelte/icons/check';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import FolderCog from '@lucide/svelte/icons/folder-cog';
	import Plus from '@lucide/svelte/icons/plus';
	import Search from '@lucide/svelte/icons/search';
	import Server from '@lucide/svelte/icons/server';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import X from '@lucide/svelte/icons/x';
	import { PROVIDERS, PROVIDER_BINARY, type Provider, type RoleKind, type RoleSpec, type WorkflowDefinition } from '$shared/types';
	import { PROVIDER_NAME, ROLE_DOES, ROLE_NAME } from '$lib/format';
	import { composing, inField, moveIn, ownsKeys, pressedEnter } from '$lib/keys';
	import { draft } from '$lib/stores/draft.svelte';
	import { newRole } from '$lib/domain/team';
	import { ui } from '$lib/stores/state.svelte';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';

	interface RoleRowItem {
		id: string;
		kind: RoleKind;
		label: string;
		description: string;
		role: RoleSpec | null;
		optional: boolean;
		removable: boolean;
		emptyLabel: string;
		workerIndex?: number;
	}

	interface PickerOption {
		id: string;
		label: string;
		cli: string;
		provider: Provider | null;
		available: boolean;
		note: string;
	}

	const FRIENDLY: Record<Provider, string> = {
		claude: 'Claude Code',
		codex: 'Codex',
		antigravity: 'Antigravity (agy)'
	};

	const DEFAULT_INSTRUCTIONS: Record<RoleKind, string> = {
		orchestrator: 'Coordinate the task, verify results, and give a concise verified answer.',
		planner: 'Break the task into clear, non-overlapping steps with acceptance criteria.',
		implementer: 'Implement the assigned changes cleanly and run relevant checks.',
		reviewer: 'Review the diff and verification output against the requirements.'
	};

	let working = $state<WorkflowDefinition | null>(null);
	let workflowId = $state<string | null>(null);
	let workflowName = $state('One assistant');
	let selectedId = $state<string>('orchestrator');
	let pickerFor = $state<string | null>(null);
	let pickerQuery = $state('');
	let pickerActiveId = $state<string | null>(null);
	let pickerInput = $state<HTMLInputElement | null>(null);
	let expandedSettings = $state(false);
	let presetMenuOpen = $state(false);

	function loadFromDraft() {
		if (!draft.definition) return;
		working = structuredClone($state.snapshot(draft.definition));
		workflowId = draft.workflowId;
		workflowName = draft.workflowName;
	}

	onMount(async () => {
		await draft.ensureForProject(ui.projectId);
		loadFromDraft();
	});

	$effect(() => {
		if (!working && draft.definition) loadFromDraft();
	});

	const roleRows = $derived.by((): RoleRowItem[] => {
		if (!working) return [];
		const list: RoleRowItem[] = [
			{
				id: 'orchestrator',
				kind: 'orchestrator',
				label: ROLE_NAME.orchestrator,
				description: ROLE_DOES.orchestrator,
				role: working.team.orchestrator,
				optional: false,
				removable: false,
				emptyLabel: ''
			},
			{
				id: 'planner',
				kind: 'planner',
				label: ROLE_NAME.planner,
				description: ROLE_DOES.planner,
				role: working.team.planner,
				optional: true,
				removable: false,
				emptyLabel: 'Use lead'
			}
		];
		working.team.workers.forEach((worker, idx) => {
			list.push({
				id: worker.id,
				kind: 'implementer',
				label: working!.team.workers.length > 1 ? `${ROLE_NAME.implementer} ${idx + 1}` : ROLE_NAME.implementer,
				description: ROLE_DOES.implementer,
				role: worker,
				optional: false,
				removable: working!.team.workers.length > 0,
				emptyLabel: '',
				workerIndex: idx
			});
		});
		list.push({
			id: 'reviewer',
			kind: 'reviewer',
			label: ROLE_NAME.reviewer,
			description: ROLE_DOES.reviewer,
			role: working.team.reviewer,
			optional: true,
			removable: false,
			emptyLabel: 'Skip'
		});
		return list;
	});

	const selectableIds = $derived([...roleRows.map((r) => r.id), 'add-builder']);
	const selectedRow = $derived(roleRows.find((r) => r.id === selectedId) ?? roleRows[0] ?? null);
	const selectedRole = $derived(selectedRow?.role ?? null);
	const pickerRow = $derived(roleRows.find((r) => r.id === pickerFor) ?? null);

	function cliStatus(machineId: string, provider: Provider) {
		const machine = ui.machines.find((m) => m.id === machineId) ?? ui.machine;
		const info = machine?.clis?.find((c) => c.provider === provider);
		if (!machine?.clis) return { available: true, note: '' };
		if (info?.available) return { available: true, note: info.version ? `v${info.version}` : '' };
		return { available: false, note: `Not installed on ${machine.name}` };
	}

	const pickerOptions = $derived.by((): PickerOption[] => {
		if (!pickerRow) return [];
		const machineId = pickerRow.role?.machineId ?? ui.project?.machineId ?? ui.machineId;
		const opts: PickerOption[] = (['claude', 'codex', 'antigravity'] as Provider[]).map((provider) => {
			const status = cliStatus(machineId, provider);
			return {
				id: provider,
				label: FRIENDLY[provider],
				cli: PROVIDER_BINARY[provider],
				provider,
				available: status.available,
				note: status.available ? '' : status.note
			};
		});
		if (pickerRow.optional) {
			opts.push({
				id: 'none',
				label: pickerRow.emptyLabel,
				cli: 'optional',
				provider: null,
				available: true,
				note: ''
			});
		}
		const q = pickerQuery.trim().toLowerCase();
		if (!q) return opts;
		return opts.filter((o) => `${o.label} ${o.cli}`.toLowerCase().includes(q));
	});

	const selectedMachine = $derived(
		selectedRole ? (ui.machines.find((m) => m.id === selectedRole.machineId) ?? ui.machine) : ui.machine
	);
	const usableSkills = $derived(ui.skills.filter((s) => s.enabled && s.machineId === selectedRole?.machineId));
	const selectedCli = $derived(
		selectedRole ? selectedMachine?.clis?.find((c) => c.provider === selectedRole.provider) ?? null : null
	);

	function openPicker(rowId: string) {
		presetMenuOpen = false;
		selectedId = rowId;
		pickerFor = rowId;
		pickerQuery = '';
		const row = roleRows.find((r) => r.id === rowId);
		pickerActiveId = row?.role?.provider ?? 'none';
		void tick().then(() => pickerInput?.focus());
	}

	function closePicker() {
		const restoreId = pickerFor;
		pickerFor = null;
		pickerQuery = '';
		if (restoreId) {
			void tick().then(() => document.getElementById(`team-row-${restoreId}`)?.focus());
		}
	}

	function chooseProvider(option: PickerOption) {
		if (!working || !pickerRow) return;
		const machineId = pickerRow.role?.machineId ?? ui.project?.machineId ?? ui.machineId;
		if (pickerRow.id === 'orchestrator' && option.provider) {
			working.team.orchestrator.provider = option.provider;
			working.team.orchestrator.model = '';
		} else if (pickerRow.id === 'planner') {
			if (!option.provider) {
				working.team.planner = null;
			} else if (working.team.planner) {
				working.team.planner.provider = option.provider;
				working.team.planner.model = '';
			} else {
				working.team.planner = newRole('planner', working, option.provider, machineId, DEFAULT_INSTRUCTIONS.planner);
				working.team.mode = 'team';
				working.team.fastPath = false;
			}
		} else if (pickerRow.id === 'reviewer') {
			if (!option.provider) {
				working.team.reviewer = null;
			} else if (working.team.reviewer) {
				working.team.reviewer.provider = option.provider;
				working.team.reviewer.model = '';
			} else {
				working.team.reviewer = newRole('reviewer', working, option.provider, machineId, DEFAULT_INSTRUCTIONS.reviewer);
				working.team.mode = 'team';
			}
		} else if (pickerRow.workerIndex !== undefined && option.provider) {
			const worker = working.team.workers[pickerRow.workerIndex];
			if (worker) {
				worker.provider = option.provider;
				worker.model = '';
			}
		}
		syncMode();
		closePicker();
	}

	function syncMode() {
		if (!working) return;
		const hasOthers = Boolean(working.team.planner || working.team.reviewer || working.team.workers.length > 0);
		working.team.mode = hasOthers ? 'team' : 'solo';
		working.team.fastPath = !hasOthers;
	}

	function addBuilder() {
		if (!working) return;
		const machineId = ui.project?.machineId ?? ui.machineId;
		const provider = draft.firstAvailable(machineId);
		const created = newRole('implementer', working, provider, machineId, DEFAULT_INSTRUCTIONS.implementer);
		working.team.workers.push(created);
		syncMode();
		selectedId = created.id;
	}

	function removeBuilder(index: number) {
		if (!working) return;
		working.team.workers.splice(index, 1);
		syncMode();
		selectedId = 'orchestrator';
	}

	function pickOneAssistant() {
		if (!working) return;
		const machineId = ui.project?.machineId ?? ui.machineId;
		const provider = working.team.orchestrator.provider || draft.firstAvailable(machineId);
		working.team.mode = 'solo';
		working.team.fastPath = true;
		working.team.planner = null;
		working.team.workers = [];
		working.team.reviewer = null;
		working.team.orchestrator.provider = provider;
		workflowId = null;
		workflowName = 'One assistant';
		selectedId = 'orchestrator';
		presetMenuOpen = false;
	}

	function pickPreset(id: string) {
		const wf = ui.workflows.find((w) => w.id === id);
		if (!wf) return;
		const machineId = ui.project?.machineId ?? ui.machineId;
		const def = structuredClone($state.snapshot(wf.definition));
		for (const role of [def.team.orchestrator, def.team.planner, ...def.team.workers, def.team.reviewer]) {
			if (role && (!role.machineId || role.machineId === 'local')) role.machineId = machineId;
		}
		working = def;
		workflowId = wf.id;
		workflowName = wf.name;
		selectedId = 'orchestrator';
		presetMenuOpen = false;
	}

	function applyTeam() {
		if (!working) return;
		draft.applyTeam(working, workflowId, workflowName, true);
		ui.notify('Team updated for this task');
		ui.back();
	}

	function toggleSkill(skillId: string) {
		if (!selectedRole) return;
		if (selectedRole.skills.includes(skillId)) {
			selectedRole.skills = selectedRole.skills.filter((s) => s !== skillId);
		} else {
			selectedRole.skills = [...selectedRole.skills, skillId];
		}
	}

	$effect(() => {
		ui.screenCommands = [
			{ id: 'team-apply', label: 'Apply team (this task only)', hint: 'Enter', run: applyTeam },
			{ id: 'team-solo', label: 'Use one assistant', hint: 'Solo', run: pickOneAssistant },
			{ id: 'team-add-builder', label: 'Add builder', hint: 'Parallel', run: addBuilder },
			{
				id: 'team-save-preset',
				label: 'Save as preset',
				hint: 'Reusable',
				run: () => working && void draft.savePreset(working)
			},
			{
				id: 'team-set-default',
				label: 'Set as project default',
				hint: ui.project?.name ?? 'Project',
				run: () => working && void draft.setProjectDefault(working, workflowId)
			},
			...ui.workflows.map((wf) => ({
				id: `team-wf-${wf.id}`,
				label: `Load preset: ${wf.name}`,
				hint: wf.description || 'Saved team',
				run: () => pickPreset(wf.id)
			}))
		];
	});

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (composing(event) || ownsKeys(event.target)) return;

		if (pickerFor) {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopImmediatePropagation();
				closePicker();
				return;
			}
			if (moveIn(event, pickerOptions.map((o) => o.id), pickerActiveId, (id) => (pickerActiveId = id))) {
				return;
			}
			if (pressedEnter(event)) {
				const opt = pickerOptions.find((o) => o.id === pickerActiveId) ?? pickerOptions[0];
				if (opt) {
					event.preventDefault();
					chooseProvider(opt);
				}
			}
			return;
		}

		if (presetMenuOpen && event.key === 'Escape') {
			event.preventDefault();
			presetMenuOpen = false;
			return;
		}

		if (event.key === 'Escape') {
			event.preventDefault();
			ui.back();
			return;
		}

		if (inField(event.target)) return;

		if (moveIn(event, selectableIds, selectedId, (id) => (selectedId = id))) {
			return;
		}
		if (pressedEnter(event)) {
			event.preventDefault();
			if (selectedId === 'add-builder') {
				addBuilder();
			} else if (event.metaKey || event.ctrlKey) {
				applyTeam();
			} else {
				applyTeam();
			}
		}
	}
</script>

<svelte:window onkeydown={onKey} />

<div class="fixed inset-0 z-40 flex items-center justify-center bg-black/55 sm:p-4" role="presentation">
	<div
		class="bg-popover border-border flex h-dvh w-screen flex-col overflow-hidden sm:h-[min(40rem,calc(100dvh-2rem))] sm:w-[min(44rem,calc(100vw-2rem))] sm:rounded-2xl sm:border sm:shadow-2xl"
		role="dialog"
		aria-modal="true"
		aria-label="Edit team"
	>
		<header class="border-border flex min-h-14 shrink-0 items-center gap-3 border-b px-5">
			<div class="flex min-w-0 flex-1 items-center gap-2">
				<span class="text-foreground truncate text-xl leading-7 font-normal">{draft.prompt.trim() ? draft.title : 'Change team'}</span>
			</div>
			<div class="flex shrink-0 items-center gap-2">
				<span class="text-muted-foreground text-sm">Edit team</span>
			</div>
			<button type="button" class="hover:bg-muted rounded-md p-1.5" aria-label="Close team editor" onclick={() => ui.back()}>
				<X class="size-4" />
			</button>
		</header>

		<div class="min-h-0 flex-1 overflow-y-auto">
	{#if working}
		<div class="pb-4">
			<div class="flex flex-wrap items-center justify-between gap-2 px-5 pt-4 pb-2">
				<div class="relative flex items-center gap-2 text-sm">
					<button
						type="button"
						class="text-foreground hover:bg-muted inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 font-semibold transition-colors"
						onclick={() => (presetMenuOpen = !presetMenuOpen)}
						aria-expanded={presetMenuOpen}
					>
						<span>{workflowName}</span>
						<ChevronDown class="text-muted-foreground size-3.5" />
					</button>
					<span class="text-muted-foreground/50">/</span>
					<span class="text-muted-foreground">This task only</span>

					{#if presetMenuOpen}
						<div class="bg-popover border-border absolute top-full left-0 z-30 mt-1 w-64 rounded-xl border p-1.5 shadow-2xl" role="menu">
							<button
								type="button"
								role="menuitem"
								class="hover:bg-accent flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-sm"
								onclick={pickOneAssistant}
							>
								<span class="text-foreground font-medium">One assistant</span>
								<span class="text-muted-foreground text-xs">Solo</span>
							</button>
							{#if ui.workflows.length}
								<div class="border-border my-1 border-t"></div>
								{#each ui.workflows as wf (wf.id)}
									<button
										type="button"
										role="menuitem"
										class="hover:bg-accent flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm"
										onclick={() => pickPreset(wf.id)}
									>
										<span class="text-foreground truncate font-medium">{wf.name}</span>
										{#if workflowId === wf.id}<Check class="text-foreground size-3.5 shrink-0" />{/if}
									</button>
								{/each}
							{/if}
						</div>
					{/if}
				</div>

				<div class="flex items-center gap-3 text-xs">
					<button type="button" class="text-muted-foreground hover:text-foreground transition-colors" onclick={() => working && void draft.savePreset(working)}>
						Save preset
					</button>
					{#if ui.project}
						<button type="button" class="text-muted-foreground hover:text-foreground transition-colors" onclick={() => working && void draft.setProjectDefault(working, workflowId)}>
							Set project default
						</button>
					{/if}
				</div>
			</div>

			<div role="listbox" aria-label="Team roles" class="px-2">
				{#each roleRows as row (row.id)}
					{const selected = $derived(selectedId === row.id)}
					{const status = $derived(row.role ? cliStatus(row.role.machineId, row.role.provider) : null)}
					<div
						id="team-row-{row.id}"
						role="option"
						tabindex="0"
						aria-selected={selected}
						class="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors outline-none {selected ? 'bg-accent' : 'hover:bg-muted/70'}"
						onclick={() => (selectedId = row.id)}
						onkeydown={(e) => {
							if (e.key === ' ' || e.key === 'ArrowRight') {
								e.preventDefault();
								openPicker(row.id);
							}
						}}
					>
						<span class="flex size-5 shrink-0 items-center justify-center">
							{#if row.role}
								<ProviderIcon provider={row.role.provider} variant="mark" />
							{:else}
								<Plus class="text-muted-foreground size-4" strokeWidth={2} />
							{/if}
						</span>

						<div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
							<span class="text-foreground text-base leading-6 font-medium">{row.label}</span>
							<span class="text-muted-foreground truncate text-sm leading-5">{row.description}</span>
							{#if status && !status.available}
								<span class="text-attention text-xs">{status.note}</span>
							{/if}
						</div>

						<div class="flex shrink-0 items-center gap-2">
							{#if row.removable && row.workerIndex !== undefined}
								<button
									type="button"
									class="text-muted-foreground hover:text-destructive rounded p-1 transition-colors"
									title="Remove builder"
									aria-label="Remove {row.label}"
									onclick={(e) => {
										e.stopPropagation();
										removeBuilder(row.workerIndex!);
									}}
								>
									<Trash2 class="size-3.5" />
								</button>
							{/if}
							<button
								type="button"
								class="hover:bg-background/40 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium transition-colors {row.role ? 'text-foreground' : 'text-muted-foreground'}"
								aria-haspopup="listbox"
								aria-expanded={pickerFor === row.id}
								aria-label="Choose provider for {row.label}"
								onclick={(e) => {
									e.stopPropagation();
									openPicker(row.id);
								}}
							>
								<span>{row.role ? FRIENDLY[row.role.provider] : row.emptyLabel}</span>
							</button>
						</div>
					</div>

					{#if row.id === (working.team.workers.at(-1)?.id ?? 'planner')}
						<button
							id="team-row-add-builder"
							type="button"
							role="option"
							aria-selected={selectedId === 'add-builder'}
							class="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors {selectedId === 'add-builder' ? 'bg-accent' : 'hover:bg-muted/70'}"
							onclick={addBuilder}
						>
							<span class="flex size-5 shrink-0 items-center justify-center">
								<Plus class="text-muted-foreground size-4" strokeWidth={2} />
							</span>
							<span class="text-foreground text-base leading-6 font-medium">Add builder</span>
						</button>
					{/if}
				{/each}
			</div>

			{#if selectedRow && selectedRole}
				<div class="border-border mt-3 border-t">
					<div class="section-title">{selectedRow.label} settings</div>
					<div class="px-2">
						<div class="hover:bg-muted/50 flex min-h-11 items-center justify-between gap-3 rounded-lg px-3 py-1.5">
							<span class="flex items-center gap-3 text-base font-medium">
								<Server class="text-action size-4 shrink-0" strokeWidth={1.75} />
								Computer
							</span>
							<select
								aria-label="{selectedRow.label} computer"
								class="text-muted-foreground hover:text-foreground bg-transparent text-right text-sm outline-none"
								bind:value={selectedRole.machineId}
							>
								{#each ui.machines as machine (machine.id)}
									<option value={machine.id} class="bg-popover text-foreground">{machine.name}</option>
								{/each}
							</select>
						</div>

						<div class="hover:bg-muted/50 flex min-h-11 items-center justify-between gap-3 rounded-lg px-3 py-1.5">
							<span class="flex items-center gap-3 text-base font-medium">
								<SlidersHorizontal class="text-action size-4 shrink-0" strokeWidth={1.75} />
								Model
							</span>
							{#if selectedCli?.models.length}
								<select
									aria-label="{selectedRow.label} model"
									class="text-muted-foreground hover:text-foreground max-w-60 bg-transparent text-right text-sm outline-none"
									bind:value={selectedRole.model}
								>
									<option value="" class="bg-popover text-foreground">CLI default</option>
									{#each selectedCli.models as model (model.id)}
										<option value={model.id} class="bg-popover text-foreground">{model.label}</option>
									{/each}
								</select>
							{:else}
								<input
									type="text"
									aria-label="{selectedRow.label} model"
									class="mono text-foreground placeholder:text-muted-foreground w-48 bg-transparent text-right text-sm outline-none"
									placeholder="CLI default"
									bind:value={selectedRole.model}
								/>
							{/if}
						</div>

						<button
							type="button"
							class="hover:bg-muted/50 flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-3 py-1.5 text-left"
							onclick={() => (expandedSettings = !expandedSettings)}
							aria-expanded={expandedSettings}
						>
							<span class="flex items-center gap-3 text-base font-medium">
								<FolderCog class="text-action size-4 shrink-0" strokeWidth={1.75} />
								Skills and permissions
							</span>
							<span class="text-muted-foreground text-sm">
								{selectedRole.skills.length ? `${selectedRole.skills.length} skills` : 'Use project settings'}
							</span>
						</button>

						{#if expandedSettings}
							<div class="border-border mx-3 mt-1 mb-2 space-y-3 border-t pt-3 text-sm">
								<div class="flex flex-wrap items-center justify-between gap-2">
									<span class="text-muted-foreground">Worker file access</span>
									<select class="control" aria-label="Worker file access" bind:value={working.policies.workerAccess}>
										<option value="edit">Can edit files</option>
										<option value="read-only">Read-only</option>
									</select>
								</div>

								{#if usableSkills.length}
									<div>
										<span class="text-muted-foreground block text-xs font-medium">Skills for {selectedRow.label}</span>
										<div class="mt-1.5 flex flex-wrap gap-2">
											{#each usableSkills as skill (skill.id)}
												{const on = $derived(selectedRole.skills.includes(skill.id))}
												<button
													type="button"
													class="rounded-md border px-2 py-1 text-xs transition-colors {on ? 'border-action bg-accent text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}"
													onclick={() => toggleSkill(skill.id)}
												>
													{skill.name}
												</button>
											{/each}
										</div>
									</div>
								{/if}

								<label class="field">
									<span>Instructions for {selectedRow.label}</span>
									<textarea class="control" rows="2" bind:value={selectedRole.instructions}></textarea>
								</label>
							</div>
						{/if}
					</div>
				</div>
			{/if}
		</div>
	{/if}
		</div>

		<footer class="border-border flex shrink-0 justify-end gap-2 border-t px-5 py-3">
			<button type="button" class="hover:bg-muted rounded-md px-3 py-1.5 font-medium" onclick={() => ui.back()}>Cancel</button>
			<button type="button" class="bg-primary text-primary-foreground rounded-md px-3 py-1.5 font-semibold disabled:opacity-40" disabled={!working} onclick={applyTeam}>
				Apply team
			</button>
		</footer>
	</div>
</div>

{#if pickerFor && pickerRow}
	<div class="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4" role="presentation">
		<button type="button" class="absolute inset-0 cursor-default" aria-label="Close provider picker" onclick={closePicker}></button>
		<div
			class="bg-popover border-border relative z-10 flex w-full flex-col overflow-hidden rounded-t-2xl border shadow-2xl sm:w-80 sm:rounded-xl"
			role="dialog"
			aria-modal="true"
			aria-label="Choose provider for {pickerRow.label}"
		>
			<div class="border-border flex h-11 items-center gap-2 border-b px-3">
				<Search class="text-muted-foreground size-4 shrink-0" />
				<input
					bind:this={pickerInput}
					bind:value={pickerQuery}
					type="text"
					class="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
					placeholder="Search provider for {pickerRow.label}…"
					aria-label="Search provider"
				/>
			</div>
			<div role="listbox" aria-label="Providers" class="max-h-72 overflow-y-auto p-1.5">
				{#each pickerOptions as opt (opt.id)}
					{const isCurrent = $derived((pickerRow.role?.provider ?? null) === opt.provider)}
					{const highlighted = $derived(pickerActiveId === opt.id)}
					<button
						type="button"
						role="option"
						aria-selected={isCurrent}
						class="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors {highlighted ? 'bg-accent text-foreground' : 'text-foreground/90 hover:bg-muted'}"
						onmouseenter={() => (pickerActiveId = opt.id)}
						onclick={() => chooseProvider(opt)}
					>
						<span class="flex size-4 shrink-0 items-center justify-center">
							{#if isCurrent}
								<Check class="text-foreground size-3.5" strokeWidth={2.25} />
							{/if}
						</span>
						<div class="min-w-0 flex-1">
							<div class="truncate font-medium">{opt.label}</div>
							{#if opt.note}
								<div class="text-attention truncate text-xs">{opt.note}</div>
							{/if}
						</div>
						<span class="mono text-muted-foreground shrink-0 text-xs">{opt.cli}</span>
					</button>
				{/each}
				{#if pickerOptions.length === 0}
					<p class="text-muted-foreground px-3 py-4 text-center text-xs">No matching provider</p>
				{/if}
			</div>
		</div>
	</div>
{/if}
