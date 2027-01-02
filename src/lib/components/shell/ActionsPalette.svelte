<script lang="ts">
	import { tick } from 'svelte';
	import Search from '@lucide/svelte/icons/search';
	import { composing, modKey, moveIn, ownsKeys, pressedEnter } from '$lib/keys';
	import { draft } from '$lib/stores/draft.svelte';
	import { ui, type Command } from '$lib/stores/state.svelte';

	interface Group {
		title: string;
		items: Command[];
	}

	let queryText = $state('');
	let activeId = $state<string | null>(null);
	let inputEl = $state<HTMLInputElement | null>(null);
	let returnFocus: HTMLElement | null = null;

	const groups = $derived.by((): Group[] => {
		const list: Group[] = [];
		if (ui.screenCommands.length) {
			list.push({ title: 'Current screen', items: ui.screenCommands });
		}

		const seen = new Set(ui.screenCommands.map((c) => c.label.toLowerCase()));
		const quick: Command[] = [
			{ id: 'cmd-home', label: 'Go to overview', hint: 'All projects', run: () => ui.show('overview') },
			{ id: 'cmd-inbox', label: 'Go to inbox', hint: 'Needs you', run: () => ui.show('inbox') },
			{ id: 'cmd-new-task', label: 'Start a task', hint: 'New task', run: () => draft.startDraft() },
			{ id: 'cmd-folder', label: 'Open project folder', hint: 'Browse', run: () => void ui.openProject() }
		].filter((c) => !seen.has(c.label.toLowerCase()));
		if (ui.machines.length > 1) {
			for (const machine of ui.machines) {
				if (machine.id !== ui.machineId) {
					quick.push({
						id: `machine-${machine.id}`,
						label: `Switch computer to ${machine.name}`,
						hint: machine.role,
						run: () => {
							ui.selectMachine(machine.id);
							ui.notify(`Using ${machine.name}`);
						}
					});
				}
			}
		}
		list.push({ title: 'Commands', items: quick });

		if (ui.projects.length) {
			list.push({
				title: 'Projects',
				items: ui.projects.map((p) => ({
					id: `proj-${p.id}`,
					label: p.name,
					hint: `${ui.machineName(p.machineId)} · ${p.path}`,
					run: () => ui.show(p.id)
				}))
			});
		}
		list.push({
			title: 'Tasks and drafts',
			items: [
				...ui.runs.filter((r) => ui.projectIds.has(r.projectId)).slice(0, queryText.trim() ? 300 : 5).map((r) => ({
					id: `run-${r.id}`,
					label: r.title,
					hint: ui.projects.find((p) => p.id === r.projectId)?.name ?? 'Task',
					run: () => ui.openRun(r.id, null, r.projectId)
				})),
				...ui.drafts.filter((d) => !d.projectId || ui.projectIds.has(d.projectId)).map((d) => ({
					id: `draft-${d.id}`,
					label: d.prompt.split('\n')[0].slice(0, 80) || 'Untitled draft',
					hint: 'Draft',
					run: () => draft.openSaved(d)
				}))
			]
		});

		const workspace: Command[] = [
			{ id: 'view-files', label: 'Files & Editor', hint: 'Full width', run: () => ui.open('files') },
			{ id: 'view-terminals', label: 'Live Terminals', hint: 'Full width', run: () => ui.open('terminals') },
			{ id: 'view-git', label: 'Git & Diffs', hint: 'Full width', run: () => ui.open('git') }
		];
		if (ui.runId) {
			workspace.push({ id: 'view-activity', label: 'Task activity & evidence', hint: 'Full width', run: () => ui.openActivity('summary') });
		}
		workspace.push(
			{ id: 'view-agents', label: 'Agents & History', hint: 'Sessions', run: () => ui.open('agents') },
			{ id: 'view-usage', label: 'Usage & Quotas', hint: 'Tokens', run: () => ui.openUsage(ui.runId ?? '') },
			{ id: 'view-resources', label: 'Server Resources', hint: 'Limits', run: () => ui.open('resources') },
			{ id: 'view-workflows', label: 'Saved teams', hint: 'Workflows', run: () => ui.open('workflows') },
			{ id: 'view-skills', label: 'Skills', hint: 'Instructions', run: () => ui.open('skills') },
			{ id: 'view-harness', label: 'Harness & Rules', hint: 'Policies', run: () => ui.open('harness') },
			{ id: 'view-machines', label: 'Computers & Tools', hint: 'Machines', run: () => ui.open('machines') },
			{ id: 'view-settings', label: 'Settings', hint: 'Preferences', run: () => ui.open('settings') },
			{ id: 'view-help', label: 'Help & Shortcuts', hint: 'Guide', run: () => (ui.helpOpen = true) }
		);
		list.push({ title: 'Workspace', items: workspace });

		const q = queryText.trim().toLowerCase();
		if (!q) return list;
		return list
			.map((g) => ({
				title: g.title,
				items: g.items.filter((i) => `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(q))
			}))
			.filter((g) => g.items.length > 0);
	});

	const flat = $derived(groups.flatMap((g) => g.items));

	$effect(() => {
		if (!ui.actionsOpen) return;
		returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		queryText = '';
		activeId = flat[0]?.id ?? null;
		void tick().then(() => inputEl?.focus());
	});

	$effect(() => {
		if (!ui.actionsOpen) return;
		if (!activeId || !flat.some((i) => i.id === activeId)) {
			activeId = flat[0]?.id ?? null;
		}
	});

	function close() {
		ui.actionsOpen = false;
		const el = returnFocus;
		returnFocus = null;
		void tick().then(() => el?.focus());
	}

	function activate(item: Command) {
		ui.actionsOpen = false;
		returnFocus = null;
		item.run();
	}

	function onGlobalKey(event: KeyboardEvent) {
		if (composing(event) || ownsKeys(event.target)) return;
		if (modKey(event) && event.key.toLowerCase() === 'k') {
			event.preventDefault();
			if (ui.actionsOpen) close();
			else ui.actionsOpen = true;
			return;
		}
		if (!ui.actionsOpen) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopImmediatePropagation();
			close();
			return;
		}
		if (moveIn(event, flat.map((i) => i.id), activeId, (id) => (activeId = id))) {
			event.stopImmediatePropagation();
			return;
		}
		if (pressedEnter(event)) {
			const selected = flat.find((i) => i.id === activeId);
			if (selected) {
				event.preventDefault();
				event.stopImmediatePropagation();
				activate(selected);
			}
		}
	}
</script>

<svelte:window onkeydown={onGlobalKey} />

{#if ui.actionsOpen}
	<div class="fixed inset-0 z-50 flex items-end justify-center bg-black/55 sm:items-center sm:p-4" role="presentation">
		<button type="button" class="absolute inset-0 cursor-default" aria-label="Close actions" onclick={close}></button>
		<div
			class="bg-popover border-border relative z-10 flex max-h-[82dvh] w-full flex-col overflow-hidden rounded-t-2xl border shadow-2xl sm:max-h-[30rem] sm:w-[min(32rem,calc(100vw-2rem))] sm:rounded-xl"
			role="dialog"
			aria-modal="true"
			aria-label="Actions"
		>
			<div class="border-border flex h-12 shrink-0 items-center gap-2.5 border-b px-4">
				<Search class="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
				<input
					bind:this={inputEl}
					bind:value={queryText}
					type="text"
					class="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-base outline-none"
					placeholder="Search actions, views, projects…"
					aria-label="Search actions"
					aria-autocomplete="list"
					aria-controls="actions-listbox"
					aria-activedescendant={activeId ? `act-${activeId}` : undefined}
				/>
				<kbd class="keycap text-muted-foreground">Esc</kbd>
			</div>

			<div id="actions-listbox" role="listbox" aria-label="Available actions" class="min-h-0 flex-1 overflow-y-auto p-1.5">
				{#if flat.length === 0}
					<p class="text-muted-foreground px-3 py-6 text-center text-sm">No matching actions</p>
				{:else}
					{#each groups as group (group.title)}
						<div class="text-muted-foreground px-2.5 pt-2.5 pb-1 text-xs font-semibold">{group.title}</div>
						{#each group.items as item (item.id)}
							<button
								id="act-{item.id}"
								type="button"
								role="option"
								aria-selected={activeId === item.id}
								class="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors {activeId === item.id ? 'bg-accent text-foreground' : 'text-foreground/90 hover:bg-muted'}"
								onmouseenter={() => (activeId = item.id)}
								onclick={() => activate(item)}
							>
								<span class="truncate font-medium">{item.label}</span>
								{#if item.hint}
									<span class="text-muted-foreground shrink-0 truncate text-xs">{item.hint}</span>
								{/if}
							</button>
						{/each}
					{/each}
				{/if}
			</div>
		</div>
	</div>
{/if}
