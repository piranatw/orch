<script lang="ts">
	import { onMount, tick } from 'svelte';
	import AlertCircle from '@lucide/svelte/icons/alert-circle';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import FolderOpen from '@lucide/svelte/icons/folder-open';
	import Plus from '@lucide/svelte/icons/plus';
	import Server from '@lucide/svelte/icons/server';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import Wrench from '@lucide/svelte/icons/wrench';
	import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import { PROVIDERS } from '$shared/types';
	import { ago, label as statusLabel, plural, PROVIDER_NAME, shortPath } from '$lib/format';
	import { composing, moveIn, ownsKeys, pressedEnter } from '$lib/keys';
	import { draft, providerSummary } from '$lib/draft.svelte';
	import { ui } from '$lib/state.svelte';
	import Panel from './Panel.svelte';

	interface Row {
		id: string;
		group: string;
		icon: 'alert' | 'active' | 'dot' | 'plus' | 'team' | 'folder' | 'host' | 'setup' | 'view';
		title: string;
		subtitle: string;
		meta: string;
		actionLabel: string;
		run: () => void;
	}

	let queryText = $state('');
	let activeId = $state<string | null>(null);
	let searchEl = $state<HTMLInputElement | null>(null);
	let showSetupGuide = $state(false);

	const hostName = $derived(ui.machine?.name ?? ui.machineName(ui.machineId));
	const readyTools = $derived(PROVIDERS.filter((p) => ui.machine?.clis?.find((c) => c.provider === p)?.available));
	const toolsChecked = $derived(ui.machine?.clis !== null && ui.machine?.clis !== undefined);

	$effect(() => {
		void draft.ensureForProject(ui.projectId);
	});

	onMount(() => {
		void tick().then(() => searchEl?.focus());
	});

	const rows = $derived.by((): Row[] => {
		const q = queryText.trim().toLowerCase();
		const all: Row[] = [];
		const attentionRunIds = new Set<string>();

		// 1. Needs attention: pending permissions first, then failed / waiting_input runs.
		for (const perm of ui.pendingPermissions) {
			const run = ui.runs.find((r) => r.id === perm.runId);
			const session = ui.sessions.find((s) => s.id === perm.sessionId);
			const who = session ? (PROVIDER_NAME[session.provider] ?? session.name) : 'An agent';
			if (run) attentionRunIds.add(run.id);
			all.push({
				id: `perm-${perm.id}`,
				group: 'Needs attention',
				icon: 'alert',
				title: run?.title ?? 'Permission request',
				subtitle: `${who} needs permission`,
				meta: ago(perm.createdAt),
				actionLabel: 'Review request',
				run: () => {
					if (perm.runId) ui.openRun(perm.runId, perm.sessionId, run?.projectId);
				}
			});
		}
		for (const run of ui.runs) {
			if (attentionRunIds.has(run.id)) continue;
			if (run.status === 'failed' || run.status === 'waiting_input') {
				attentionRunIds.add(run.id);
				all.push({
					id: `attn-${run.id}`,
					group: 'Needs attention',
					icon: 'alert',
					title: run.title,
					subtitle: run.status === 'failed' ? 'Failed — needs attention' : 'Waiting for your reply',
					meta: ago(run.updatedAt),
					actionLabel: 'Open task',
					run: () => ui.openRun(run.id, null, run.projectId)
				});
			}
		}

		// 2. Recent runs (for current project if selected, otherwise all).
		const projectRuns = ui.runs
			.filter((r) => !attentionRunIds.has(r.id) && (!ui.projectId || r.projectId === ui.projectId))
			.slice(0, 8);
		for (const run of projectRuns) {
			const activeSessions = ui.sessions.filter(
				(s) => s.runId === run.id && ['running', 'starting', 'reviewing', 'waiting_permission', 'waiting_children'].includes(s.status)
			).length;
			const active = ['running', 'starting', 'reviewing', 'waiting_children', 'waiting_permission', 'queued'].includes(run.status);
			const subtitle = active
				? activeSessions > 0
					? `${plural(activeSessions, 'agent')} working`
					: statusLabel(run.status)
				: providerSummary(run.definition);
			all.push({
				id: `run-${run.id}`,
				group: 'Recent',
				icon: active ? 'active' : 'dot',
				title: run.title,
				subtitle,
				meta: ago(run.updatedAt),
				actionLabel: 'Open task',
				run: () => ui.openRun(run.id, null, run.projectId)
			});
		}

		// 3. Commands.
		if (q) {
			all.push({
				id: 'cmd-new-query',
				group: 'Commands',
				icon: 'plus',
				title: `New task “${queryText.trim()}”`,
				subtitle: `${draft.teamLabel} · opens editable draft`,
				meta: 'Draft',
				actionLabel: 'Edit draft',
				run: () => draft.startDraft(queryText.trim())
			});
		}

		const openFolderRow: Row = {
			id: 'cmd-open-folder',
			group: 'Commands',
			icon: 'folder',
			title: 'Open project folder',
			subtitle: ui.project ? shortPath(ui.project.path) : `Browse on ${hostName}`,
			meta: 'Files',
			actionLabel: 'Open folder',
			run: () => void ui.openProject()
		};

		const changeComputerRow: Row = {
			id: 'cmd-change-computer',
			group: 'Commands',
			icon: 'host',
			title: 'Change computer',
			subtitle: ui.machines.length > 1 ? `Current: ${hostName} (${ui.machines.length} available)` : `Current: ${hostName} — add or configure hosts`,
			meta: 'Host',
			actionLabel: 'Manage hosts',
			run: () => ui.open('machines')
		};

		if (!ui.project) {
			// On a clean install, Open project folder is first and Change computer sits beside it.
			all.push(openFolderRow);
			all.push(changeComputerRow);
		}

		if (toolsChecked && readyTools.length === 0) {
			all.push({
				id: 'cmd-setup-tool',
				group: 'Commands',
				icon: 'setup',
				title: 'Set up an assistant tool',
				subtitle: 'No CLI detected yet — check sign-in for codex, claude, or agy',
				meta: 'Setup',
				actionLabel: showSetupGuide ? 'Hide guide' : 'Show guide',
				run: () => (showSetupGuide = !showSetupGuide)
			});
		}

		all.push({
			id: 'cmd-start-task',
			group: 'Commands',
			icon: 'plus',
			title: 'Start a task',
			subtitle: draft.teamLabel,
			meta: 'New',
			actionLabel: 'New task',
			run: () => draft.startDraft()
		});

		all.push({
			id: 'cmd-change-team',
			group: 'Commands',
			icon: 'team',
			title: 'Change team',
			subtitle: draft.summary,
			meta: 'Team',
			actionLabel: 'Edit team',
			run: () => ui.open('team')
		});

		if (ui.project) {
			all.push(openFolderRow);
		}

		// When filtering, also include full-width views and secondary tools so everything is searchable.
		if (q) {
			const views: [string, string, string, () => void][] = [
				['view-files', 'Files & Editor', 'Browse project files and edit code', () => ui.open('files')],
				['view-terminals', 'Live Terminals', 'Interactive shell and agent terminals', () => ui.open('terminals')],
				['view-git', 'Git & Diffs', 'Changed files, branches and diffs', () => ui.open('git')],
				['view-agents', 'Agents & History', 'All runs and live sessions', () => ui.open('agents')],
				['view-usage', 'Usage & Quotas', 'Token usage by provider and subtree', () => ui.openUsage(ui.runId ?? '')],
				['view-workflows', 'Saved teams', 'Manage reusable team presets', () => ui.open('workflows')],
				['view-skills', 'Skills', 'Reusable instructions for agents', () => ui.open('skills')],
				['view-harness', 'Harness & Rules', 'Delegation, review and safety rules', () => ui.open('harness')],
				['view-machines', 'Computers & Tools', 'SSH hosts, folders and installed CLIs', () => ui.open('machines')],
				['view-settings', 'Settings', 'Projects, authentication and shortcuts', () => ui.open('settings')]
			];
			for (const [id, title, subtitle, run] of views) {
				all.push({ id, group: 'Workspace', icon: 'view', title, subtitle, meta: 'Open', actionLabel: 'Open', run });
			}
		}

		if (!q) return all;
		return all.filter((r) => r.id === 'cmd-new-query' || `${r.title} ${r.subtitle} ${r.meta} ${r.group}`.toLowerCase().includes(q));
	});

	const groups = $derived.by(() => {
		const order: string[] = [];
		const map = new Map<string, Row[]>();
		for (const row of rows) {
			if (!map.has(row.group)) {
				order.push(row.group);
				map.set(row.group, []);
			}
			map.get(row.group)!.push(row);
		}
		return order.map((title) => ({ title, items: map.get(title)! }));
	});

	const activeRow = $derived(rows.find((r) => r.id === activeId) ?? rows[0] ?? null);

	$effect(() => {
		if (!rows.length) {
			activeId = null;
			return;
		}
		if (!activeId || !rows.some((r) => r.id === activeId)) {
			// On a clean install with no pending attention/runs, select Open project folder.
			const cleanDefault = !ui.project && !queryText.trim() ? rows.find((r) => r.id === 'cmd-open-folder') : null;
			activeId = (cleanDefault ?? rows[0]).id;
		}
	});

	$effect(() => {
		ui.screenCommands = [
			{ id: 'home-new', label: 'Start a task', hint: draft.teamLabel, run: () => draft.startDraft(queryText.trim() || undefined) },
			{ id: 'home-team', label: 'Change team', hint: draft.summary, run: () => ui.open('team') },
			{ id: 'home-folder', label: 'Open project folder', hint: hostName, run: () => void ui.openProject() },
			{ id: 'home-computer', label: 'Change computer', hint: hostName, run: () => ui.open('machines') }
		];
	});

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (composing(event) || ownsKeys(event.target)) return;
		if (event.key === 'Escape' && queryText) {
			event.preventDefault();
			queryText = '';
			searchEl?.focus();
			return;
		}
		if (moveIn(event, rows.map((r) => r.id), activeRow?.id ?? null, (id) => (activeId = id))) {
			document.getElementById(`home-${activeId}`)?.scrollIntoView({ block: 'nearest' });
			return;
		}
		if (pressedEnter(event) && activeRow) {
			event.preventDefault();
			activeRow.run();
		}
	}
</script>

<svelte:window onkeydown={onKey} />

<Panel
	primaryLabel={activeRow?.actionLabel ?? ''}
	onPrimary={() => activeRow?.run()}
	showGlobalApproval={false}
>
	{#snippet header()}
		<input
			bind:this={searchEl}
			bind:value={queryText}
			type="text"
			class="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xl leading-7 font-normal outline-none"
			placeholder="Search tasks or describe what you want to do…"
			aria-label="Search tasks or describe what you want to do"
			aria-autocomplete="list"
			aria-controls="home-listbox"
			aria-activedescendant={activeRow ? `home-${activeRow.id}` : undefined}
		/>
	{/snippet}

	{#snippet headerRight()}
		<button
			type="button"
			class="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm transition-colors"
			onclick={() => ui.open('team')}
			title="Change team for new tasks"
		>
			<span>Team</span>
			<span class="text-muted-foreground/50">/</span>
			<span class="text-foreground font-medium">{draft.teamLabel}</span>
		</button>
	{/snippet}

	<div class="sr-only" aria-live="polite">
		{#if activeRow}{activeRow.title}, {activeRow.subtitle}{/if}
	</div>

	<div id="home-listbox" role="listbox" aria-label="Tasks and commands" class="pb-3">
		{#each groups as group (group.title)}
			<div class="section-title">{group.title}</div>
			<div class="px-2">
				{#each group.items as row (row.id)}
					{const selected = $derived(activeRow?.id === row.id)}
					<button
						id="home-{row.id}"
						type="button"
						role="option"
						aria-selected={selected}
						class="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors {selected ? 'bg-accent' : 'hover:bg-muted/70'}"
						onmouseenter={() => (activeId = row.id)}
						onclick={row.run}
					>
						<span class="flex size-5 shrink-0 items-center justify-center">
							{#if row.icon === 'alert'}
								<AlertCircle class="text-attention size-4" strokeWidth={2} />
							{:else if row.icon === 'active'}
								<ChevronRight class="text-action size-4" strokeWidth={2.25} />
							{:else if row.icon === 'dot'}
								<span class="bg-muted-foreground/60 size-1.5 rounded-full"></span>
							{:else if row.icon === 'plus'}
								<Plus class="text-action size-4" strokeWidth={2} />
							{:else if row.icon === 'team'}
								<SlidersHorizontal class="text-action size-4" strokeWidth={1.75} />
							{:else if row.icon === 'folder'}
								<FolderOpen class="text-action size-4" strokeWidth={1.75} />
							{:else if row.icon === 'host'}
								<Server class="text-muted-foreground size-4" strokeWidth={1.75} />
							{:else if row.icon === 'setup'}
								<Wrench class="text-attention size-4" strokeWidth={1.75} />
							{:else}
								<ArrowUpRight class="text-muted-foreground size-4" strokeWidth={1.75} />
							{/if}
						</span>

						<div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
							<span class="text-foreground truncate text-base leading-6 font-medium">{row.title}</span>
							{#if row.subtitle}
								<span class="text-muted-foreground truncate text-sm leading-5">{row.subtitle}</span>
							{/if}
						</div>

						{#if row.meta}
							<span class="text-muted-foreground shrink-0 text-sm whitespace-nowrap">{row.meta}</span>
						{/if}
					</button>
				{/each}
			</div>
		{/each}

		{#if showSetupGuide}
			<div class="border-border mx-5 mt-3 border-t pt-3 text-sm">
				<p class="text-foreground font-medium">Set up one assistant CLI on {hostName}</p>
				<p class="text-muted-foreground mt-1">
					You can still browse folders and edit files right now. To run tasks, install and sign in to at least one tool in your terminal:
				</p>
				<div class="mono text-muted-foreground mt-2 space-y-1">
					<div><span class="text-foreground">codex login status</span> — OpenAI Codex</div>
					<div><span class="text-foreground">claude auth status</span> — Claude Code</div>
					<div><span class="text-foreground">agy --version</span> — Google Antigravity</div>
				</div>
				<div class="mt-2.5 flex flex-wrap gap-4">
					<button type="button" class="action-link" onclick={() => ui.open('machines')}>Open Computers &amp; Tools to re-check</button>
					<button type="button" class="text-muted-foreground hover:text-foreground" onclick={() => (showSetupGuide = false)}>Dismiss</button>
				</div>
			</div>
		{/if}
	</div>
</Panel>
