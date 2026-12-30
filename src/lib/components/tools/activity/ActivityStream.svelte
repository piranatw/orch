<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import X from '@lucide/svelte/icons/x';
	import ListTodo from '@lucide/svelte/icons/list-todo';
	import type { Run } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { answerTitle, duration, plural, usageLabel } from '$lib/format';
	import { draft } from '$lib/stores/draft.svelte';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import Status from '$lib/components/common/Status.svelte';
	import Diff from '$lib/components/tools/git/Diff.svelte';
	import EventItem from './EventItem.svelte';
	import GetStarted from '$lib/components/common/GetStarted.svelte';
	import Relay from './Relay.svelte';
	import type { RunView } from './run.svelte';

	let { view, runs }: { view: RunView; runs: Run[] } = $props();
	let tab = $state<'summary' | 'timeline' | 'evidence'>(ui.activityTab);
	$effect(() => {
		tab = ui.activityTab;
	});
	let text = $state('');
	let target = $state('');
	let types = $state('all');

	const detail = $derived(view.detail);
	const run = $derived(detail?.run);
	const sessionOf = (id: string | null) => detail?.sessions.find((s) => s.id === id);
	const lead = $derived(detail?.sessions.find((s) => s.roleKind === 'orchestrator' && !detail.sessions.some((o) => o.roleKind === 'orchestrator' && o.createdAt > s.createdAt)));
	const recipient = $derived(sessionOf(target) ?? (ui.sessionId ? sessionOf(ui.sessionId) : undefined) ?? lead);
	// A reply that is only the machine-readable block is already shown as its parsed result.
	const onlyData = (text: unknown) => /^\s*(```(json)?\s*)?\{[\s\S]*\}\s*(```)?\s*$/.test(String(text));
	// The overview shows what the orchestrator and you said; all activity shows everything.
	const conversation = $derived(
		view.events.filter((e) => ['request', 'instruction', 'report', 'review', 'verify', 'error', 'handoff'].includes(e.type) || (e.type === 'message' && !onlyData(e.payload.text) && sessionOf(e.sessionId)?.roleKind === 'orchestrator'))
	);
	const timeline = $derived(view.events.filter((e) => (types === 'all' || e.type === types) && (!ui.sessionId || !sessionOf(ui.sessionId) || e.sessionId === ui.sessionId)));
	const finished = $derived(run && ['completed', 'failed', 'interrupted'].includes(run.status));
	const proof = $derived(detail?.evidence.at(-1));
	const tabs = [['summary', 'Overview'], ['timeline', 'All activity'], ['evidence', 'Changes and checks']] as const;
	const filters = { all: 'Everything', message: 'Messages', tool: 'Tool use', prompt: 'Prompts', error: 'Errors', handoff: 'Handoffs', instruction: 'Instructions' };

	async function send(event?: SubmitEvent) {
		event?.preventDefault();
		if (!text.trim() || !recipient) return;
		await attempt(async () => {
			const result = await api('POST', `/api/sessions/${recipient.id}/message`, { content: text });
			text = '';
			ui.notify(result?.queued ? `Queued: ${recipient.name} gets it when the current step ends` : `Sent to ${recipient.name}`);
		});
	}

	async function apply() {
		if (!(await ui.confirm('Apply the changes to your folder?', `The reviewed changes are copied into ${ui.projects.find((p) => p.id === run!.projectId)?.path}. Nothing is committed, merged or pushed.`, 'Apply'))) return;
		await attempt(async () => {
			await api('POST', `/api/runs/${run!.id}/apply`, { confirm: true });
			ui.notify('Changes applied to your folder');
		});
	}
	async function cleanup() {
		if (!(await ui.confirm('Delete the working copies?', 'Only the separate copies (worktrees and aw/ branches) made for this task are removed. Apply the changes first if you want to keep them.', 'Delete copies'))) return;
		await attempt(() => api('POST', `/api/runs/${run!.id}/cleanup`, { confirm: true }));
	}
</script>

{#if run && detail}
	<div class="flex h-full flex-col">
		<header class="mx-auto flex w-full max-w-5xl shrink-0 flex-wrap items-start gap-x-3 gap-y-2 px-6 pt-4 pb-3">
			<div class="min-w-0 flex-1 basis-64">
				<h1 class="line-clamp-2 text-xl leading-7 font-semibold" title={run.prompt}>{run.title}</h1>
				<p class="hint flex flex-wrap items-center gap-x-3">
					<Status status={run.status} />
					{#if !finished}<span data-testid="run-stage">{run.stage}{run.round ? ` · correction ${run.round}` : ''}</span>
					{:else}<span data-testid="run-stage">took {duration(run.updatedAt - run.createdAt)}</span>{/if}
					<span data-testid="run-usage">{usageLabel(detail.usage.total)} tokens</span>
				</p>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				{#if !finished}
					<Button variant="outline" onclick={() => attempt(() => api('POST', `/api/runs/${run.id}/cancel`))}>Stop task</Button>
				{:else if run.status !== 'completed'}
					<Button variant="outline" onclick={() => attempt(() => api('POST', `/api/runs/${run.id}/resume`))}>Try to continue</Button>
				{/if}
				{#if detail.workspace.mode === 'worktree' && finished}
					<Button variant="ghost" onclick={cleanup}>Delete copies</Button>
					{#if run.status === 'completed'}
						<Button variant="outline" onclick={() => (tab = 'evidence')}>Review changes</Button>
						<Button onclick={apply}>Apply changes</Button>
					{/if}
				{/if}
			</div>
		</header>

		<div class="border-border shrink-0 border-b">
			<div class="tabs mx-auto w-full max-w-5xl overflow-x-auto !border-b-0" role="tablist" aria-label="Task views">
				{#each tabs as [id, name] (id)}
					<button role="tab" class="whitespace-nowrap" aria-selected={tab === id} onclick={() => (tab = id)}>{name}</button>
				{/each}
			</div>
		</div>

		<div class="min-h-0 flex-1 overflow-auto py-4">
			<div class="mx-auto w-full max-w-5xl px-6">
			{#if tab === 'summary'}
				<div class="flex flex-col gap-4">
					<Relay {detail} />
					{#if run.blocker}
						<section class="border-destructive border-l-2 pl-4" role="alert">
							<h2 class="text-destructive font-semibold">This task could not finish</h2>
							<p class="break-words whitespace-pre-wrap">{run.blocker}</p>
						</section>
					{/if}
					{#if run.finalAnswer}
						<section class="border-foreground border-l-2 pl-4" data-testid="final-answer">
							<h2 class="font-semibold">{answerTitle(run, proof?.checks ?? [])}</h2>
							<p class="break-words whitespace-pre-wrap">{run.finalAnswer}</p>
							{#if proof}
								<div class="hint mono mt-2 flex flex-wrap gap-x-4 gap-y-1">
									{#each proof.checks as check (check.command)}
										<span class="flex items-center gap-1.5 {check.exitCode === 0 ? '' : 'text-destructive'}">
											{#if check.exitCode === 0}<Check class="size-3.5" />{:else}<X class="size-3.5" />{/if}{check.command}, exit {check.exitCode}
										</span>
									{/each}
									{#if proof.files.length}<button class="link" onclick={() => (tab = 'evidence')}>{plural(proof.files.length, 'file')} changed</button>{/if}
								</div>
							{/if}
						</section>
					{/if}
					<div>
						{#each conversation as event (event.id)}<EventItem {event} session={sessionOf(event.sessionId)} />{/each}
					</div>
				</div>
			{:else if tab === 'timeline'}
				<label class="hint mb-2 flex items-center gap-2">Show
					<select class="control" aria-label="Filter events" bind:value={types}>
						{#each Object.entries(filters) as [value, name] (value)}<option {value}>{name}</option>{/each}
					</select>
					{#if ui.sessionId && sessionOf(ui.sessionId)}
						<span>from {sessionOf(ui.sessionId)!.name} only</span>
						<button class="link" onclick={() => (ui.sessionId = null)}>Show all agents</button>
					{/if}
				</label>
				{#each timeline.slice(-800) as event (event.id)}<EventItem {event} session={sessionOf(event.sessionId)} />{:else}<p class="hint">Nothing here yet.</p>{/each}
			{:else}
				<div class="flex flex-col gap-4">
					{#each detail.evidence as item (item.round)}
						<section class="card flex flex-col gap-2">
							<h3 class="font-semibold">{item.round ? `After correction ${item.round}` : 'First result'} · {item.status === 'done' ? 'checked' : item.status}</h3>
							{#if item.checks.length}
								<ul>
									{#each item.checks as check (check.command)}
										<li>
											<span class={check.exitCode === 0 ? '' : 'text-destructive'}>{check.exitCode === 0 ? 'Passed' : `Failed (exit ${check.exitCode})`}</span> <code>{check.command}</code>
											{#if check.output}<details><summary class="hint">Show output</summary><pre class="max-h-60 overflow-auto whitespace-pre-wrap">{check.output}</pre></details>{/if}
										</li>
									{/each}
								</ul>
							{:else}
								<p class="hint">No verification command was set, so nothing was run automatically.</p>
							{/if}
							{#each item.problems as problem (problem)}<p class="text-destructive">{problem}</p>{/each}
							<p>Changed files: {item.files.join(', ') || 'none measured'}</p>
							{#if item.diff}<Diff diff={item.diff} />{/if}
						</section>
					{:else}
						<p class="hint">Changes and check results appear after the work is built.</p>
					{/each}
				</div>
			{/if}
			</div>
		</div>

		<form class="mx-auto w-full max-w-5xl shrink-0 px-6 pt-2 pb-4" onsubmit={send}>
			<div class="border-input rounded-xl border p-2">
				<textarea
					class="w-full resize-none bg-transparent px-1.5 py-1 outline-none"
					rows="2"
					placeholder={recipient ? `Ask ${recipient.name} something or add a detail` : 'Message an agent'}
					aria-label="Message"
					bind:value={text}
					onkeydown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && void send()}
				></textarea>
				{#if recipient}
					<div class="hint flex flex-wrap items-center gap-2">
						<span>To</span>
						<select class="control" aria-label="Message recipient" value={recipient.id} onchange={(e) => (target = e.currentTarget.value)}>
							{#each detail.sessions as session (session.id)}<option value={session.id}>{session.name} ({session.roleKind})</option>{/each}
						</select>
						<span class="mono min-w-0 flex-1 truncate max-sm:order-last max-sm:basis-full max-sm:break-all max-sm:whitespace-normal" title="Where this agent works">{ui.machineName(recipient.machineId)}:{recipient.cwd}</span>
						<Button type="submit" size="sm" disabled={!text.trim()} title="Send (⌘Enter)">Send</Button>
					</div>
				{/if}
			</div>
		</form>
	</div>
{:else if ui.runId}
	<p class="hint p-6">Loading the task…</p>
{:else if runs.length}
	<div class="p-6">
		<EmptyState icon={ListTodo} title="Choose a task or start a new one" text="Pick a task in the left panel to see what each agent did.">
			<Button onclick={() => draft.startDraft()}>New task</Button>
		</EmptyState>
	</div>
{:else}
	<GetStarted />
{/if}
