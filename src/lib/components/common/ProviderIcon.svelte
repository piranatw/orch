<script lang="ts">
	import Terminal from '@lucide/svelte/icons/terminal';
	import { PROVIDER_LABEL, type Provider } from '$shared/types';
	import { PROVIDER_COLOR, PROVIDER_SHORT } from '$lib/format';

	let { provider, variant = 'badge' }: { provider: Provider | 'shell'; variant?: 'badge' | 'mark' } = $props();
	const name = $derived(provider === 'shell' ? 'Shell' : PROVIDER_LABEL[provider]);
	const letter = $derived(provider === 'codex' ? 'C' : provider === 'claude' ? 'C' : provider === 'antigravity' ? 'G' : '');
</script>

{#if variant === 'mark'}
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
{:else}
	<span
		class="inline-flex h-5 w-6 shrink-0 items-center justify-center rounded font-mono text-[0.6875rem] font-semibold"
		style="color:{PROVIDER_COLOR[provider]};background:color-mix(in srgb, {PROVIDER_COLOR[provider]} 16%, transparent)"
		title={name}
		role="img"
		aria-label={name}>{PROVIDER_SHORT[provider]}</span
	>
{/if}
