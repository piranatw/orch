<script lang="ts">
	import type { Snippet } from 'svelte';

	// Every page starts the same way: what it is, what it is for, and its main actions.
	let { title, description, actions }: { title: string; description: string; actions?: Snippet } = $props();
</script>

<header class="flex flex-wrap items-start gap-3 pb-2">
	<div class="min-w-0 flex-1">
		<h1 class="text-2xl leading-8 font-semibold">{title}</h1>
		<p class="hint max-w-2xl">{description}</p>
	</div>
	{#if actions}<div class="flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
</header>
