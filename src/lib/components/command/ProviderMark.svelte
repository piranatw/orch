<script lang="ts">
	import Terminal from '@lucide/svelte/icons/terminal';
	import { PROVIDER_LABEL, type Provider } from '$shared/types';
	import { PROVIDER_COLOR } from '$lib/format';

	let { provider }: { provider: Provider | 'shell' } = $props();
	const letter = $derived(provider === 'codex' ? 'C' : provider === 'claude' ? 'C' : provider === 'antigravity' ? 'G' : '');
	const name = $derived(provider === 'shell' ? 'Shell' : PROVIDER_LABEL[provider]);
</script>

{#if provider === 'shell'}
	<span class="text-muted-foreground inline-flex size-5 shrink-0 items-center justify-center" title={name} role="img" aria-label={name}>
		<Terminal class="size-4" strokeWidth={1.75} />
	</span>
{:else}
	<span
		class="inline-flex size-5 shrink-0 items-center justify-center font-sans text-sm font-bold"
		style="color:{PROVIDER_COLOR[provider]}"
		title={name}
		role="img"
		aria-label={name}
	>
		{letter}
	</span>
{/if}
