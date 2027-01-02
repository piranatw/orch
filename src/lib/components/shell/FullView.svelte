<script lang="ts">
	import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import PanelLeft from '@lucide/svelte/icons/panel-left';
	import { composing, inField, MOD, ownsKeys } from '$lib/keys';
	import { ui, type Screen } from '$lib/stores/state.svelte';
	import Agents from '$lib/components/pages/Agents.svelte';
	import Harness from '$lib/components/pages/Harness.svelte';
	import Machines from '$lib/components/pages/Machines.svelte';
	import Resources from '$lib/components/pages/Resources.svelte';
	import Settings from '$lib/components/pages/Settings.svelte';
	import Skills from '$lib/components/pages/Skills.svelte';
	import Usage from '$lib/components/pages/Usage.svelte';
	import Workflows from '$lib/components/pages/Workflows.svelte';
	import AgentTree from '$lib/components/tools/activity/AgentTree.svelte';
	import Conversation from '$lib/components/tools/activity/ActivityStream.svelte';
	import EditorView from '$lib/components/tools/files/EditorView.svelte';
	import FileExplorer from '$lib/components/tools/files/FileExplorer.svelte';
	import GitPanel from '$lib/components/tools/git/GitPanel.svelte';
	import Terminals from '$lib/components/tools/terminals/Terminals.svelte';
	import { RunView } from '$lib/components/tools/activity/run.svelte';

	const LABELS: Record<Screen, string> = {
		home: 'Overview',
		draft: 'New task',
		team: 'Edit team',
		task: 'Task',
		files: 'Files & Editor',
		terminals: 'Live Terminals',
		git: 'Git & Diffs',
		activity: 'Task Activity',
		agents: 'Agents & History',
		workflows: 'Saved Teams',
		skills: 'Skills',
		harness: 'Harness & Rules',
		usage: 'Usage & Quotas',
		resources: 'Server Resources',
		machines: 'Computers & Tools',
		settings: 'Settings'
	};

	const view = new RunView();
	let filesOpen = $state(typeof matchMedia !== 'undefined' ? !matchMedia('(max-width: 56rem)').matches : true);

	$effect(() => {
		if (ui.screen !== 'activity') return;
		void ui.version.run;
		void ui.version.event;
		void ui.version.usage;
		void ui.version.session;
		void view.load(ui.runId);
	});

	const returnLabel = $derived(
		ui.previousScreen === 'task' && ui.run
			? `Back to ${ui.run.title}`
			: ui.previousScreen
				? `Back to ${LABELS[ui.previousScreen]}`
				: 'Back to Overview'
	);

	const pending = $derived(ui.pendingPermissions[0] ?? null);

	$effect(() => {
		ui.screenCommands = [
			{ id: 'full-back', label: returnLabel, hint: 'Esc', run: () => ui.back() },
			{ id: 'full-home', label: 'Go to overview', hint: 'Home', run: () => ui.show('overview') }
		];
	});

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (composing(event) || ownsKeys(event.target) || inField(event.target)) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			ui.back();
		}
	}
</script>

<svelte:window onkeydown={onKey} />

<div class="bg-background flex h-dvh w-screen flex-col overflow-hidden">
	<header class="border-border bg-surface flex h-11 shrink-0 items-center justify-between gap-3 border-b px-4 text-sm">
		<div class="flex min-w-0 items-center gap-2">
			<button
				type="button"
				class="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex max-w-64 items-center gap-1.5 truncate rounded-md px-2 py-1 font-medium transition-colors"
				onclick={() => ui.back()}
			>
				<ArrowLeft class="size-4 shrink-0" strokeWidth={1.75} />
				<span class="truncate">{returnLabel}</span>
			</button>
			<span class="text-muted-foreground/50">/</span>
			<span class="text-foreground truncate font-semibold">{LABELS[ui.screen]}</span>
			{#if ui.screen === 'files'}
				<button
					type="button"
					class="text-muted-foreground hover:text-foreground hover:bg-muted ml-1 inline-flex size-7 items-center justify-center rounded-md md:hidden"
					aria-label="Toggle file explorer"
					onclick={() => (filesOpen = !filesOpen)}
				>
					<PanelLeft class="size-4" />
				</button>
			{/if}
		</div>

		<div class="flex shrink-0 items-center gap-3">
			{#if pending}
				<button
					type="button"
					class="text-attention hover:bg-muted inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium"
					onclick={() => pending.runId && ui.openRun(pending.runId, pending.sessionId)}
				>
					<AlertTriangle class="size-3.5" />
					<span>Permission needed</span>
				</button>
			{/if}
			<span
				class="inline-flex items-center gap-1.5 text-xs {ui.connected ? 'text-muted-foreground' : 'text-destructive'}"
				data-testid="connection"
			>
				<span class="size-1.5 rounded-full {ui.connected ? 'bg-added/80' : 'bg-destructive'}"></span>
				<span class="max-sm:hidden">{ui.connected ? 'Connected' : 'Disconnected'}</span>
			</span>
			<button
				type="button"
				class="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium transition-colors"
				onclick={() => (ui.actionsOpen = !ui.actionsOpen)}
			>
				<span>Actions</span>
				<kbd class="keycap">{MOD} K</kbd>
			</button>
		</div>
	</header>

	<main class="relative min-h-0 flex-1 overflow-hidden">
		<!-- Keep EditorView mounted while in full-width views so unsaved changes survive switching. -->
		<div class="h-full {ui.screen === 'files' ? 'flex' : 'hidden'}">
			{#if filesOpen}
				<aside class="border-border bg-surface w-64 shrink-0 overflow-hidden border-r max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-20 max-md:shadow-2xl">
					<FileExplorer />
				</aside>
			{/if}
			<div class="min-w-0 flex-1">
				<EditorView />
			</div>
		</div>

		{#if ui.screen === 'terminals'}
			<Terminals />
		{:else if ui.screen === 'git'}
			<GitPanel />
		{:else if ui.screen === 'activity'}
			<div class="flex h-full min-h-0">
				{#if view.detail?.sessions.length}
					<aside class="border-border bg-surface hidden w-64 shrink-0 overflow-auto border-r lg:block">
						<div class="panel-title border-border border-b">Sessions</div>
						<AgentTree sessions={view.detail.sessions} usage={view.detail.usage.sessions} />
					</aside>
				{/if}
				<div class="min-w-0 flex-1">
					<Conversation {view} runs={ui.runs.filter((r) => !ui.projectId || r.projectId === ui.projectId)} />
				</div>
			</div>
		{:else if ui.screen === 'agents'}
			<Agents />
		{:else if ui.screen === 'workflows'}
			<Workflows />
		{:else if ui.screen === 'skills'}
			<Skills />
		{:else if ui.screen === 'harness'}
			<Harness />
		{:else if ui.screen === 'usage'}
			<Usage />
		{:else if ui.screen === 'resources'}
			<Resources />
		{:else if ui.screen === 'machines'}
			<Machines />
		{:else if ui.screen === 'settings'}
			<Settings />
		{/if}
	</main>
</div>
