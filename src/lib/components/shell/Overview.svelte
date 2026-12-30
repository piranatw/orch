<script lang="ts">
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import { tick, untrack } from 'svelte';
	import CircleAlert from '@lucide/svelte/icons/circle-alert';
	import CircleCheck from '@lucide/svelte/icons/circle-check';
	import CircleDashed from '@lucide/svelte/icons/circle-dashed';
	import Clock from '@lucide/svelte/icons/clock-3';
	import Columns from '@lucide/svelte/icons/columns-3';
	import GitPullRequest from '@lucide/svelte/icons/git-pull-request';
	import List from '@lucide/svelte/icons/list';
	import type { FolderInfo } from '$shared/types';
	import { api } from '$lib/api';
	import { draft } from '$lib/stores/draft.svelte';
	import { ago } from '$lib/format';
	import { projectFolders } from '$lib/folders';
	import { ui } from '$lib/stores/state.svelte';
	import { BUCKETS, groupItems, locationOf, matches, projectTone, toneOf, type Item } from '$lib/domain/tasks';
	import { view } from '$lib/stores/view.svelte';
	import GetStarted from '$lib/components/common/GetStarted.svelte';
	import Location from '$lib/components/task/WorktreePicker.svelte';
	import Worktrees from '$lib/components/task/WorktreesPanel.svelte';

	let { items }: { items: Item[] } = $props();

	const icons = { attention: CircleAlert, running: Clock, review: GitPullRequest, drafts: CircleDashed, done: CircleCheck };
	let scroller = $state<HTMLElement | null>(null);
	let folder = $state<FolderInfo | null>(null);

	const project = $derived(ui.projects.find((p) => p.id === ui.scope) ?? null);
	const title = $derived(project?.name ?? (ui.scope === 'inbox' ? 'Inbox' : 'Overview'));
	const projectName = (id: string | null) => ui.projects.find((p) => p.id === id)?.name ?? '';
	const visible = $derived(
		items.filter(
			(i) =>
				(project ? i.projectId === project.id : ui.scope !== 'inbox' || i.bucket === 'attention') &&
				(view.prefs.status === 'all' || i.bucket === view.prefs.status) &&
				matches(i, ui.search, projectName(i.projectId))
		)
	);
	// Inside one project there is only one project to group by.
	const by = $derived(project ? 'status' : view.prefs.group);
	const groups = $derived.by(() => {
		const all = groupItems(visible, by, ui.projects);
		if (by !== 'status') return all;
		if (ui.scope === 'inbox') return all.filter(g => g.items.length);
		return all.filter(g => view.prefs.status === 'all' || g.id === view.prefs.status);
	});
	const firstUse = $derived(ui.ready && !ui.projects.length && !items.length);

	$effect(() => {
		const id = project?.id;
		void ui.version.run;
		untrack(() => {
			if (!folder || folder.path !== project?.path) folder = (id && projectFolders.get(id)) || null;
		});
		if (!id) return void (folder = null);
		void api<FolderInfo>('GET', `/api/projects/${id}/folder`)
			.then((found) => {
				projectFolders.set(id, found);
				if (ui.scope === id) folder = found;
			})
			.catch(() => (folder = null));
	});

	// A full-width view replaces the whole workspace; come back to the same place in the list.
	$effect(() => {
		if (!scroller) return;
		const element = scroller;
		void tick().then(() => (element.scrollTop = ui.listScroll));
	});

	function open(item: Item) {
		if (item.draft) return draft.openSaved(item.draft);
		ui.openRun(item.run!.id, null, item.run!.projectId);
	}

	/** Arrow keys move between tasks; Enter opens the focused one as any button does. */
	function move(event: KeyboardEvent) {
		if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
		const rows = [...scroller!.querySelectorAll<HTMLButtonElement>('button.task')];
		const at = rows.indexOf(document.activeElement as HTMLButtonElement);
		if (at < 0) return;
		event.preventDefault();
		const to = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
		rows[to].focus();
	}
</script>

{#if firstUse}
	<div class="body"><div class="scroll"><GetStarted /></div></div>
{:else}
	<div class="bar">
		<h1>{title}</h1>
		{#if ui.ready}<small>{visible.length} {visible.length === 1 ? 'task' : 'tasks'}</small>{/if}
		<span class="push"></span>
		{#if ui.worktreesOpen && project}
			<button class="outlined" onclick={() => (ui.worktreesOpen = false)}>Back to tasks</button>
		{:else}
			<select aria-label="Filter by status" value={view.prefs.status} onchange={(e) => view.set({ status: e.currentTarget.value as typeof view.prefs.status })}>
				<option value="all">All statuses</option>
				{#each BUCKETS as bucket (bucket.id)}<option value={bucket.id}>{bucket.label}</option>{/each}
			</select>
			{#if !project}
				<div class="switch" role="group" aria-label="Group by">
					<button class={{ active: view.prefs.group === 'project' }} aria-pressed={view.prefs.group === 'project'} onclick={() => view.set({ group: 'project' })}>Projects</button>
					<button class={{ active: view.prefs.group === 'status' }} aria-pressed={view.prefs.group === 'status'} onclick={() => view.set({ group: 'status' })}>Status</button>
				</div>
			{/if}
			<div class="switch" role="group" aria-label="Layout">
				<button class={{ active: view.prefs.layout === 'list' }} aria-pressed={view.prefs.layout === 'list'} onclick={() => view.set({ layout: 'list' })}><List />List</button>
				<button class={{ active: view.prefs.layout === 'board' }} aria-pressed={view.prefs.layout === 'board'} onclick={() => view.set({ layout: 'board' })}><Columns />Board</button>
			</div>
		{/if}
	</div>

	{#if project}
		<div class="context" data-testid="project-context">
			<span title={project.path}>{ui.machineName(project.machineId)} · {project.path}</span>
			{#if folder?.git}
				<button class="outlined" aria-pressed={ui.worktreesOpen} onclick={() => (ui.worktreesOpen = !ui.worktreesOpen)}>Worktrees</button>
			{:else if folder}
				<span class="push">{folder.error ?? 'Folder · No Git worktrees'}</span>
			{/if}
		</div>
	{/if}

	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="body" onkeydown={move}>
		<div class="scroll" bind:this={scroller} onscroll={() => (ui.listScroll = scroller!.scrollTop)}>
			{#if !ui.ready}
				<Skeleton label="Loading tasks" count={6} />
			{:else if ui.worktreesOpen && project}
				{#if !folder}
					<Skeleton label="Checking the repository" count={3} />
				{:else if folder.git}
					<Worktrees {project} {folder} />
				{:else}
					<p class="empty">{folder.error ?? 'This folder is not a Git repository. There are no worktrees.'}</p>
				{/if}
			{:else if groups.length}
				<div class={['groups', view.prefs.layout === 'board' ? 'board' : by === 'project' && 'tiles']}>
					{#each groups as group (group.id)}
						<section aria-label={group.label}>
							{const Icon = $derived(icons[group.id as keyof typeof icons])}
							<div class="group" style="--c:{group.tone}">
								{#if by === 'project'}
									<span class="dot"></span>
								{:else}
									<Icon />
								{/if}
								<h2>{group.label}</h2>
								<small>{group.items.length}</small>
							</div>
							{#if !group.items.length}
								<p class="muted py-2 text-xs">{ui.search ? 'No matching tasks' : 'No tasks'}</p>
							{/if}
							{#each group.items as item (item.key)}
								<button class={['task', ui.screen === 'task' && ui.runId === item.key && 'selected']} data-run={item.run?.id} onclick={() => open(item)}>
									<b>
										{#if by === 'status' && !project}<span class="dot" style="--c:{projectTone(ui.projects, item.projectId)}" title={projectName(item.projectId)}></span>{/if}
										{item.title}
									</b>
									{#if item.run}
										<Location location={locationOf(item.run)} />
									{:else}
										<Location location={{ kind: 'folder', text: 'Draft', full: 'Not started', extra: 0 }} />
									{/if}
									<span class="status" style="--c:{toneOf(item.bucket)}">{item.label}</span>
									<time>{ago(item.time)}</time>
								</button>
							{/each}
						</section>
					{/each}
				</div>
			{:else}
				<p class="empty">
					{ui.search || view.prefs.status !== 'all' ? 'No matching tasks' : ui.scope === 'inbox' ? 'Nothing needs you right now' : 'No tasks yet. Use New task to start in this folder.'}
				</p>
			{/if}
		</div>
	</div>
{/if}
