<script lang="ts">
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import { onDestroy, onMount } from 'svelte';
	import X from '@lucide/svelte/icons/x';
	import { scale } from '$lib/stores/scale.svelte';
	import type * as Monaco from 'monaco-editor/editor/editor.api';
	import { api, attempt, query } from '$lib/api';
	import { ui, type OpenFile } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';

	interface Loaded {
		model: Monaco.editor.ITextModel;
		original?: Monaco.editor.ITextModel;
		mtime: number;
		saved: number;
		binary: boolean;
	}

	let host: HTMLDivElement;
	let diffHost: HTMLDivElement;
	let kit: typeof import('./monaco') | null = $state(null);
	let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
	let diff: Monaco.editor.IStandaloneDiffEditor | null = null;
	const loaded = new Map<string, Loaded>();
	let current = $state<Loaded | null>(null);

	const keyOf = (f: OpenFile) => `${f.machineId}:${f.path}:${!!f.diff}`;
	/** The file whose text is in the editor; another one may still be on its way. */
	let shown = $state<string | null>(null);
	const active = $derived(ui.files.find((f) => keyOf(f) === ui.activeFile) ?? null);
	const opening = $derived(Boolean(active) && shown !== ui.activeFile);

	onMount(async () => {
		kit = await import('./monaco');
		// Left before the editor had loaded: there is nothing to draw it in any more.
		if (!host) return;
		const options = { theme: 'workspace', automaticLayout: true, fontSize: Math.round(scale.rem * 0.8125), minimap: { enabled: false }, scrollBeyondLastLine: false };
		editor = kit.monaco.editor.create(host, { ...options, model: null });
		editor.addCommand(kit.monaco.KeyMod.CtrlCmd | kit.monaco.KeyCode.KeyS, () => void save());
		diff = kit.monaco.editor.createDiffEditor(diffHost, { ...options, readOnly: true, originalEditable: false });
	});
	onDestroy(() => {
		editor?.dispose();
		diff?.dispose();
		for (const file of loaded.values()) {
			file.model.dispose();
			file.original?.dispose();
		}
	});

	async function load(file: OpenFile): Promise<Loaded> {
		const { monaco, languageFor } = kit!;
		const language = languageFor(file.path);
		if (file.diff) {
			const status = await api('GET', `/api/git/status${query({ machine: file.machineId, path: file.path.slice(0, file.path.lastIndexOf('/')) })}`);
			if (!status.repo) throw new Error('This file is not in a Git repository');
			const versions = await api('GET', `/api/git/diff${query({ machine: file.machineId, path: status.repo, file: file.path.slice(status.repo.length + 1) })}`);
			return {
				model: monaco.editor.createModel(versions.modified, language),
				original: monaco.editor.createModel(versions.original, language),
				mtime: 0,
				saved: 0,
				binary: false
			};
		}
		const content = await api('GET', `/api/files/content${query({ machine: file.machineId, path: file.path })}`);
		const model = monaco.editor.createModel(content.content, language);
		const entry = { model, mtime: content.mtime, saved: model.getAlternativeVersionId(), binary: content.binary };
		model.onDidChangeContent(() => (file.dirty = model.getAlternativeVersionId() !== entry.saved));
		return entry;
	}

	$effect(() => {
		const fontSize = Math.round(scale.rem * 0.8125);
		if (!kit) return;
		editor?.updateOptions({ fontSize });
		diff?.updateOptions({ fontSize });
	});

	$effect(() => {
		const file = active;
		if (!kit || !file) return void (current = null);
		const key = keyOf(file);
		void (async () => {
			let entry = loaded.get(key);
			// A comparison is read again each time so that it is current.
			if (!entry || file.diff) {
				const fresh = await attempt(() => load(file));
				if (!fresh) return close(file, true);
				entry?.model.dispose();
				entry?.original?.dispose();
				loaded.set(key, (entry = fresh));
			}
			if (ui.activeFile !== key) return;
			current = entry;
			shown = key;
			if (entry.original) diff!.setModel({ original: entry.original, modified: entry.model });
			else {
				editor!.setModel(entry.model);
				editor!.updateOptions({ readOnly: entry.binary });
			}
		})();
	});

	async function save() {
		const file = active;
		const entry = file && loaded.get(keyOf(file));
		if (!file || !entry || file.diff || entry.binary) return;
		const body = { machine: file.machineId, path: file.path, content: entry.model.getValue() };
		await attempt(async () => {
			let result;
			try {
				result = await api('PUT', '/api/files/content', { ...body, expectedMtime: entry.mtime });
			} catch (error) {
				if ((error as { status?: number }).status !== 409) throw error;
				if (!(await ui.confirm('The file changed on disk', `Overwrite ${file.path} with your version?`, 'Overwrite'))) return;
				result = await api('PUT', '/api/files/content', body);
			}
			entry.mtime = result.mtime;
			entry.saved = entry.model.getAlternativeVersionId();
			file.dirty = false;
			ui.notify('Saved');
		});
	}

	async function close(file: OpenFile, force = false) {
		if (!force && file.dirty && !(await ui.confirm('Discard unsaved changes?', file.path, 'Discard'))) return;
		const key = keyOf(file);
		ui.files = ui.files.filter((f) => keyOf(f) !== key);
		if (ui.activeFile === key) ui.activeFile = ui.files.length ? keyOf(ui.files[ui.files.length - 1]) : null;
		const entry = loaded.get(key);
		editor?.setModel(null);
		diff?.setModel(null);
		entry?.model.dispose();
		entry?.original?.dispose();
		loaded.delete(key);
		if (shown === key) shown = null;
	}
</script>

<div class="flex h-full flex-col">
	<div class="border-border flex shrink-0 overflow-x-auto border-b" role="tablist" aria-label="Open files">
		{#each ui.files as file (keyOf(file))}
			<div class="border-border flex items-center gap-1 border-r pr-1 pl-2 {ui.activeFile === keyOf(file) ? 'bg-accent' : ''}">
				<button role="tab" aria-selected={ui.activeFile === keyOf(file)} class="py-1 whitespace-nowrap" title="{ui.machineName(file.machineId)}:{file.path}" onclick={() => (ui.activeFile = keyOf(file))}>
					{file.path.split('/').pop()}{file.diff ? ' (changes)' : ''}
					{#if file.dirty}<span class="text-foreground" title="Unsaved changes">●</span>{/if}
				</button>
				<button class="text-muted-foreground hover:text-foreground" aria-label="Close {file.path}" onclick={() => close(file)}><X class="size-3" /></button>
			</div>
		{/each}
	</div>
	{#if active}
		<div class="border-border text-muted-foreground flex shrink-0 items-center gap-2 border-b px-2 py-1">
			<span class="mono min-w-0 flex-1 truncate"><strong class="text-foreground">{ui.machineName(active.machineId)}</strong> {active.path}</span>
			{#if !active.diff}
				<Button size="xs" variant="outline" onclick={() => ui.openFile(active!.machineId, active!.path, true)}>Changes</Button>
				<Button size="xs" disabled={!active.dirty} onclick={save}>Save</Button>
			{/if}
		</div>
		{#if current?.binary && !opening}<p class="text-muted-foreground p-3">This is a binary file. Download it from the Files tab.</p>{/if}
	{:else}
		<p class="hint p-6">No file open. Choose one from the Files tab on the left.</p>
	{/if}
	{#if opening}<Skeleton kind="code" label="Loading {active?.path.split('/').pop()}" count={14} />{/if}
	<div bind:this={host} class="min-h-0 flex-1 {active && !active.diff && !opening ? '' : 'hidden'}" data-testid="editor"></div>
	<div bind:this={diffHost} class="min-h-0 flex-1 {active?.diff && !opening ? '' : 'hidden'}"></div>
</div>
