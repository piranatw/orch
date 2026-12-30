<script lang="ts">
	import type { EventRecord, Session } from '$shared/types';
	import { clock, label } from '$lib/format';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';

	let { event, session }: { event: EventRecord; session?: Session } = $props();
	const p = $derived(event.payload as Record<string, any>);

	const view = $derived.by((): { title: string; body: string; tone?: string } => {
		switch (event.type) {
			case 'request':
				return { title: 'Your task', body: p.text };
			case 'prompt':
				return { title: 'Prompt sent', body: p.text ?? p.prompt ?? '' };
			case 'message':
				return { title: 'said', body: p.text };
			case 'instruction':
				return { title: `Instruction from ${p.sender}`, body: p.text };
			case 'tool':
				return { title: `used ${p.name ?? 'a tool'} · ${p.status ?? ''}${p.exitCode != null ? ` · exit ${p.exitCode}` : ''}`, body: p.command ?? p.path ?? p.summary ?? '' };
			case 'error':
				return { title: 'Error', body: p.message, tone: 'text-destructive' };
			case 'permission':
				return { title: `asked to use ${p.tool}`, body: JSON.stringify(p.input) };
			case 'handoff':
				return { title: `handed off · ${label(p.status)}`, body: [p.summary, p.files_changed?.length ? `Files: ${p.files_changed.join(', ')}` : ''].filter(Boolean).join('\n') };
			case 'report':
				return { title: `Task ${label(p.status).toLowerCase()}`, body: p.answer ?? p.blocker ?? '', tone: p.status === 'completed' ? '' : 'text-destructive' };
			case 'review':
			case 'verify':
				return { title: `${event.type === 'review' ? 'Review' : 'Final check'}: ${String(p.verdict ?? '').replace(/_/g, ' ')}`, body: p.answer ?? p.summary ?? JSON.stringify(p) };
			default:
				return { title: event.type, body: p.message ?? (p.summary as string) ?? JSON.stringify(p) };
		}
	});
	const long = $derived(event.type === 'prompt' || (view.body?.length ?? 0) > 600);
</script>

<article class="border-border border-t py-2">
	<header class="flex items-center gap-2">
		{#if session}<ProviderIcon provider={session.provider} /><span class="font-medium">{session.name}</span>{/if}
		<span class={view.tone || 'text-muted-foreground'}>{view.title}</span>
		<span class="hint mono ml-auto">{clock(event.ts)}</span>
	</header>
	{#if view.body}
		{#if long}
			<details>
				<summary class="hint truncate">{view.body.slice(0, 160)}</summary>
				<div class="break-words whitespace-pre-wrap">{view.body}</div>
			</details>
		{:else}
			<div class="break-words whitespace-pre-wrap {event.type === 'tool' ? 'mono' : ''}">{view.body}</div>
		{/if}
	{/if}
</article>
