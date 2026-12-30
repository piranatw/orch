<script lang="ts">
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import { tick, untrack } from 'svelte';
	import Folder from '@lucide/svelte/icons/folder';
	import CornerLeftUp from '@lucide/svelte/icons/corner-left-up';
	import type { FileEntry, FolderInfo } from '$shared/types';
	import { api, query } from '$lib/api';
	import { knownFolder, prefetchFolder, readFolder } from '$lib/folders';
	import { ui } from '$lib/stores/state.svelte';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';

	// Works like Go to Folder in Finder: type a path, suggestions follow, Tab completes.
	const SLOW_AFTER = 10_000;
	const pending = new Map<string, symbol>();
	const offline = 'Connection to Orch lost. Waiting to reconnect…';
	let chosen = $state('local');
	let typed = $state('');
	let picked = $state(-1);
	let input = $state<HTMLInputElement | null>(null);
	let list = $state<HTMLElement | null>(null);
	/** Folder names by parent folder, for as long as the dialog is open. */
	let listings = $state<Record<string, string[]>>({});
	let failures = $state<Record<string, string>>({});
	/** Whether the folder about to be opened is a Git repository. */
	let info = $state<FolderInfo | null>(null);

	const machine = $derived(ui.folderRequest ? ui.machines.find((m) => m.id === chosen) : undefined);
	const machineId = $derived(machine?.id);
	const roots = $derived((machine?.roots ?? []).map((r) => r.replace(/\/+$/, '')));
	const home = $derived([machine?.defaultCwd ?? '', ...roots].map((p) => p.match(/^(\/(home|Users)\/[^/]+|\/root)(?=\/|$)/)?.[0]).find(Boolean) ?? machine?.defaultCwd ?? '');
	const full = $derived(typed.trim().replace(/^~(?=\/|$)/, home));

	// "/home/me/pro" looks for "pro" inside "/home/me/".
	const dir = $derived(full.slice(0, full.lastIndexOf('/') + 1));
	const partial = $derived(full.slice(dir.length));
	const allowed = $derived(roots.some((r) => `${dir}`.startsWith(`${r}/`)));
	// Above the allowed folders, only the way down to them is offered.
	const names = $derived(
		allowed
			? listings[dir]
			: dir
				? [...new Set(roots.filter((r) => r.startsWith(dir)).map((r) => r.slice(dir.length).split('/')[0]))]
				: []
	);
	const failure = $derived(allowed ? failures[dir] : undefined);
	const matches = $derived.by(() => {
		const want = partial.toLowerCase();
		const found = (names ?? []).filter((n) => n.toLowerCase().includes(want) && (partial.startsWith('.') || !n.startsWith('.')));
		const starts = (n: string) => n.toLowerCase().startsWith(want);
		return [...found.filter(starts), ...found.filter((n) => !starts(n))];
	});
	const target = $derived(full.replace(/\/+$/, ''));
	const canOpen = $derived(
		roots.some((r) => target === r || target.startsWith(`${r}/`)) && (partial ? (names?.includes(partial) ?? false) : listings[dir] !== undefined)
	);

	const dirs = (entries: FileEntry[]) => entries.filter((e) => e.type === 'dir').map((e) => e.name);
	async function load(id: string, folder: string, again = false) {
		const request = Symbol();
		pending.set(folder, request);
		const current = () => machineId === id && pending.get(folder) === request;
		delete failures[folder];
		const known = knownFolder(id, folder);
		if (known) listings[folder] = dirs(known);
		// A slow SSH tunnel can deliver a valid response well after the warning.
		const timer = setTimeout(() => {
			if (current() && !known) failures[folder] = 'Still waiting for folders from the server…';
		}, SLOW_AFTER);
		try {
			const entries = await readFolder(id, folder, !again);
			if (!current()) return;
			listings[folder] = dirs(entries);
			delete failures[folder];
		} catch (e) {
			if (current()) failures[folder] = e instanceof TypeError ? offline : (e as Error).message;
		} finally {
			clearTimeout(timer);
			if (current()) pending.delete(folder);
		}
	}

	async function go(path: string) {
		typed = path;
		picked = -1;
		await tick();
		input?.focus();
		input?.setSelectionRange(path.length, path.length);
		if (input) input.scrollLeft = input.scrollWidth;
	}
	const into = (name: string) => go(`${dir}${name}/`);
	const up = () => go(target.slice(0, target.lastIndexOf('/') + 1) || '/');

	$effect(() => {
		const request = ui.folderRequest;
		if (request) chosen = request.machineId;
	});
	$effect(() => {
		pending.clear();
		if (!ui.folderRequest || !machineId) return;
		untrack(() => {
			listings = {};
			failures = {};
			void go(`${machine!.defaultCwd.replace(/\/+$/, '')}/`);
		});
	});
	$effect(() => {
		if (!ui.folderRequest || !machineId || !allowed) return;
		const [id, folder] = [machineId, dir];
		untrack(() => {
			if (!listings[folder] && !pending.has(folder)) void load(id, folder);
		});
	});
	$effect(() => {
		if (!ui.connected) return;
		untrack(() => {
			if (machineId && allowed && failures[dir] === offline) void load(machineId, dir);
		});
	});
	$effect(() => {
		if (picked >= 0 && machineId && allowed && matches[picked]) prefetchFolder(machineId, `${dir}${matches[picked]}`);
		if (picked >= 0) list?.querySelector(`#folder-${picked}`)?.scrollIntoView({ block: 'nearest' });
	});
	$effect(() => {
		info = null;
		if (!canOpen || !machineId) return;
		const [id, path] = [machineId, target];
		const timer = setTimeout(async () => {
			const found = await api<FolderInfo>('GET', `/api/folders${query({ machine: id, path })}`).catch(() => null);
			if (id === machineId && path === target) info = found;
		}, 200);
		return () => clearTimeout(timer);
	});

	function open() {
		if (canOpen && machineId) ui.finishFolder({ machineId, path: target });
	}
	function submit() {
		if (picked >= 0 && matches[picked]) void into(matches[picked]);
		else if (canOpen) open();
		else if (partial && matches.length) void into(matches[0]);
	}
	function keydown(e: KeyboardEvent) {
		if (e.isComposing) return;
		if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && matches.length) {
			e.preventDefault();
			const step = e.key === 'ArrowDown' ? 1 : -1;
			picked = picked < 0 && step < 0 ? matches.length - 1 : (picked + step + matches.length) % matches.length;
		} else if (e.key === 'Tab' && !e.shiftKey && matches.length && (partial || picked >= 0)) {
			e.preventDefault();
			void into(matches[Math.max(picked, 0)]);
		}
	}
</script>

<Dialog.Root open={ui.folderRequest !== null} onOpenChange={(open) => !open && ui.finishFolder(null)}>
	<Dialog.Content class="flex max-h-[85dvh] flex-col sm:max-w-lg">
		<Dialog.Title>Choose a project folder</Dialog.Title>
		<Dialog.Description>The folder on {machine?.name ?? 'this computer'} that the agents will work in.</Dialog.Description>
		<label class="field">
			<span>Computer</span>
			<select class="control" bind:value={chosen}>
				{#each ui.machines as m (m.id)}<option value={m.id}>{m.name}</option>{/each}
			</select>
		</label>
		<form
			onsubmit={(e) => {
				e.preventDefault();
				submit();
			}}
		>
			<input
				class="control mono w-full"
				aria-label="Folder path"
				role="combobox"
				aria-expanded="true"
				aria-autocomplete="list"
				aria-controls="folder-list"
				aria-activedescendant={picked >= 0 ? `folder-${picked}` : undefined}
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
				placeholder="/path/to/folder or ~/folder"
				bind:this={input}
				bind:value={typed}
				oninput={() => (picked = -1)}
				onkeydown={keydown}
			/>
		</form>
		<div class="border-border h-64 min-h-32 overflow-auto rounded-lg border p-1" bind:this={list}>
			{#if target && !roots.includes(target)}
				<button class="row hint" onclick={up}><CornerLeftUp class="size-4" />Up one folder</button>
			{/if}
			<div id="folder-list" role="listbox" aria-label="Folders">
				{#each matches as name, i (name)}
					<button
						id="folder-{i}"
						role="option"
						aria-selected={i === picked}
						tabindex="-1"
						class={['row', i === picked && 'bg-accent']}
						onpointerenter={() => machineId && allowed && prefetchFolder(machineId, `${dir}${name}`)}
						onclick={() => into(name)}><Folder class="text-muted-foreground size-4" />{name}</button
					>
				{/each}
			</div>
			{#if failure}
				<div class="flex items-center gap-2 px-2 py-2">
					<p class={["flex-1", !pending.has(dir) && "text-destructive"]} role="status">{failure}</p>
					<Button size="sm" variant="outline" onclick={() => machineId && load(machineId, dir, true)}>Try again</Button>
				</div>
			{:else if !machine || !names}
				<Skeleton kind="tree" label="Loading folders" count={7} />
			{:else if !matches.length}
				<p class="hint px-2 py-2">
					{!full.startsWith('/')
						? 'Start the path with / or ~'
						: !allowed
							? 'Not inside an allowed folder.'
							: partial
								? `No folder here matches “${partial}”.`
								: 'No folders inside this one.'}
				</p>
			{/if}
		</div>
		<p class="hint break-words" data-testid="folder-kind">
			{#if !canOpen}
				Tab completes, ↑ ↓ choose, Enter opens. Type a dot to see hidden folders.
			{:else if !info}
				Checking the folder…
			{:else if info.git}
				Git repository · on {info.branch}
			{:else}
				{info.error ?? 'Plain folder · no Git worktrees or diffs'}
			{/if}
		</p>
		<p class="hint">
			Only folders allowed on this machine are shown.
			<button class="link" onclick={() => (ui.finishFolder(null), ui.open('machines'))}>Change allowed folders</button>
		</p>
		<div class="flex justify-end gap-2">
			<Button variant="ghost" onclick={() => ui.finishFolder(null)}>Cancel</Button>
			<Button disabled={!canOpen} onclick={open}>Open this folder</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>
