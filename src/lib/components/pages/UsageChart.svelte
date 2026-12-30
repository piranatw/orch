<script lang="ts">
	// Stacked columns of total tokens over time, one segment per provider.
	import { PROVIDERS, PROVIDER_LABEL } from '$shared/types';
	import { PROVIDER_COLOR, tokens } from '$lib/format';
	import { scale } from '$lib/stores/scale.svelte';

	let { series, bucket }: { series: { start: number; providers: Record<string, number> }[]; bucket: 'hour' | 'day' } = $props();

	let width = $state(600);
	let hover = $state<number | null>(null);
	const height = $derived(14 * scale.rem);
	const left = $derived(3.25 * scale.rem);
	const bottom = $derived(1.5 * scale.rem);
	const top = $derived(0.75 * scale.rem);

	const max = $derived(Math.max(1, ...series.map((b) => Object.values(b.providers).reduce((n, v) => n + v, 0))));
	// Round the axis up to 1, 2 or 5 times a power of ten.
	const nice = $derived.by(() => {
		const power = 10 ** Math.floor(Math.log10(max));
		return [1, 2, 5, 10].map((m) => m * power).find((v) => v >= max)!;
	});
	const slot = $derived((width - left) / Math.max(series.length, 1));
	const bar = $derived(Math.min(2 * scale.rem, Math.max(2, slot - 4)));
	const y = (value: number) => top + (height - top - bottom) * (1 - value / nice);
	const name = (time: number) =>
		new Date(time).toLocaleString(undefined, bucket === 'hour' ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' });

	const columns = $derived(
		series.map((point, i) => {
			let below = 0;
			const present = PROVIDERS.filter((p) => point.providers[p]);
			return {
				point,
				x: left + slot * i + (slot - bar) / 2,
				segments: present.map((provider, index) => {
					const value = point.providers[provider];
					const y1 = y(below + value);
					const y0 = y(below) - (index ? 2 : 0);
					below += value;
					return { provider, y: y1, h: Math.max(1, y0 - y1), last: index === present.length - 1 };
				}),
				total: below
			};
		})
	);
	// Rounded top corners only on the data end.
	const shape = (x: number, top: number, w: number, h: number, round: boolean) => {
		const r = round ? Math.min(4, w / 2, h) : 0;
		return `M${x},${top + h}V${top + r}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}V${top + h}Z`;
	};
</script>

<div class="flex flex-wrap gap-3 pb-1">
	{#each PROVIDERS as provider (provider)}
		<span class="flex items-center gap-1"><span class="size-2.5 rounded-sm" style="background:{PROVIDER_COLOR[provider]}"></span>{PROVIDER_LABEL[provider]}</span>
	{/each}
</div>
<div class="relative" bind:clientWidth={width}>
	<svg {width} {height} role="img" aria-label="Tokens over time by provider; the same figures are in the table below">
		{#each [0, 0.5, 1] as fraction (fraction)}
			<line x1={left} x2={width} y1={y(nice * fraction)} y2={y(nice * fraction)} stroke="var(--border)" />
			<text x={left - 6} y={y(nice * fraction) + 4} text-anchor="end" font-size="0.75rem" fill="var(--muted-foreground)">{tokens(nice * fraction)}</text>
		{/each}
		{#each columns as column, i (column.point.start)}
			{#each column.segments as segment (segment.provider)}
				<path d={shape(column.x, segment.y, bar, segment.h, segment.last)} fill={PROVIDER_COLOR[segment.provider]} opacity={hover === null || hover === i ? 1 : 0.5} />
			{/each}
			{#if i % Math.ceil(series.length / Math.max(1, Math.floor((width - left) / (4.5 * scale.rem)))) === 0}
				<text x={column.x + bar / 2} y={height - 6} text-anchor="middle" font-size="0.75rem" fill="var(--muted-foreground)">{name(column.point.start)}</text>
			{/if}
			<!-- The hit area is the whole slot, larger than the bar. -->
			<rect
				x={left + slot * i}
				y={top}
				width={slot}
				height={height - top - bottom}
				fill="transparent"
				tabindex="0"
				role="button"
				aria-label="{name(column.point.start)}: {tokens(column.total)} tokens"
				onpointerenter={() => (hover = i)}
				onpointerleave={() => (hover = null)}
				onfocus={() => (hover = i)}
				onblur={() => (hover = null)}
			/>
		{/each}
	</svg>
	{#if hover !== null && columns[hover]}
		<div class="bg-popover border-border pointer-events-none absolute top-0 z-10 rounded-md border p-2 whitespace-nowrap shadow-lg" style="left:{Math.min(columns[hover].x + bar + 8, width - 12 * scale.rem)}px">
			<p class="font-medium">{name(columns[hover].point.start)} · {tokens(columns[hover].total)}</p>
			{#each columns[hover].segments as segment (segment.provider)}
				<p class="flex items-center gap-1"><span class="h-0.5 w-3" style="background:{PROVIDER_COLOR[segment.provider]}"></span>{PROVIDER_LABEL[segment.provider]} <span class="ml-auto pl-3 tabular-nums">{tokens(columns[hover].point.providers[segment.provider])}</span></p>
			{/each}
		</div>
	{/if}
</div>
