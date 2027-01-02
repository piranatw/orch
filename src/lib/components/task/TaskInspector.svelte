<script lang="ts">
	import ProviderLogin from '$lib/components/shell/ProviderLogin.svelte';
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import { untrack } from 'svelte';
	import Activity from '@lucide/svelte/icons/activity';
	import Braces from '@lucide/svelte/icons/braces';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import FileDiff from '@lucide/svelte/icons/file-diff';
	import Gauge from '@lucide/svelte/icons/gauge';
	import ListTree from '@lucide/svelte/icons/list-tree';
	import Maximize2 from '@lucide/svelte/icons/maximize-2';
	import MessageSquare from '@lucide/svelte/icons/message-square';
	import Minimize2 from '@lucide/svelte/icons/minimize-2';
	import ShieldQuestionMark from '@lucide/svelte/icons/shield-question-mark';
	import Square from '@lucide/svelte/icons/square';
	import X from '@lucide/svelte/icons/x';
	import { PERMISSION_LABEL, type PermissionMode, type PermissionRequest, type Session } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { queuedMessages, threadOf } from '$lib/domain/chat';
	import { draft } from '$lib/stores/draft.svelte';
	import { label as statusLabel, plural, PROVIDER_COLOR, PROVIDER_NAME, ROLE_NAME, usageLabel } from '$lib/format';
	import { renderMarkdown } from '$lib/markdown';
	import { ui } from '$lib/stores/state.svelte';
	import { locationOf, projectTone, stateLabel, toneOf, bucketOf } from '$lib/domain/tasks';
	import { RunView } from '$lib/components/tools/activity/run.svelte';
	import Changes from './ChangesPanel.svelte';
	import Chat from './TaskChat.svelte';
	import ChatComposer from './ChatComposer.svelte';
	import Execution from './ExecutionGraph.svelte';
	import Location from './WorktreePicker.svelte';

	const loaded = new RunView();
	let changesOpen = $state(false);
	/** Queued messages changed or cancelled here, which stored events may not reflect. */
	let revised = $state<Record<string, string | null>>({});
	/** The answer being sent, as "request:allow". */
	let deciding = $state('');
	/** The button whose request is under way. */
	let acting = $state('');
	let outgoing = $state<{ id: number; conversation: string; text: string }[]>([]);
	let expandedPlan = $state('');
	let inspected = $state<string | null>(null);
	let afterChoice = $state<'edit' | 'auto' | null>(null);

	$effect(() => {
		void ui.version.run;
		void ui.version.event;
		void ui.version.usage;
		void ui.version.session;
		void ui.version.permission;
		const id = ui.runId;
		untrack(() => void loaded.load(id));
	});
	$effect(() => {
		void ui.runId;
		changesOpen = false;
		inspected = null;
		afterChoice = null;
	});

	const detail = $derived(loaded.detail?.run.id === ui.runId ? loaded.detail : null);
	const summary = $derived(detail?.summary ?? ui.runs.find((r) => r.id === ui.runId) ?? null);
	const run = $derived(detail?.run ?? summary);
	const project = $derived(ui.projects.find((p) => p.id === run?.projectId) ?? null);
	const over = $derived(run ? ['completed', 'failed', 'interrupted'].includes(run.status) : false);
	const manual = $derived(run?.definition.team.mode === 'manual');
	const activity = $derived(ui.activity(ui.runId ?? ''));

	/** One entry per role: a replaced session hands its place to the new one. */
	const sessions = $derived.by(() => {
		const byRole = new Map<string, Session>();
		for (const session of detail?.sessions ?? []) byRole.set(session.roleId, session);
		return [...byRole.values()];
	});
	const lead = $derived(sessions.find((s) => s.roleId === run?.definition.team.orchestrator.id) ?? sessions[0] ?? null);
	// The lead unless you chose somebody else.
	const recipient = $derived(sessions.find((s) => s.id === ui.sessionId) ?? lead);

	let signingIn = $state(false);
	const loginTarget = $derived.by(() => {
		if (!over || !run?.blocker || run.status === 'completed') return;
		const failed = detail?.tasks.findLast((task) => task.status === 'failed');
		const auth = /failed to authenticate|oauth session expired|not (?:logged|signed) in|authentication (?:failed|required)|please (?:log|sign) in/i;
		if (!auth.test(run.blocker) && !auth.test(failed?.error ?? '')) return;
		return failed ? sessions.find((s) => s.id === failed.sessionId) : sessions.length === 1 ? lead : undefined;
	});

	function agentName(session: Session): string {
		const role = ROLE_NAME[session.roleKind] ?? session.name;
		const peers = sessions.filter((s) => s.roleKind === session.roleKind);
		const number = peers.length > 1 ? ` ${peers.findIndex((s) => s.id === session.id) + 1}` : '';
		return `${PROVIDER_NAME[session.provider] ?? session.provider} · ${role}${number}`;
	}

	const permissions = $derived(ui.pendingPermissions.filter((p) => p.runId === ui.runId));
	const asking = $derived(new Set(permissions.map((p) => p.sessionId)));
	const queued = $derived(new Set((detail?.messages ?? []).filter((m) => m.status === 'queued').map((m) => m.id)));
	const revisions = $derived(
		new Map<string, string | null>([
			...Object.entries(revised),
			...loaded.events.filter(e => e.type === 'instruction-update').map(e => [String(e.payload.messageId), e.payload.cancelled ? null : String(e.payload.text)] as const),
			...(detail?.messages ?? []).filter((m) => m.status === 'cancelled').map((m) => [m.id, null] as const)
		])
	);
	const waiting = $derived(
		detail && recipient
			? queuedMessages(
					loaded.events,
					detail.messages,
					new Set(detail.sessions.filter((s) => s.roleId === recipient.roleId).map((s) => s.id)),
					revisions
				)
			: []
	);
	const entries = $derived(
		detail && recipient
			? threadOf({
					events: loaded.events,
					sessions: detail.sessions,
					roleId: recipient.roleId,
					lead: recipient.roleId === lead?.roleId,
					queued,
					revised: revisions
					// Your waiting messages are listed above the composer, not twice.
				}).filter((e) => !(e.type === 'you' && e.queued && e.from === 'You'))
			: []
	);
	const evidence = $derived(detail?.evidence.findLast((e) => e.status === 'done') ?? null);

	const conversation = $derived(`${run?.id}:${recipient?.roleId}`);
	// What you were typing is kept for each task and agent separately.
	const draftKey = $derived(ui.runId && recipient ? `aw.chat.${ui.runId}.${recipient.roleId}` : null);

	// Permissions ------------------------------------------------------------
	const isLead = $derived(recipient?.roleId === lead?.roleId);
	const editable = $derived(
		Boolean(recipient && recipient.mode === 'managed' && run && isLead)
	);
	const lockedByPlan = $derived(Boolean(run?.gate && !over && !isLead));
	const mode = $derived<PermissionMode>(run?.gate && !over ? 'plan' : isLead ? (recipient?.permission ?? 'edit') : 'auto');
	function supports(session: Session, wanted: PermissionMode): boolean {
		const cli = ui.machines.find((m) => m.id === session.machineId)?.clis?.find((c) => c.provider === session.provider);
		return wanted !== 'auto' || Boolean(cli?.capabilities.permissionModes?.includes('auto'));
	}

	const held = (session: Session | undefined) => Boolean(run?.gate && !over) || (session?.roleId === lead?.roleId && session?.permission === 'plan') || run?.definition.team.orchestrator.permission === 'plan';
	const commandOf = (request: PermissionRequest) => {
		const input = request.input as Record<string, unknown> | null;
		return String(input?.command ?? input?.cmd ?? input?.file_path ?? input?.path ?? JSON.stringify(input, null, 2) ?? request.tool);
	};
	async function decide(request: PermissionRequest, allow: boolean) {
		deciding = `${request.id}:${allow}`;
		await attempt(async () => {
			await api('POST', `/api/permissions/${request.id}`, { allow });
			// Answered: the card goes now, not when the next update arrives.
			ui.permissions = ui.permissions.filter((p) => p.id !== request.id);
		});
		deciding = '';
	}

	// Actions ----------------------------------------------------------------
	const after = $derived(afterChoice ?? run?.afterPlan ?? 'edit');
	async function approve() {
		if (!run) return;
		await act('approve', { version: run.planVersion, permission: after });
	}
	async function returnToDraft() {
		if (!run) return;
		const { id, prompt, projectId } = run;
		if (!(await ui.confirm('Return to draft?', 'This task is stopped and its request is opened as a new draft.', 'Return to draft'))) return;
		await attempt(() => api('POST', `/api/runs/${id}/cancel`));
		ui.home();
		ui.selectProject(projectId);
		draft.startDraft(prompt);
	}
	/** Stays under way until its result is on screen. */
	async function act(path: string, body?: unknown) {
		const id = ui.runId;
		acting = path;
		await attempt(() => api('POST', `/api/runs/${id}/${path}`, body));
		if (id === ui.runId) await loaded.refresh();
		acting = '';
	}
	function send(text: string): () => void {
		const id = Date.now() + Math.random();
		outgoing.push({ id, conversation, text });
		const runId = ui.runId;
		return async () => {
			// Kept until the stored message replaces it, so it never blinks away.
			if (runId === ui.runId) await loaded.refresh();
			outgoing = outgoing.filter((m) => m.id !== id);
		};
	}

	const BUSY = ['starting', 'running', 'reviewing'];
	/** What the task is doing, so waiting never looks like nothing. */
	const working = $derived.by(() => {
		if (!run || !recipient || !detail || manual) return null;
		const since = (session: Session) => detail.turns.findLast((t) => t.sessionId === session.id && t.startedAt && !t.endedAt)?.startedAt ?? null;
		if (BUSY.includes(recipient.status)) {
			const doing = recipient.activity && !/^working$/i.test(recipient.activity) ? ` · ${recipient.activity}` : '';
			return { text: `${agentName(recipient)} is working${doing}`, since: since(recipient) };
		}
		if (over || recipient.status === 'waiting_permission' || run.gate === 'approval') return null;
		if (permissions.length) return { text: 'Waiting for your answer to the permission request', since: null };
		const other = sessions.find((s) => BUSY.includes(s.status));
		if (other) return { text: `Waiting for ${agentName(other)}`, since: since(other) };
		return { text: 'Preparing the workspace and starting the agents', since: null };
	});

	function collapseOrClose() {
		ui.inspectorFull = false;
		ui.home();
	}

	$effect(() => {
		if (!run) return;
		const id = run.id;
		const commands = [
			{ id: 'task-activity', label: 'Open full task activity', hint: 'Full width', run: () => ui.openActivity('summary') },
			{ id: 'task-changes', label: 'View changes and checks', hint: 'Diffs', run: () => (changesOpen = true) },
			{ id: 'task-usage', label: 'Token usage breakdown', hint: usageLabel(detail?.usage.total), run: () => ui.openUsage(id) },
			{ id: 'task-expand', label: ui.inspectorFull ? 'Collapse inspector' : 'Expand inspector', run: () => (ui.inspectorFull = !ui.inspectorFull) },
			{ id: 'task-close', label: 'Close task', hint: 'Esc', run: collapseOrClose }
		];
		if (!over) commands.push({ id: 'task-stop', label: 'Stop task', hint: 'Cancel', run: () => void act('cancel') });
		else if (run.status !== 'completed') commands.push({ id: 'task-resume', label: 'Try to continue', hint: 'Resume', run: () => void act('resume') });
		ui.screenCommands = commands;
		return () => (ui.screenCommands = []);
	});
</script>

{#snippet links()}
	<div class="links">
		{#if !over}<button disabled={Boolean(acting)} onclick={() => act('cancel')}>{acting === 'cancel' ? 'Stopping…' : 'Stop task'}</button>{/if}
		<button class="icon" aria-label="Activity" title="Activity" onclick={() => ui.openActivity('timeline', recipient?.id)}><Activity /></button>
		<button class={['icon', { count: detail?.usage.total.total != null }]} data-testid="run-usage" aria-label="Token usage" title="Token usage" onclick={() => ui.openUsage(run!.id)}>
			<Gauge />{detail?.usage.total.total != null ? usageLabel(detail.usage.total) : ''}
		</button>
	</div>
{/snippet}

<article class={['inspector', ui.inspectorFull && 'full', ui.chatMode === 'terminal' && 'chat-terminal']} data-chat-mode={ui.chatMode} aria-label="Task details">
	<div class="line">
		{#if project}
			<span class="dot" style="--c:{projectTone(ui.projects, project.id)}"></span>
			<span>{project.name}</span>
		{/if}
		<span class="push"></span>
		<button class="icon" aria-label={ui.inspectorFull ? 'Collapse' : 'Expand'} title={ui.inspectorFull ? 'Collapse' : 'Expand'} onclick={() => (ui.inspectorFull = !ui.inspectorFull)}>
			{#if ui.inspectorFull}<Minimize2 />{:else}<Maximize2 />{/if}
		</button>
		<button class="icon" aria-label="Close" title="Close (Esc)" onclick={collapseOrClose}><X /></button>
	</div>

	{#if !run}
		<Skeleton kind="log" label="Loading the task" count={3} />
	{:else}
		<div class="subject">
			<h2 title={run.title}>{run.title}</h2>
			{#if summary}
				<details class="where">
					<summary aria-label="Working location"><Location location={locationOf(summary)} /></summary>
					<div>
						{#if project}
							<p><b>Project</b><br />{ui.machineName(project.machineId)} · {project.path}</p>
						{/if}
						{#each summary.workspace.trees as tree (tree.path + tree.machineId)}
							<p><b>{tree.name}</b><br />{tree.branch}<br />{ui.machineName(tree.machineId)} · {tree.path}</p>
						{:else}
							<p>
								{summary.workspace.mode === 'none'
									? 'A folder without Git: agents work in it directly.'
									: summary.workspace.mode === 'shared'
										? `Shared checkout${summary.workspace.branch ? ` on ${summary.workspace.branch}` : ''}: edits go straight into the project folder.`
										: summary.workspace.removed
											? 'The worktrees were deleted.'
											: 'No worktree exists yet.'}
							</p>
						{/each}
					</div>
				</details>
				<span class="status" style="--c:{toneOf(bucketOf(summary, activity))}">{stateLabel(summary, activity)}</span>
			{/if}
		</div>

		<div class="chatbar">
			{#if sessions.length}
				<span class="mark" style="--c:{PROVIDER_COLOR[recipient?.provider ?? ''] ?? 'var(--muted)'}"></span>
				<select aria-label="Message recipient" value={recipient?.id} onchange={(e) => (ui.sessionId = e.currentTarget.value)}>
					{#each sessions as session (session.id)}<option value={session.id}>{agentName(session)}</option>{/each}
				</select>
				<small>{recipient ? recipient.activity || statusLabel(recipient.status) : ''}</small>
			{/if}
			<span class="push"></span>
			<button
				class={['icon', { active: changesOpen, count: evidence?.files.length }]}
				aria-label={evidence?.files.length ? `Changes (${evidence.files.length})` : 'Changes'}
				title="Changes"
				aria-pressed={changesOpen}
				onclick={() => (changesOpen = !changesOpen)}
			>
				<FileDiff />{evidence?.files.length || ''}
			</button>
			<button class={['icon', { active: ui.executionOpen }]} aria-label="Execution" title="Execution" aria-pressed={ui.executionOpen} onclick={() => (ui.executionOpen = !ui.executionOpen)}>
				<ListTree />
			</button>
		</div>

		<div class="stage">
			{#if changesOpen && detail}
				<Changes {detail} />
			{:else}
				{#if !detail}<div class="history"><div class="column"><Skeleton kind="log" label="Loading the conversation" count={3} /></div></div>{:else}<Chat {entries} {run} checks={evidence?.checks ?? []} {conversation} outgoing={outgoing.filter((m) => m.conversation === conversation)} {working} chatMode={ui.chatMode} />{/if}
			{/if}
			{#if ui.executionOpen && detail}
				<Execution
					sessions={detail.sessions}
					selected={recipient?.id ?? ''}
					name={agentName}
					{asking}
					choose={(session) => (ui.sessionId = sessions.find((s) => s.roleId === session.roleId)?.id ?? session.id)}
					close={() => (ui.executionOpen = false)}
				/>
			{/if}
		</div>

		<div class="dock">
			<div class="column">
				{#each permissions as request (request.id)}
					{const who = $derived(detail?.sessions.find((s) => s.id === request.sessionId))}
					<div class="box attention" role="alert" data-testid="permission-card">
						<h3><ShieldQuestionMark />Allow {who ? agentName(who) : 'an agent'} to use {request.tool}?</h3>
						<p class="muted">{who ? `${ui.machineName(who.machineId)} · ${who.cwd}` : ''}</p>
						<pre>{commandOf(request)}</pre>
						{#if inspected === request.id}
							<pre>{JSON.stringify({ tool: request.tool, input: request.input }, null, 2)}</pre>
						{/if}
						{#if held(who)}
							<p class="note">This agent is in Plan mode. The request stays pending; you can still deny it.</p>
						{/if}
						<div class="actions">
							<button class="icon" aria-label="View agent" title="View agent" onclick={() => ui.sessionId = request.sessionId}><MessageSquare /></button>
							<button class="icon" aria-label="Interrupt agent" title="Interrupt agent" disabled={Boolean(deciding)} onclick={() => attempt(() => api('POST', `/api/sessions/${request.sessionId}/stop`, { how: 'interrupt' }))}><Square /></button>
							<button class={['icon', { active: inspected === request.id }]} aria-label={inspected === request.id ? 'Hide details' : 'Show details'} title={inspected === request.id ? 'Hide details' : 'Show details'} onclick={() => (inspected = inspected === request.id ? null : request.id)}><Braces /></button>
							<span class="push"></span>
							<button class="outlined" disabled={Boolean(deciding)} onclick={() => decide(request, false)}>{deciding === `${request.id}:false` ? 'Denying…' : 'Deny'}</button>
							<button class="outlined" disabled={Boolean(deciding) || held(who)} onclick={() => decide(request, true)}>{deciding === `${request.id}:true` ? 'Allowing…' : 'Allow once'}</button>
						</div>
					</div>
				{/each}

				{#if run.gate && !over}
					 {const key = $derived(run.id + ':' + run.planVersion)}
					<button class="phone-plan" aria-expanded={expandedPlan === key} onclick={() => expandedPlan = expandedPlan === key ? '' : key}>
						{expandedPlan === key ? 'Hide plan' : run.gate === 'planning' ? 'Planning…' : 'Review plan · version ' + run.planVersion}
						<span class={['push turn', { open: expandedPlan === key }]}><ChevronDown /></span>
					</button>
					<div class={['box attention', { folded: expandedPlan !== key }]} data-testid="plan-gate">
						{#if run.gate === 'planning'}
							<h3>The lead is planning</h3>
							<p class="muted">Every agent is read-only until you approve a plan.</p>
						{:else}
							<h3>Proposed plan · version {run.planVersion}</h3>
							<div class="plan md">{@html renderMarkdown(run.plan)}</div>
							<p class="note">Send the lead a message to change the plan. Nothing is carried out until you approve it.</p>
						{/if}
						<div class="actions">
							{#if run.planPaused}
								<button class="outlined" disabled={Boolean(acting)} onclick={() => act('resume-without-plan')}>{acting === 'resume-without-plan' ? 'Resuming…' : 'Resume without a new plan'}</button>
							{:else}
								<button class="outlined" onclick={returnToDraft}>Return to draft</button>
							{/if}
							<span class="push"></span>
							{#if run.gate === 'approval'}
								{#if lead}
									<select aria-label="Lead after approval" value={after} onchange={(e) => (afterChoice = e.currentTarget.value as 'edit' | 'auto')}>
										<option value="edit">{PERMISSION_LABEL.edit}</option>
										<option value="auto" disabled={!supports(lead, 'auto')}>{PERMISSION_LABEL.auto}</option>
									</select>
								{/if}
								<button class="primary" disabled={Boolean(acting)} onclick={approve}>{acting === 'approve' ? 'Approving…' : 'Approve plan'}</button>
							{/if}
						</div>
					</div>
				{/if}

				{#if run.blocker && over}
					<div class="box" role="alert">
						<h3>Remaining issue</h3>
						<p>{run.blocker}</p>
						{#if run.status !== 'completed'}
							<div class="actions">
								{#if loginTarget && loginTarget.provider !== 'shell'}
									<button class="primary" onclick={() => signingIn = true}>Check {PROVIDER_NAME[loginTarget.provider]} sign-in</button>
									{#if signingIn}
										<ProviderLogin machineId={loginTarget.machineId} provider={loginTarget.provider} onclose={() => signingIn = false} />
									{/if}
								{/if}
								<button class="outlined" disabled={Boolean(acting)} onclick={() => act('resume')}>{acting === 'resume' ? 'Continuing…' : 'Try to continue'}</button>
							</div>
						{/if}
					</div>
				{/if}

				{#if over && evidence?.files.length && !summary?.workspace.applied && !changesOpen}
					<div class="box">
						<div class="line">
							<span>{evidence.problems.length ? 'Checks found problems' : evidence.checks.length ? 'Checks passed' : 'No check was run'} · {plural(evidence.files.length, 'file')} changed</span>
							<button class="outlined push" onclick={() => (changesOpen = true)}>Review changes</button>
						</div>
					</div>
				{/if}

				{#if manual}
					<div class="box">
						<p>You drive these terminals yourself.</p>
						<div class="actions">
							{#each sessions as session (session.id)}
								<button class="outlined" onclick={() => ui.openTerminal(session.id)}>Open terminal · {session.name}</button>
							{/each}
						</div>
					</div>
				{:else if recipient}
					{#key `${draftKey}.${recipient.id}`}
						<ChatComposer
							{recipient}
							name={agentName(recipient)}
							{draftKey}
							{isLead}
							{editable}
							locked={lockedByPlan}
							{mode}
							{supports}
							queue={waiting}
							onrevise={(id, text) => (revised[id] = text)}
							{links}
							onsend={send}
							chatMode={ui.chatMode}
						/>
					{/key}
				{/if}

				{#if manual || !recipient}{@render links()}{/if}
			</div>
		</div>
	{/if}
</article>
