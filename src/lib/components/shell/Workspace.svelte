<script lang="ts">
	import Box from '@lucide/svelte/icons/box';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import Menu from '@lucide/svelte/icons/menu';
	import Plus from '@lucide/svelte/icons/plus';
	import Search from '@lucide/svelte/icons/search';
	import { draft } from '$lib/stores/draft.svelte';
	import { composing, MOD, ownsKeys } from '$lib/keys';
	import { ui } from '$lib/stores/state.svelte';
	import { itemsOf } from '$lib/domain/tasks';
	import Team from '$lib/components/team/TeamSheet.svelte';
	import Composer from '$lib/components/task/TaskComposer.svelte';
	import Inspector from '$lib/components/task/TaskInspector.svelte';
	import Overview from './Overview.svelte';
	import Sidebar from './Sidebar.svelte';
	import './workspace.css';

	const items = $derived(itemsOf(ui.runs, ui.drafts, (id) => ui.activity(id)).filter((item) => !item.projectId || ui.projectIds.has(item.projectId)));
	// The inspector stays behind the new-task and team screens when they were opened from it.
	const inspecting = $derived(ui.screen === 'task' && Boolean(ui.runId));
	const elsewhere = $derived(ui.pendingPermissions.find((p) => !inspecting || p.runId !== ui.runId) ?? null);

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (event.key !== 'Escape' || composing(event) || ownsKeys(event.target) || event.defaultPrevented) return;
		// The new-task and team screens close themselves.
		if (ui.screen !== 'home' && ui.screen !== 'task') return;
		if (ui.navOpen) ui.navOpen = false;
		else if (ui.screen === 'task') {
			// Outermost first: execution, then the wide view, then the task.
			if (ui.executionOpen) ui.executionOpen = false;
			else if (ui.inspectorFull) ui.inspectorFull = false;
			else ui.home();
		} else if (ui.search) ui.search = '';
		else if (ui.worktreesOpen) ui.worktreesOpen = false;
		else return;
		event.preventDefault();
	}
</script>

<svelte:window onkeydown={onKey} />

<div class="ws">
	<Sidebar {items} />
	{#if ui.navOpen}<button class="scrim" aria-label="Close navigation" onclick={() => (ui.navOpen = false)}></button>{/if}

	<main>
		<header class="top">
			<button class="menu" aria-label="Open navigation" aria-expanded={ui.navOpen} onclick={() => (ui.navOpen = true)}><Menu /></button>
			<span class="crumb"><Box /></span>
			<span class="crumb">Workspace</span>
			<span class="crumb"><ChevronRight /></span>
			<label class="search">
				<Search />
				<input type="search" placeholder="Search tasks" aria-label="Search tasks" bind:value={ui.search} oninput={() => ui.screen === 'task' && ui.home()} />
			</label>
			<span class="push"></span>
			{#if elsewhere}
				<button class="asking" onclick={() => elsewhere.runId && ui.openRun(elsewhere.runId, elsewhere.sessionId)}>Permission needed</button>
			{/if}
			<button class="wide-only" aria-haspopup="dialog" aria-expanded={ui.actionsOpen} onclick={() => (ui.actionsOpen = true)}>Actions <kbd>{MOD} K</kbd></button>
			<button class="primary" onclick={() => draft.startDraft()}><Plus />New task</button>
		</header>

		<Overview {items} />
		{#if inspecting}<Inspector />{/if}
		{#if ui.screen === 'draft'}<Composer />{/if}
	</main>
</div>
{#if ui.screen === 'team'}<Team />{/if}
