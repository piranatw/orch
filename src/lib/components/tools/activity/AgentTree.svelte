<script lang="ts">
	import type { Session } from '$shared/types';
	import { PROVIDER_LABEL } from '$shared/types';
	import { elapsed, label, tokens } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';
	import Status from '$lib/components/common/Status.svelte';

	let {
		sessions,
		usage = {},
		detailed = false
	}: { sessions: Session[]; usage?: Record<string, { node: { total: number | null; partial: boolean }; subtree: { total: number | null; partial: boolean } }>; detailed?: boolean } = $props();

	let now = $state(Date.now());
	$effect(() => {
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});

	const roots = $derived(sessions.filter((s) => !s.parentId || !sessions.some((p) => p.id === s.parentId)).sort((a, b) => a.createdAt - b.createdAt));
	const childrenOf = (id: string) => sessions.filter((s) => s.parentId === id).sort((a, b) => a.createdAt - b.createdAt);

	function open(session: Session) {
		ui.sessionId = session.id;
		if (session.runId) ui.runId = session.runId;
		if (session.mode === 'interactive') {
			ui.openTerminal(session.id);
		} else if (session.runId) {
			ui.openRun(session.runId, session.id);
		}
	}
	const live = (s: Session) => !['completed', 'failed', 'interrupted'].includes(s.status);
</script>

{#snippet node(session: Session, depth: number)}
	<div role="treeitem" aria-selected={ui.sessionId === session.id}>
		{const time = $derived(elapsed(session.startedAt, session.endedAt ?? (live(session) ? null : session.lastEventAt), now))}
		{const about = $derived(`${session.roleKind} · ${session.provider === 'shell' ? 'Shell' : PROVIDER_LABEL[session.provider]}${session.model ? ` · ${session.model}` : ''} · ${ui.machineName(session.machineId)}`)}
		<button class="row items-start" style="padding-left:{depth * 14 + 6}px" aria-current={ui.sessionId === session.id} onclick={() => open(session)} title={detailed ? undefined : `${about} · ${time}`}>
			<span class="mt-0.5"><ProviderIcon provider={session.provider} /></span>
			<span class="min-w-0 flex-1">
				<span class="flex items-center gap-1.5">
					<span class="truncate {detailed ? 'font-medium' : ''}">{session.name}</span>
					<!-- A finished agent needs no mark in the short list. -->
					{#if detailed || session.status !== 'completed'}<Status status={session.status} compact={!detailed} />{/if}
				</span>
				{#if detailed}<span class="hint block truncate text-xs">{about}</span>{/if}
				{#if session.status === 'disconnected' || (session.activity && (detailed || live(session)))}
					<span class="hint block truncate text-xs">
						{session.activity || label(session.status)}
						{#if session.status === 'disconnected' && session.lastEventAt}· last known {new Date(session.lastEventAt).toLocaleTimeString()}{/if}
					</span>
				{/if}
				{#if detailed}
					<span class="hint mono block truncate">{session.cwd}</span>
					<span class="hint mono block truncate">
						session {session.id}{session.nativeSessionId ? ` · provider ${session.nativeSessionId}` : ''}{session.parentId ? ` · parent ${session.parentId}` : ''}
					</span>
					{#if session.task}<span class="block truncate">{session.task}</span>{/if}
				{/if}
			</span>
			<span class="hint mono shrink-0 text-right">
				{#if detailed}<span class="block">{time}</span>{/if}
				{#if usage[session.id]}
					<span class="block" title="Tokens used by this agent">{tokens(usage[session.id].node.total)}{usage[session.id].node.partial ? '*' : ''}</span>
					{#if detailed && childrenOf(session.id).length}
						<span class="block" title="This agent and everything below it">Σ {tokens(usage[session.id].subtree.total)}{usage[session.id].subtree.partial ? '*' : ''}</span>
					{/if}
				{:else if !detailed}
					<span class="block">{time}</span>
				{/if}
			</span>
		</button>
		{#if childrenOf(session.id).length}
			<div role="group">
				{#each childrenOf(session.id) as child (child.id)}{@render node(child, depth + 1)}{/each}
			</div>
		{/if}
	</div>
{/snippet}

<div role="tree" aria-label="Agents">
	{#each roots as session (session.id)}
		{@render node(session, 0)}
	{:else}
		<p class="hint px-2 py-2">Nothing running yet.</p>
	{/each}
</div>
