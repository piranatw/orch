<script lang="ts">
	import { duration, tick, tokens } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';
	import type { RunDetail } from './run.svelte';

	// Who had the task, and when. Built only from recorded turns.
	let { detail }: { detail: RunDetail } = $props();

	const finished = $derived(['completed', 'failed', 'interrupted'].includes(detail.run.status));
	let now = $state(Date.now());
	$effect(() => {
		if (finished) return;
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});

	const turns = $derived(detail.turns.filter((t) => t.startedAt !== null));
	const start = $derived(Math.min(...turns.map((t) => t.startedAt!)));
	const end = $derived(Math.max(start + 1000, ...turns.map((t) => t.endedAt ?? (finished ? t.startedAt! : now))));
	const lanes = $derived(detail.sessions.filter((s) => turns.some((t) => t.sessionId === s.id)));

	const names: Record<string, string> = { intake: 'Read request', plan: 'Plan', implement: 'Build', spawned: 'Build', correct: 'Fix', review: 'Review', verify: 'Check answer', solo: 'Work', message: 'Reply' };
	const fills: Record<string, string> = { codex: '#2b6cb8', antigravity: '#147a57', claude: '#96630a' };
	const share = (time: number) => ((time - start) / (end - start)) * 100;
	const ticks = $derived([0, 0.25, 0.5, 0.75, 1].map((f) => ({ at: f * 100, text: tick(f * (end - start), end - start) })));
</script>

{#if lanes.length}
	<section class="border-border bg-surface rounded-xl border px-2 pt-3 pb-2" data-testid="relay">
		<div class="flex flex-wrap items-baseline gap-x-2 px-2 pb-2">
			<h2 class="font-semibold">Timeline</h2>
			<span class="hint">who had the task, and when</span>
			<span class="hint ml-auto">
				{detail.run.round ? `${detail.run.round} correction ${detail.run.round === 1 ? 'round' : 'rounds'}` : finished ? 'No corrections needed' : ''}
			</span>
		</div>
		{#each lanes as session (session.id)}
			<button class="grid h-8 w-full grid-cols-[7.5rem_1fr_3.25rem] items-center rounded-md text-left sm:grid-cols-[11.5rem_1fr_3.25rem] {ui.sessionId === session.id ? 'bg-muted' : 'hover:bg-muted'}" aria-pressed={ui.sessionId === session.id} onclick={() => (ui.sessionId = session.id)}>
				<span class="flex min-w-0 items-center gap-2 pl-2"><ProviderIcon provider={session.provider} /><span class="truncate">{session.name}</span></span>
				<span class="relative block h-8 overflow-hidden">
					{#each turns.filter((t) => t.sessionId === session.id) as turn, i (i)}
						{const left = $derived(share(turn.startedAt!))}
						{const width = $derived(share(turn.endedAt ?? (finished ? turn.startedAt! : now)) - left)}
						<span
							class="absolute top-1 block h-6 overflow-hidden rounded pr-1 pl-1.5 text-ellipsis text-xs leading-6 whitespace-nowrap text-white max-sm:text-transparent {turn.endedAt === null && !finished ? 'animate-pulse motion-reduce:animate-none' : ''} {turn.status === 'failed' ? 'outline-destructive outline-2 -outline-offset-2' : ''}"
							style="left:min({left}%, calc(100% - 0.5rem));width:max({width}%, 0.5rem);background:{fills[session.provider] ?? '#55555c'}"
							title="{session.name}: {names[turn.kind] ?? turn.kind}{turn.endedAt ? `, ${duration(turn.endedAt - turn.startedAt!)}` : ', working'}"
							>{width > 9 ? (names[turn.kind] ?? turn.kind) : ''}</span
						>
					{/each}
				</span>
				<span class="mono hint pr-2 text-right" title="Tokens used by this agent">{tokens(detail.usage.sessions[session.id]?.node.total)}</span>
			</button>
		{/each}
		<div class="grid grid-cols-[7.5rem_1fr_3.25rem] sm:grid-cols-[11.5rem_1fr_3.25rem]">
			<span></span>
			<span class="hint mono relative block h-5">
				{#each ticks as mark, i (i)}
					<span class="absolute top-0 {i % 2 ? 'max-sm:hidden' : ''} {i === 4 ? '-translate-x-full' : i ? '-translate-x-1/2' : ''}" style="left:{mark.at}%">{mark.text}</span>
				{/each}
			</span>
		</div>
	</section>
{/if}
