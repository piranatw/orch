<script lang="ts">
	let { diff }: { diff: string } = $props();
	const tone = (line: string) =>
		line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')
			? 'text-attention font-semibold'
			: line.startsWith('+')
				? 'bg-added/15 text-added'
				: line.startsWith('-')
					? 'bg-destructive/15 text-destructive'
					: line.startsWith('@@')
						? 'bg-action/10 text-action'
						: '';
</script>

<pre class="border-border bg-background overflow-auto rounded-md border p-2">{#each diff.split('\n').slice(0, 4000) as line, i (i)}<div class={tone(line)}>{line || ' '}</div>{/each}</pre>
