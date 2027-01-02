<script lang="ts">
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import { DropdownMenu } from 'bits-ui';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import { attempt } from '$lib/api';
	import Activity from '@lucide/svelte/icons/activity';
	import Blocks from '@lucide/svelte/icons/blocks';
	import CommandIcon from '@lucide/svelte/icons/command';
	import Gauge from '@lucide/svelte/icons/gauge';
	import Files from '@lucide/svelte/icons/files';
	import FolderOpen from '@lucide/svelte/icons/folder-open';
	import GitCompare from '@lucide/svelte/icons/git-compare';
	import Inbox from '@lucide/svelte/icons/inbox';
	import Layers from '@lucide/svelte/icons/layers';
	import LayoutGrid from '@lucide/svelte/icons/layout-grid';
	import Server from '@lucide/svelte/icons/server';
	import Settings from '@lucide/svelte/icons/settings';
	import ShieldCheck from '@lucide/svelte/icons/shield-check';
	import Terminal from '@lucide/svelte/icons/terminal';
	import Users from '@lucide/svelte/icons/users';
	import Wand from '@lucide/svelte/icons/wand-sparkles';
	import { ui } from '$lib/stores/state.svelte';
	import { projectTone, type Item } from '$lib/domain/tasks';

	let { items }: { items: Item[] } = $props();

	const inbox = $derived(items.filter((i) => i.bucket === 'attention').length);
	const perProject = (id: string) => items.filter((i) => i.projectId === id).length;

	const tools = [
		{ label: 'Files & Editor', icon: Files, open: () => ui.open('files') },
		{ label: 'Terminals', icon: Terminal, open: () => ui.open('terminals') },
		{ label: 'Git & Diffs', icon: GitCompare, open: () => ui.open('git') },
		{ label: 'Agents & History', icon: Activity, open: () => ui.open('agents') },
		{ label: 'Saved teams', icon: Users, open: () => ui.open('workflows') },
		{ label: 'Skills', icon: Wand, open: () => ui.open('skills') },
		{ label: 'Harness & Rules', icon: ShieldCheck, open: () => ui.open('harness') },
		{ label: 'Usage & Quotas', icon: Blocks, open: () => ui.openUsage(ui.runId ?? '') },
		{ label: 'Server Resources', icon: Gauge, open: () => ui.open('resources') },
		{ label: 'Workspace setup', icon: Layers, open: () => (ui.setupOpen = true) },
		{ label: 'Computers', icon: Server, open: () => ui.open('machines') },
		{ label: 'Settings', icon: Settings, open: () => ui.open('settings') },
		// The header button is hidden on a phone, and there is no shortcut to press there.
		{ label: 'All actions', icon: CommandIcon, open: () => (ui.actionsOpen = true) }
	];
	const go = (open: () => void) => {
		ui.navOpen = false;
		open();
	};
</script>

<aside class={{ open: ui.navOpen }} aria-label="Workspace navigation">
	<div class="brand"><Layers strokeWidth={2.5} />Orch</div>
	<button class={{ active: ui.scope === 'overview' }} aria-current={ui.scope === 'overview' ? 'page' : undefined} onclick={() => ui.show('overview')}>
		<LayoutGrid /><span>Overview</span><span class="count">{ui.ready ? items.length : ''}</span>
	</button>
	<button class={{ active: ui.scope === 'inbox' }} aria-current={ui.scope === 'inbox' ? 'page' : undefined} onclick={() => ui.show('inbox')}>
		<Inbox /><span>Inbox</span><span class="count">{ui.ready ? inbox : ''}</span>
	</button>

	<h2>Projects</h2>
	<button class="open-folder" onclick={() => void ui.openProject()}><FolderOpen /><span>Open folder</span></button>
	{#if !ui.ready}<Skeleton kind="tree" label="Loading projects" count={3} indent={0.625} />{/if}
	{#each ui.projects as project (project.id)}
		<div class="project-row">
			<button
				class={{ active: ui.scope === project.id }}
				aria-current={ui.scope === project.id ? 'page' : undefined}
				title="{ui.machineName(project.machineId)} · {project.path}"
				onclick={() => ui.show(project.id)}
			>
				<span class="dot" style="--c:{projectTone(ui.projects, project.id)}"></span>
				<span>{project.name}{ui.machines.length > 1 ? ` · ${ui.machineName(project.machineId)}` : ''}</span>
				<span class="count">{perProject(project.id)}</span>
			</button>
			<DropdownMenu.Root>
				<DropdownMenu.Trigger class="more" aria-label="Project actions for {project.name}"><Ellipsis /></DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content class="project-actions" align="end" sideOffset={4}>
						<DropdownMenu.Item onSelect={() => void attempt(() => ui.renameProject(project))}>Rename project</DropdownMenu.Item>
						<DropdownMenu.Item onSelect={() => { ui.show(project.id); ui.revealFolder = project.path; ui.open('files'); }}>Open folder in editor</DropdownMenu.Item>
						<DropdownMenu.Item onSelect={() => { ui.show(project.id); ui.worktreesOpen = true; }}>Manage worktrees</DropdownMenu.Item>
						<DropdownMenu.Separator />
						<DropdownMenu.Item onSelect={() => void attempt(() => ui.changeVisibility(project, 'archived'))}>Archive project</DropdownMenu.Item>
						<DropdownMenu.Item class="text-destructive" onSelect={() => void attempt(() => ui.changeVisibility(project, 'removed'))}>Remove project</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		</div>
	{/each}

	<h2>Tools</h2>
	{#each tools as tool (tool.label)}
		<button onclick={() => go(tool.open)}><tool.icon /><span>{tool.label}</span></button>
	{/each}

	<div class="foot" data-testid="connection" title={ui.connected ? 'Connected to the server' : ui.ready ? 'Not connected' : 'Connecting to the server'}>
		<span class="dot" style="--c:{ui.connected ? '#70d7a0' : ui.ready ? '#ff8a80' : '#a1a2ac'}"></span>
		{ui.connected ? 'Connected' : ui.ready ? 'Reconnecting…' : 'Connecting…'}
	</div>
</aside>
