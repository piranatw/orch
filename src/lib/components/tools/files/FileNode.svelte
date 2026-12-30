<script lang="ts">
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import { PROVIDERS, PROVIDER_LABEL, type FileEntry, type Provider } from '$shared/types';
	import { api, attempt, query } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import FileNode from './FileNode.svelte';
	import { prefetchFolder } from '$lib/folders';
	import type { Explorer } from './explorer.svelte';

	let {
		explorer,
		entry,
		depth,
		root,
		onclosed
	}: {
		explorer: Explorer;
		entry: FileEntry;
		depth: number;
		root?: { path: string; workspaceId?: string };
		onclosed?: () => void;
	} = $props();

	const isDir = $derived(entry.type === 'dir');
	const parent = $derived(entry.path.slice(0, entry.path.lastIndexOf('/')) || '/');
	let menu = $state(false);
	let dropping = $state(false);
	let fileInput: HTMLInputElement | undefined = $state();

	function activate() {
		if (isDir) void explorer.toggle(entry.path);
		else {
			explorer.selectedDir = parent;
			ui.openFile(ui.machineId, entry.path);
		}
	}

	async function upload(files: FileList | File[]) {
		for (const file of files) {
			await attempt(async () => {
				const params = { machine: ui.machineId, dir: entry.path, name: file.name };
				try {
					await api('POST', `/api/files/upload${query(params)}`, file);
				} catch (error) {
					if ((error as { status?: number }).status !== 409) throw error;
					if (!(await ui.confirm('Overwrite file?', `${file.name} already exists in ${entry.path}.`, 'Overwrite'))) return;
					await api('POST', `/api/files/upload${query({ ...params, overwrite: 1 })}`, file);
				}
			});
		}
		explorer.open[entry.path] = true;
		await explorer.load(entry.path);
	}

	async function drop(event: DragEvent) {
		if (!isDir) return;
		event.preventDefault();
		event.stopPropagation();
		dropping = false;
		const moved = event.dataTransfer?.getData('application/x-aw-path');
		if (moved) {
			const target = `${entry.path}/${moved.split('/').pop()}`;
			if (target === moved || !(await ui.confirm('Move item?', `${moved}\n→ ${target}`, 'Move'))) return;
			await attempt(async () => {
				await api('POST', '/api/files/rename', { machine: ui.machineId, from: moved, to: target });
				await explorer.refresh();
			});
		} else if (event.dataTransfer?.files.length) await upload(event.dataTransfer.files);
	}

	async function act(action: string) {
		menu = false;
		const machine = ui.machineId;
		if (action === 'attach') {
			if (!ui.attachments.includes(entry.path)) ui.attachments.push(entry.path);
			ui.notify(`Attached ${entry.name} to the next task`);
		} else if (action === 'project') {
			await attempt(async () => {
				const project = await api('POST', '/api/projects', { machineId: machine, path: entry.path });
				await ui.reload();
				ui.selectProject(project.id);
				ui.notify(`Project ${project.name} is ready`);
			});
		} else if (action === 'terminal' || PROVIDERS.includes(action as Provider)) {
			await attempt(async () => {
				const provider = action === 'terminal' ? 'shell' : action;
				const session = await api('POST', '/api/terminals', { machineId: machine, cwd: entry.path, provider, projectId: ui.projectId });
				await ui.reload();
				ui.terminalIds.push(session.id);
				ui.sessionId = session.id;
				ui.openTerminal(session.id);
			});
		} else if (action === 'diff') ui.openFile(machine, entry.path, true);
		else if (action === 'upload') fileInput?.click();
		else if (action === 'download') location.href = `/api/files/download${query({ machine, path: entry.path })}`;
		else if (action === 'rename') {
			const name = await ui.ask({ title: 'Rename', value: entry.name, confirm: 'Rename' });
			if (!name || name === entry.name) return;
			await attempt(async () => {
				await api('POST', '/api/files/rename', { machine, from: entry.path, to: `${parent}/${name}` });
				await explorer.load(parent);
			});
		} else if (action === 'delete') {
			if (!(await ui.confirm(`Delete ${entry.name}?`, `${entry.path} on ${ui.machine?.name}${isDir ? ' and everything inside it' : ''} will be permanently removed.`, 'Delete'))) return;
			await attempt(async () => {
				await api('POST', '/api/files/delete', { machine, path: entry.path, confirm: true });
				await explorer.load(parent);
			});
		} else if (action === 'transfer') {
			const others = ui.machines.filter((m) => m.id !== machine);
			const name = await ui.ask({ title: `Copy to another machine (${others.map((m) => m.name).join(', ')})`, value: others[0]?.name ?? '', confirm: 'Next' });
			const to = others.find((m) => m.name === name);
			if (!to) return name === null ? undefined : ui.notify('Unknown machine name', true);
			const dir = await ui.ask({ title: `Destination folder on ${to.name}`, value: to.defaultCwd, confirm: 'Copy' });
			if (!dir) return;
			await attempt(async () => {
				await api('POST', '/api/files/transfer', { fromMachine: machine, fromPath: entry.path, toMachine: to.id, toDir: dir, confirm: true });
				ui.notify(`Copied ${entry.name} to ${to.name}:${dir}`);
			});
		} else if (action === 'close' && root?.workspaceId) {
			await attempt(() => api('DELETE', `/api/workspaces/${root.workspaceId}`));
			onclosed?.();
		}
	}

	const actions = $derived(
		[
			isDir && ['project', 'Open as project'],
			isDir && ['terminal', 'Open terminal here'],
			...(isDir ? PROVIDERS.map((p) => [p, `Start ${PROVIDER_LABEL[p]} here`]) : []),
			isDir && ['upload', 'Upload files…'],
			!isDir && ['diff', 'Show Git changes'],
			!isDir && ['download', 'Download'],
			!isDir && ui.machines.length > 1 && ['transfer', 'Copy to machine…'],
			['attach', 'Attach to task'],
			!root && ['rename', 'Rename…'],
			!root && ['delete', 'Delete…'],
			root?.workspaceId && ['close', 'Close folder']
		].filter(Boolean) as [string, string][]
	);
</script>

<div role="treeitem" tabindex="-1" onpointerenter={() => isDir && !explorer.open[entry.path] && prefetchFolder(ui.machineId, entry.path)} aria-expanded={isDir ? !!explorer.open[entry.path] : undefined} aria-selected={explorer.selectedDir === entry.path}>
	<div
		class="row group relative {dropping ? 'ring-primary ring-1' : ''}"
		style="padding-left:{depth * 12 + 4}px"
		role="presentation"
		draggable={!root}
		ondragstart={(e) => e.dataTransfer?.setData('application/x-aw-path', entry.path)}
		ondragover={(e) => isDir && (e.preventDefault(), (dropping = true))}
		ondragleave={() => (dropping = false)}
		ondrop={drop}
		oncontextmenu={(e) => (e.preventDefault(), (menu = true))}
	>
		<button class="flex min-w-0 flex-1 items-center gap-1 text-left" onclick={activate} title={entry.path}>
			{#if isDir}
				{#if explorer.open[entry.path]}<ChevronDown class="size-3 shrink-0" />{:else}<ChevronRight class="size-3 shrink-0" />{/if}
			{:else}
				<span class="w-3 shrink-0"></span>
			{/if}
			<span class="truncate {root ? 'font-semibold' : ''}">{entry.name}</span>
		</button>
		<button class="text-muted-foreground opacity-0 group-hover:opacity-100 focus:opacity-100" aria-label="Actions for {entry.name}" aria-haspopup="menu" onclick={() => (menu = !menu)}>
			<Ellipsis class="size-3.5" />
		</button>
		{#if menu}
			<button class="fixed inset-0 z-30 cursor-default" aria-label="Close menu" onclick={() => (menu = false)}></button>
			<div class="bg-popover border-border absolute top-5 right-0 z-40 w-44 rounded-md border p-1 shadow-xl" role="menu">
				{#each actions as [id, name] (id)}
					<button class="row" role="menuitem" onclick={() => act(id)}>{name}</button>
				{/each}
			</div>
		{/if}
	</div>
	<input type="file" multiple class="hidden" bind:this={fileInput} onchange={(e) => e.currentTarget.files && upload(e.currentTarget.files)} />
	{#if isDir && explorer.open[entry.path]}
		<div role="group">
			{#each explorer.children[entry.path] ?? [] as child (child.path)}
				<FileNode {explorer} entry={child} depth={depth + 1} />
			{:else}
				{#if explorer.children[entry.path]}
					<p class="text-muted-foreground" style="padding-left:{depth * 12 + 32}px">empty</p>
				{:else if explorer.failed[entry.path]}
					<p class="text-muted-foreground" style="padding-left:{depth * 12 + 32}px">Could not be read. <button class="link" onclick={() => explorer.load(entry.path)}>Try again</button></p>
				{:else}
					<Skeleton kind="tree" label="Loading {entry.name}" count={4} indent={(depth * 12 + 32) / 16} />
				{/if}
			{/each}
		</div>
	{/if}
</div>
