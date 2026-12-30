<script lang="ts">
	import { scale } from '$lib/scale.svelte';

	// A draggable divider. `size` is the width, in rem, of the panel on the side given by `side`.
	let { size = $bindable(), side, min = 11, max = 40, store }: { size: number; side: 'left' | 'right'; min?: number; max?: number; store: string } = $props();

	const clamp = (value: number) => Math.min(max, Math.max(min, value));
	$effect(() => {
		localStorage.setItem(store, String(size));
	});

	function drag(event: PointerEvent) {
		const start = event.clientX;
		const initial = size;
		const target = event.currentTarget as HTMLElement;
		target.setPointerCapture(event.pointerId);
		const move = (e: PointerEvent) => (size = clamp(initial + ((e.clientX - start) / scale.rem) * (side === 'left' ? 1 : -1)));
		const stop = () => {
			target.removeEventListener('pointermove', move);
			target.removeEventListener('pointerup', stop);
		};
		target.addEventListener('pointermove', move);
		target.addEventListener('pointerup', stop);
	}
	function key(event: KeyboardEvent) {
		const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
		if (step) size = clamp(size + step * (side === 'left' ? 1 : -1));
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	role="separator"
	aria-orientation="vertical"
	aria-label="Resize panel"
	aria-valuenow={size}
	tabindex="0"
	class="bg-border hover:bg-primary focus-visible:bg-primary w-px shrink-0 cursor-col-resize outline-none after:absolute after:-ml-1 after:h-full after:w-2 max-md:hidden"
	onpointerdown={drag}
	onkeydown={key}
></div>
