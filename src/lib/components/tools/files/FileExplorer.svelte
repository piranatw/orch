<script lang="ts">
	import FilePlus from '@lucide/svelte/icons/file-plus';
	import FolderPlus from '@lucide/svelte/icons/folder-plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import { untrack } from 'svelte';
	import { api, attempt, query } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import FileNode from './FileNode.svelte';
	import { Explorer } from './explorer.svelte';

	const explorer = new Explorer();
	let workspaces = $state<{ id: string; machineId: string; path: string; name: string }[]>([]);
	let search = $state('');
	let mode = $state<'name' | 'content'>('name');
	let results = $state<{ path: string; line: number | null; text: string }[] | null>(null);

	const loadWorkspaces = () => attempt(async () => (workspaces = await api('GET', '/api/workspaces')));
	$effect(() => {
		void ui.version.project;
		void loadWorkspaces();
	});

	// Opened folders and projects on the selected machine.
	const roots = $derived.by(() => {
		const seen = new Map<string, { path: string; name: string; workspaceId?: string }>();
		for (const p of ui.projects) if (p.machineId === ui.machineId) seen.set(p.path, { path: p.path, name: p.name });
		for (const w of workspaces) if (w.machineId === ui.machineId) seen.set(w.path, { path: w.path, name: w.name, workspaceId: w.id });
		return [...seen.values()];
	});

	$effect(() => {
		void ui.machineId;
		explorer.reset();
		untrack(() => {
			if (ui.revealFolder) {
				void explorer.toggle(ui.revealFolder);
				ui.revealFolder = null;
			}
		});
		results = null;
	});

	async function runSearch(event: SubmitEvent) {
		event.preventDefault();
		if (!search.trim()) return (results = null);
		const selected = explorer.selectedDir ?? roots[0]?.path;
		if (!selected) return ui.notify('Open a folder first', true);
		await attempt(async () => (results = await api('GET', `/api/files/search${query({ machine: ui.machineId, path: selected, q: search, mode })}`)));
	}

	async function createIn(type: 'file' | 'dir') {
		const dir = explorer.selectedDir ?? roots[0]?.path;
		if (!dir) return ui.notify('Open a folder first', true);
		const name = await ui.ask({ title: `New ${type === 'dir' ? 'folder' : 'file'} in ${dir}`, value: '', confirm: 'Create' });
		if (!name) return;
		await attempt(async () => {
			await api('POST', '/api/files/create', { machine: ui.machineId, path: `${dir}/${name}`, type });
			await explorer.load(dir);
		});
	}
</script>

<div class="flex min-h-0 flex-1 flex-col">
	<form class="flex items-center gap-1 px-3 pb-2" onsubmit={runSearch}>
		<input class="control flex-1" placeholder="Search files" aria-label="Search files" bind:value={search} oninput={() => !search && (results = null)} />
		<Button type="button" variant="outline" size="sm" title="Search by file name or inside files" onclick={() => (mode = mode === 'name' ? 'content' : 'name')}>{mode === 'name' ? 'Name' : 'Text'}</Button>
	</form>
	<div class="text-muted-foreground flex justify-end gap-1 px-3 pb-1">
		<button class="hover:text-foreground hover:bg-muted rounded p-1" title="New file" aria-label="New file" onclick={() => createIn('file')}><FilePlus class="size-4" strokeWidth={1.5} /></button>
		<button class="hover:text-foreground hover:bg-muted rounded p-1" title="New folder" aria-label="New folder" onclick={() => createIn('dir')}><FolderPlus class="size-4" strokeWidth={1.5} /></button>
		<button class="hover:text-foreground hover:bg-muted rounded p-1" title="Refresh" aria-label="Refresh files" onclick={() => explorer.refresh()}><RefreshCw class="size-4" strokeWidth={1.5} /></button>
	</div>
	<div class="min-h-0 flex-1 overflow-auto px-1 pb-2" role="tree" aria-label="Files">
		{#if results}
			<p class="text-muted-foreground px-2 py-1">{results.length} result{results.length === 1 ? '' : 's'}</p>
			{#each results as result (result.path + result.line)}
				<button class="row" onclick={() => ui.openFile(ui.machineId, result.path)} title={result.path}>
					<span class="min-w-0 truncate">
						{result.path.split('/').pop()}{result.line ? `:${result.line}` : ''}
						<span class="text-muted-foreground">{result.text || result.path}</span>
					</span>
				</button>
			{/each}
		{:else}
			{#each roots as root (root.path)}
				<FileNode {explorer} root={root} entry={{ name: root.name, path: root.path, type: 'dir', size: 0, mtime: 0 }} depth={0} onclosed={loadWorkspaces} />
			{:else}
				<p class="hint px-2 py-2">No folder is open. <button class="link" onclick={() => ui.openProject()}>Choose a folder</button></p>
			{/each}
		{/if}
	</div>
</div>
