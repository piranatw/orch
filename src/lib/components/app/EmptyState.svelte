<script lang="ts">
	import type { Component, Snippet } from 'svelte';

	let { icon: Icon, title, text, children }: { icon: Component<{ class?: string; strokeWidth?: number }>; title: string; text: string; children?: Snippet } = $props();
</script>

<div class="border-border flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center">
	<Icon class="text-muted-foreground size-6" strokeWidth={1.5} />
	<p class="text-base font-medium">{title}</p>
	<p class="hint max-w-md">{text}</p>
	{#if children}<div class="mt-2 flex flex-wrap justify-center gap-2">{@render children()}</div>{/if}
</div>
