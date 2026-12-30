<script lang="ts">
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import Folder from '@lucide/svelte/icons/folder';
	import { SvelteSet } from 'svelte/reactivity';
	import { changeOf, treeOf, type TreeFolder } from '$lib/domain/tree';

	interface Props {
		files: { path: string; status?: string }[];
		selected?: string | null;
		onselect: (path: string) => void;
	}
	let { files, selected = null, onselect }: Props = $props();

	const tree = $derived(treeOf(files.map((f) => f.path)));
	const status = $derived(new Map(files.map((f) => [f.path, f.status ? changeOf(f.status) : undefined])));
	// Folders start open; only the ones you closed are remembered.
	const closed = new SvelteSet<string>();
	const indent = (depth: number) => `padding-left: ${0.5 + depth * 1.1}rem`;
</script>

{#snippet level(folder: TreeFolder, depth: number)}
	{#each folder.folders as child (child.path)}
		<li>
			<button class="row" style={indent(depth)} title={child.path} aria-expanded={!closed.has(child.path)} onclick={() => closed.delete(child.path) || closed.add(child.path)}>
				<ChevronRight class={['size-3.5 shrink-0 transition-transform', !closed.has(child.path) && 'rotate-90']} />
				<Folder class="text-action size-4 shrink-0" />
				<span class="min-w-0 truncate">{child.name}</span>
				<span class="text-muted-foreground ml-auto shrink-0">{child.count}</span>
			</button>
			{#if !closed.has(child.path)}<ul>{@render level(child, depth + 1)}</ul>{/if}
		</li>
	{/each}
	{#each folder.files as file (file.path)}
		<li>
			<button class="row" style={indent(depth)} title={[file.path, status.get(file.path)?.label].filter(Boolean).join(' · ')} aria-current={selected === file.path ? 'true' : undefined} onclick={() => onselect(file.path)}>
				<span class={['mono w-5 shrink-0 text-center font-semibold', status.get(file.path)?.tone]}>{status.get(file.path)?.letter ?? ''}</span>
				<span class={['min-w-0 truncate', status.get(file.path)?.tone, status.get(file.path)?.letter === 'D' && 'line-through']}>{file.name}</span>
			</button>
		</li>
	{/each}
{/snippet}

<ul class="tree" aria-label="Changed files">{@render level(tree, 0)}</ul>

<style>
	.tree,
	.tree ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
</style>
