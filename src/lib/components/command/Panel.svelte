<script lang="ts">
	// A sheet over the workspace, used by the detailed team editor.
	import type { Snippet } from 'svelte';
	import X from '@lucide/svelte/icons/x';
	import { ui } from '$lib/state.svelte';

	let {
		header,
		headerRight,
		children,
		primaryLabel = '',
		onPrimary,
		primaryDisabled = false
	}: {
		header: Snippet;
		headerRight?: Snippet;
		children: Snippet;
		primaryLabel?: string;
		onPrimary?: () => void;
		primaryDisabled?: boolean;
		/** Passed only by the replaced screens (Home, Draft), which nothing imports any more. */
		primaryKey?: string;
		showGlobalApproval?: boolean;
	} = $props();
</script>

<div class="fixed inset-0 z-40 flex items-center justify-center bg-black/55 sm:p-4" role="presentation">
	<div
		class="bg-popover border-border flex h-dvh w-screen flex-col overflow-hidden sm:h-[min(40rem,calc(100dvh-2rem))] sm:w-[min(44rem,calc(100vw-2rem))] sm:rounded-2xl sm:border sm:shadow-2xl"
		role="dialog"
		aria-modal="true"
		aria-label="Edit team"
	>
		<header class="border-border flex min-h-14 shrink-0 items-center gap-3 border-b px-5">
			<div class="flex min-w-0 flex-1 items-center gap-2">{@render header()}</div>
			{#if headerRight}<div class="flex shrink-0 items-center gap-2">{@render headerRight()}</div>{/if}
			<button type="button" class="hover:bg-muted rounded-md p-1.5" aria-label="Close team editor" onclick={() => ui.back()}>
				<X class="size-4" />
			</button>
		</header>

		<div class="min-h-0 flex-1 overflow-y-auto">{@render children()}</div>

		<footer class="border-border flex shrink-0 justify-end gap-2 border-t px-5 py-3">
			<button type="button" class="hover:bg-muted rounded-md px-3 py-1.5 font-medium" onclick={() => ui.back()}>Cancel</button>
			{#if primaryLabel && onPrimary}
				<button type="button" class="bg-primary text-primary-foreground rounded-md px-3 py-1.5 font-semibold disabled:opacity-40" disabled={primaryDisabled} onclick={onPrimary}>
					{primaryLabel}
				</button>
			{/if}
		</footer>
	</div>
</div>
