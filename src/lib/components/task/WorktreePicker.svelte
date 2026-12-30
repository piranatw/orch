<script lang="ts">
	import Folder from '@lucide/svelte/icons/folder-open';
	import GitBranch from '@lucide/svelte/icons/git-branch';
	import type { Location } from '$lib/domain/tasks';

	let { location }: { location: Location } = $props();
</script>

<span class="location" title={location.full}>
	{#if location.kind === 'branch'}<GitBranch />{:else}<Folder />{/if}
	<span>{location.text}</span>
	{#if location.extra}<span aria-label="{location.extra} more worktrees">+{location.extra}</span>{/if}
</span>
