<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import type { Session } from '$shared/types';
	import { label as statusLabel } from '$lib/format';
	import { view } from '$lib/stores/view.svelte';

	let {
		sessions,
		selected,
		name,
		asking,
		choose,
		close
	}: {
		sessions: Session[];
		selected: string;
		name: (session: Session) => string;
		asking: Set<string>;
		choose: (session: Session) => void;
		close: () => void;
	} = $props();

	/** The sessions as they actually started one another. */
	const children = $derived.by(() => {
		const known = new Set(sessions.map((s) => s.id));
		const map = new Map<string | null, Session[]>();
		for (const session of sessions) {
			const parent = session.parentId && known.has(session.parentId) ? session.parentId : null;
			map.set(parent, [...(map.get(parent) ?? []), session]);
		}
		return map;
	});
</script>

{#snippet node(session: Session)}
	<li>
		<button class={['agent', selected === session.id && 'active']} aria-pressed={selected === session.id} onclick={() => choose(session)}>
			{name(session)}
			<small>{asking.has(session.id) ? 'Permission needed' : session.activity || statusLabel(session.status)}</small>
		</button>
		{#if children.get(session.id)?.length}
			<ul style={view.prefs.execution === 'tree' ? 'padding-left:1.25rem' : undefined}>
				{#each children.get(session.id)! as child (child.id)}{@render node(child)}{/each}
			</ul>
		{/if}
	</li>
{/snippet}

<div class="monitor" data-testid="execution">
	<div class="line">
		<b>Execution</b>
		<span class="push"></span>
		<div class="switch" role="group" aria-label="Execution view">
			<button class={{ active: view.prefs.execution === 'tree' }} aria-pressed={view.prefs.execution === 'tree'} onclick={() => view.set({ execution: 'tree' })}>Tree</button>
			<button class={{ active: view.prefs.execution === 'graph' }} aria-pressed={view.prefs.execution === 'graph'} onclick={() => view.set({ execution: 'graph' })}>Graph</button>
		</div>
		<button aria-label="Close execution" onclick={close}><X /></button>
	</div>
	<ul class={view.prefs.execution}>
		{#each children.get(null) ?? [] as root (root.id)}{@render node(root)}{/each}
	</ul>
</div>
