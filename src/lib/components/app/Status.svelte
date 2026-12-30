<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import X from '@lucide/svelte/icons/x';
	import CircleAlert from '@lucide/svelte/icons/circle-alert';
	import CircleDashed from '@lucide/svelte/icons/circle-dashed';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Square from '@lucide/svelte/icons/square';
	import Unplug from '@lucide/svelte/icons/unplug';
	import type { Status } from '$shared/types';
	import { label } from '$lib/format';

	// The shape says what is happening; only failure is coloured.
	let { status, compact = false }: { status: Status; compact?: boolean } = $props();
	const icons = {
		queued: CircleDashed,
		starting: LoaderCircle,
		running: LoaderCircle,
		reviewing: LoaderCircle,
		waiting_input: CircleAlert,
		waiting_permission: CircleAlert,
		waiting_children: CircleDashed,
		completed: Check,
		failed: X,
		interrupted: Square,
		disconnected: Unplug
	};
	const Icon = $derived(icons[status]);
	const busy = $derived(status === 'running' || status === 'starting' || status === 'reviewing');
	const tone = $derived(status === 'failed' ? 'text-destructive' : status === 'completed' || status === 'queued' || status === 'waiting_children' ? 'text-muted-foreground' : 'text-foreground');
</script>

<span class="inline-flex items-center gap-1.5 whitespace-nowrap {tone}" title={label(status)}>
	<Icon class="size-3.5 shrink-0 {busy ? 'animate-spin motion-reduce:animate-none' : ''}" strokeWidth={1.75} />
	{#if compact}<span class="sr-only">{label(status)}</span>{:else}{label(status)}{/if}
</span>
