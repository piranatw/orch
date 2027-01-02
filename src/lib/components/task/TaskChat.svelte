<script lang="ts">
	import { tick, untrack } from 'svelte';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import Check from '@lucide/svelte/icons/check';
	import CircleAlert from '@lucide/svelte/icons/circle-alert';
	import CircleDot from '@lucide/svelte/icons/circle-dot';
	import ClipboardCheck from '@lucide/svelte/icons/clipboard-check';
	import FileText from '@lucide/svelte/icons/file-text';
	import FolderCheck from '@lucide/svelte/icons/folder-check';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Pencil from '@lucide/svelte/icons/pencil';
	import ShieldQuestionMark from '@lucide/svelte/icons/shield-question-mark';
	import Terminal from '@lucide/svelte/icons/terminal';
	import Wrench from '@lucide/svelte/icons/wrench';
	import type { Run } from '$shared/types';
	import type { Entry, ToolUse } from '$lib/domain/chat';
	import { answerTitle, clock, plural, PROVIDER_COLOR, PROVIDER_NAME } from '$lib/format';
	import { renderMarkdown } from '$lib/markdown';
	import type { ChatMode } from '$lib/stores/state.svelte';

	let {
		entries,
		run,
		checks,
		conversation,
		outgoing,
		working,
		chatMode = 'desktop'
	}: {
		entries: Entry[];
		run: Run;
		checks: { command: string; exitCode: number }[];
		/** Changes when another task or agent is shown. */
		conversation: string;
		/** Your messages the server has not answered yet. */
		outgoing: { id: number; text: string }[];
		/** What is going on right now, and since when. */
		working: { text: string; since: number | null } | null;
		chatMode?: ChatMode;
	} = $props();

	const TOOL_ICON = { command: Terminal, edit: Pencil, read: FileText, other: Wrench };
	const NOTE_ICON = { info: CircleDot, permission: ShieldQuestionMark, approved: Check, applied: FolderCheck, check: ClipboardCheck };
	/** What starts a step's line in the terminal look. */
	const TOOL_SIGN = { command: '$', edit: '±', read: '<', other: '*' };
	const NOTE_SIGN = { info: '·', permission: '?', approved: '✓', applied: '✓', check: '#' };
	const TOOL_NOUN = { command: 'command', edit: 'edit', read: 'read', other: 'other step' };

	/** "3 commands, 2 edits" */
	const tally = (tools: ToolUse[]) =>
		(['command', 'edit', 'read', 'other'] as const)
			.map((kind) => [tools.filter((t) => t.kind === kind).length, TOOL_NOUN[kind]] as const)
			.filter(([count]) => count)
			.map(([count, noun]) => plural(count, noun))
			.join(', ');

	let history = $state<HTMLElement | null>(null);
	/** Follow new messages only while you are already reading the latest. */
	let atEnd = true;

	$effect(() => {
		void conversation;
		atEnd = true;
	});
	$effect(() => {
		void entries.length;
		void outgoing.length;
		void working?.text;
		void chatMode;
		void conversation;
		untrack(() => {
			if (atEnd) void tick().then(() => history && (history.scrollTop = history.scrollHeight));
		});
	});

	let now = $state(Date.now());
	const timed = $derived(working?.since != null);
	$effect(() => {
		if (!timed) return;
		now = Date.now();
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});
	const elapsed = $derived.by(() => {
		if (working?.since == null) return '';
		const seconds = Math.max(0, Math.floor((now - working.since) / 1000));
		return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
	});

	const onScroll = () => {
		// The last scroll event can arrive after the conversation was closed.
		if (history) atEnd = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
	};
</script>

{#snippet terminal()}
	<div class="column term">
		{#each entries as entry (entry.id)}
			{#if entry.type === 'you'}
				<div class="ln user">
					<time>{clock(entry.ts)}</time>
					<span class="sign" aria-hidden="true">❯</span>
					<div class="out">
						<span class={{ who: true, 'sr-only': entry.from === 'You' }}>{entry.from}</span>{#if entry.queued}<small>queued</small>{/if}
						<div class="md">{@html renderMarkdown(entry.text)}</div>
					</div>
				</div>
			{:else if entry.type === 'agent'}
				<div class="ln" style="--c:{PROVIDER_COLOR[entry.provider] ?? 'var(--muted)'}">
					<time>{clock(entry.ts)}</time>
					<span class="sign" aria-hidden="true">●</span>
					<div class="out">
						<span class="who">{entry.name}</span>{#if PROVIDER_NAME[entry.provider]}<small>{PROVIDER_NAME[entry.provider]}</small>{/if}
						<div class="md">{@html renderMarkdown(entry.text)}</div>
					</div>
				</div>
			{:else if entry.type === 'report'}
				<div class="ln report" style="--c:{PROVIDER_COLOR[entry.provider] ?? 'var(--muted)'}" data-testid="final-answer">
					<time>{clock(entry.ts)}</time>
					<span class="sign" aria-hidden="true">■</span>
					<div class="out">
						<span class="who">{entry.status === 'completed' ? answerTitle({ ...run, status: 'completed' }, checks) : 'Partial results'}</span>
						<div class="md">{@html renderMarkdown(entry.text)}</div>
						{#if entry.status === 'completed' && checks.length}
							<ul class="checks" aria-label="Checks">
								{#each checks as check, i (i)}<li><span class="sign" aria-hidden="true">$</span> {check.command} <span class={{ exit: true, bad: check.exitCode !== 0 }}>(exit {check.exitCode})</span></li>{/each}
							</ul>
						{/if}
					</div>
				</div>
			{:else if entry.type === 'tools'}
				{const failures = $derived(entry.tools.filter((t) => t.failed).length)}
				<details class="tool">
					<summary class="ln dim">
						<time>{clock(entry.ts)}</time>
						<span class="sign" aria-hidden="true">{TOOL_SIGN[entry.tools[0].kind]}</span>
						<span class="out">
							<span class="what">{entry.tools.length === 1 ? entry.tools[0].label : tally(entry.tools)}</span>
							{#if failures}<span class="bad">{entry.tools.length === 1 ? 'Failed' : `${failures} failed`}</span>{/if}
							<span class="fold" aria-hidden="true"></span>
						</span>
					</summary>
					<ul>
						{#each entry.tools as tool, i (i)}<li class={{ bad: tool.failed }}><span class="sign" aria-hidden="true">{TOOL_SIGN[tool.kind]}</span> {tool.full}</li>{/each}
					</ul>
				</details>
			{:else}
				<p class={['ln', entry.error ? 'bad' : 'dim']}>
					<time>{clock(entry.ts)}</time>
					<span class="sign" aria-hidden="true">{entry.error ? '!' : NOTE_SIGN[entry.kind]}</span>
					<span class="out">{entry.text}</span>
				</p>
			{/if}
		{:else}
			{#if !working && !outgoing.length}<p class="muted">No messages in this conversation yet.</p>{/if}
		{/each}
		{#each outgoing as message (message.id)}
			<div class="ln user">
				<time class="blank" aria-hidden="true">{clock(now)}</time>
				<span class="sign" aria-hidden="true">❯</span>
				<div class="out">
					<span class="who sr-only">You</span><small>Sending…</small>
					<div class="md">{@html renderMarkdown(message.text)}</div>
				</div>
			</div>
		{/each}
		{#if working}
			<p class="ln dim" data-testid="working">
				<time class="blank" aria-hidden="true">{clock(now)}</time>
				<span class="sign" aria-hidden="true"><span class="cursor"></span></span>
				<span class="out">{working.text}{#if elapsed}<span class="elapsed" aria-hidden="true">{elapsed}</span>{/if}</span>
			</p>
		{/if}
	</div>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="history" bind:this={history} onscroll={onScroll} role="log" aria-label="Conversation" tabindex="0">
	{#if chatMode === 'terminal'}
		{@render terminal()}
	{:else}
	<div class="column transcript">
		{#each entries as entry (entry.id)}
			{#if entry.type === 'you'}
				<div class="entry user">
					<span class="mark"></span>
					<div class="says">
						<div class="byline">{entry.from}{#if entry.queued}<small>Queued</small>{/if}<time>{clock(entry.ts)}</time></div>
						<div class="md">{@html renderMarkdown(entry.text)}</div>
					</div>
				</div>
			{:else if entry.type === 'agent'}
				<div class="entry">
					<span class="mark" style="--c:{PROVIDER_COLOR[entry.provider] ?? 'var(--muted)'}"></span>
					<div class="says">
						<div class="byline">{entry.name}<small>{PROVIDER_NAME[entry.provider] ?? ''}</small><time>{clock(entry.ts)}</time></div>
						<div class="md">{@html renderMarkdown(entry.text)}</div>
					</div>
				</div>
			{:else if entry.type === 'report'}
				<div class="entry" data-testid="final-answer">
					<span class="mark" style="--c:{PROVIDER_COLOR[entry.provider] ?? 'var(--muted)'}"></span>
					<div class="says">
						<div class="byline">
							{entry.status === 'completed' ? answerTitle({ ...run, status: 'completed' }, checks) : 'Partial results'}<time>{clock(entry.ts)}</time>
						</div>
						<div class="md">{@html renderMarkdown(entry.text)}</div>
						{#if entry.status === 'completed' && checks.length}
							<small>{checks.map((c) => `${c.command} (exit ${c.exitCode})`).join(' · ')}</small>
						{/if}
					</div>
				</div>
			{:else if entry.type === 'tools'}
				{const failures = $derived(entry.tools.filter((t) => t.failed).length)}
				{const Icon = $derived(TOOL_ICON[entry.tools[0].kind])}
				<details class="entry step">
					<summary>
						<span class="mark"><Icon /></span>
						<span class={{ what: true, code: entry.tools.length === 1 }}>{entry.tools.length === 1 ? entry.tools[0].label : tally(entry.tools)}</span>
						{#if failures}<span class="warn">{entry.tools.length === 1 ? 'Failed' : `${failures} failed`}</span>{/if}
						<ChevronRight class="turn" />
					</summary>
					<ul>
						{#each entry.tools as tool, i (i)}<li class={{ warn: tool.failed }}>{tool.full}</li>{/each}
					</ul>
				</details>
			{:else}
				{const Icon = $derived(entry.error ? CircleAlert : NOTE_ICON[entry.kind])}
				<p class={['entry', 'step', entry.error && 'error']}><span class="mark"><Icon /></span><span>{entry.text}</span></p>
			{/if}
		{:else}
			{#if !working && !outgoing.length}<p class="muted">No messages in this conversation yet.</p>{/if}
		{/each}
		{#each outgoing as message (message.id)}
			<div class="entry user">
				<span class="mark"></span>
				<div class="says">
					<div class="byline">You<small class="sending"><LoaderCircle class="spin" />Sending…</small></div>
					<div class="md">{@html renderMarkdown(message.text)}</div>
				</div>
			</div>
		{/each}
		{#if working}
			<p class="entry step" data-testid="working"><span class="mark"><LoaderCircle class="spin" /></span><span>{working.text}{#if elapsed}<span class="elapsed" aria-hidden="true">{elapsed}</span>{/if}</span></p>
		{/if}
	</div>
	{/if}
</div>
