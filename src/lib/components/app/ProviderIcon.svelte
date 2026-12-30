<script lang="ts">
	import { PROVIDER_LABEL, type Provider } from '$shared/types';
	import { PROVIDER_COLOR, PROVIDER_SHORT } from '$lib/format';

	let { provider }: { provider: Provider | 'shell' } = $props();
	const name = $derived(provider === 'shell' ? 'Shell' : PROVIDER_LABEL[provider]);
</script>

<span
	class="inline-flex h-5 w-6 shrink-0 items-center justify-center rounded font-mono text-[0.6875rem] font-semibold"
	style="color:{PROVIDER_COLOR[provider]};background:color-mix(in srgb, {PROVIDER_COLOR[provider]} 16%, transparent)"
	title={name}
	role="img"
	aria-label={name}>{PROVIDER_SHORT[provider]}</span
>
