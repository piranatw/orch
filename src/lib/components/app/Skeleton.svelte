<script lang="ts">
	let { label, kind = 'rows', count = 5, indent = 0.5 }: {
		/** What is being loaded, for screen readers. */
		label: string;
		/** The shape of what is coming: task rows, a folder tree, a conversation or lines of code. */
		kind?: 'rows' | 'tree' | 'log' | 'code';
		count?: number;
		/** Left space of a tree, in rem. */
		indent?: number;
	} = $props();

	// Uneven on purpose, and the same every time.
	const WIDTHS = [62, 41, 74, 53, 35, 68, 47];
	const width = (i: number) => `${WIDTHS[i % WIDTHS.length]}%`;
</script>

<div class={['skeleton', kind]} role="status" aria-label={label} data-testid="skeleton" style="--indent:{indent}rem">
	{#each { length: count } as _, i (i)}
		<div class="item">
			{#if kind === 'rows'}
				<i style="width:{WIDTHS[i % WIDTHS.length] / 2}%"></i><i class="end"></i>
			{:else if kind === 'tree'}
				<i class="square"></i><i style="width:{width(i)}"></i>
			{:else if kind === 'log'}
				<i class="square"></i>
				<div><i style="width:7rem"></i><i style="width:{width(i + 2)}"></i><i style="width:{width(i)}"></i></div>
			{:else}
				<i style="width:{width(i)};margin-left:{[0, 1, 2, 2, 1][i % 5] * 1.25}rem"></i>
			{/if}
		</div>
	{/each}
</div>

<style>
	/* Quick answers never show it; slow ones fade it in. */
	.skeleton {
		opacity: 0;
		animation: appear 160ms ease-out 150ms forwards;
	}
	.item {
		display: flex;
		align-items: center;
		gap: 0.625rem;
		animation: breathe 1.6s ease-in-out infinite alternate;
	}
	i {
		display: block;
		height: 0.625rem;
		max-width: 100%;
		border-radius: 0.25rem;
		background: #ececef1a;
	}
	.square {
		width: 0.625rem;
		flex: none;
	}
	.rows .item {
		height: 3rem;
		border-bottom: 1px solid #ececef12;
	}
	.rows .end {
		width: 4rem;
		margin-left: auto;
	}
	.tree .item {
		height: 1.75rem;
		padding-left: var(--indent);
	}
	.log {
		padding: 1.25rem 0.625rem;
	}
	.log .item {
		align-items: flex-start;
		margin-bottom: 1.75rem;
	}
	.log .item > div {
		flex: 1;
		display: grid;
		gap: 0.625rem;
	}
	.code {
		padding: 1rem;
	}
	.code .item {
		height: 1.375rem;
	}
	@keyframes appear {
		to {
			opacity: 1;
		}
	}
	@keyframes breathe {
		from {
			opacity: 1;
		}
		to {
			opacity: 0.55;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.item {
			animation: none;
		}
	}
</style>
