<script lang="ts">
	import AlertCircle from '@lucide/svelte/icons/alert-circle';
	import Check from '@lucide/svelte/icons/check';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import X from '@lucide/svelte/icons/x';
	import type { PermissionRequest, Session } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { answerTitle, label as statusLabel, plural, PROVIDER_NAME, ROLE_NAME, shortPath, usageLabel } from '$lib/format';
	import { composing, inField, moveIn, ownsKeys, pressedEnter } from '$lib/keys';
	import { ui } from '$lib/state.svelte';
	import { RunView } from '$lib/components/workspace/run.svelte';
	import Panel from './Panel.svelte';
	import ProviderMark from './ProviderMark.svelte';

	const view = new RunView();
	let collapsed = $state<Record<string, boolean>>({});
	let inspectOpen = $state(false);
	let replyText = $state('');
	let sending = $state(false);

	$effect(() => {
		void ui.version.run;
		void ui.version.event;
		void ui.version.usage;
		void ui.version.session;
		void view.load(ui.runId);
	});

	const detail = $derived(view.detail);
	const run = $derived(detail?.run ?? ui.run);
	const project = $derived(run ? ui.projects.find((p) => p.id === run.projectId) ?? ui.project : ui.project);
	const sessions = $derived(detail?.sessions ?? ui.sessions.filter((s) => s.runId === ui.runId));
	const runPermissions = $derived(ui.pendingPermissions.filter((p) => p.runId === ui.runId));

	interface TreeRow {
		session: Session;
		depth: number;
		hasChildren: boolean;
	}

	const treeRows = $derived.by((): TreeRow[] => {
		const byId = new Set(sessions.map((s) => s.id));
		const childrenOf = new Map<string | null, Session[]>();
		for (const s of sessions) {
			const parent = s.parentId && byId.has(s.parentId) ? s.parentId : null;
			const bucket = childrenOf.get(parent) ?? [];
			bucket.push(s);
			childrenOf.set(parent, bucket);
		}
		const out: TreeRow[] = [];
		const visit = (parent: string | null, depth: number) => {
			for (const s of childrenOf.get(parent) ?? []) {
				const kids = childrenOf.get(s.id) ?? [];
				out.push({ session: s, depth, hasChildren: kids.length > 0 });
				if (kids.length && !collapsed[s.id]) visit(s.id, depth + 1);
			}
		};
		visit(null, 0);
		return out;
	});

	$effect(() => {
		if (!sessions.length) return;
		const needingPerm = runPermissions[0]?.sessionId;
		if (needingPerm && !runPermissions.some((p) => p.sessionId === ui.sessionId)) {
			ui.sessionId = needingPerm;
			return;
		}
		if (ui.sessionId && sessions.some((s) => s.id === ui.sessionId)) return;
		const active = sessions.find((s) => ['running', 'starting', 'reviewing', 'waiting_permission'].includes(s.status));
		ui.sessionId = needingPerm ?? active?.id ?? sessions[0].id;
	});

	const selectedSession = $derived(sessions.find((s) => s.id === ui.sessionId) ?? sessions[0] ?? null);
	const selectedPermission = $derived<PermissionRequest | null>(
		selectedSession ? runPermissions.find((p) => p.sessionId === selectedSession.id) ?? null : null
	);
	const finished = $derived(run ? ['completed', 'failed', 'interrupted'].includes(run.status) : false);
	const proof = $derived(detail?.evidence.at(-1) ?? null);

	const latestOutput = $derived.by(() => {
		if (!selectedSession) return '';
		const relevant = view.events.filter(
			(e) => e.sessionId === selectedSession.id && ['message', 'tool', 'error', 'report', 'review', 'verify'].includes(e.type)
		);
		const last = relevant.at(-1);
		if (!last) return selectedSession.activity || '';
		if (last.type === 'tool') return `Used ${String(last.payload.name ?? last.payload.tool ?? 'tool')}`;
		return String(last.payload.text ?? last.payload.message ?? last.payload.summary ?? selectedSession.activity ?? '');
	});

	function friendlyProvider(provider: string) {
		return PROVIDER_NAME[provider] ?? provider;
	}

	function permissionCommand(perm: PermissionRequest): string {
		const input = perm.input as Record<string, unknown> | null;
		if (!input) return perm.tool;
		return String(input.command ?? input.cmd ?? input.file_path ?? input.path ?? JSON.stringify(input, null, 2));
	}

	function permissionTitle(perm: PermissionRequest, session: Session | null): string {
		const who = session ? friendlyProvider(session.provider) : 'Agent';
		const cmd = permissionCommand(perm);
		if (perm.tool.toLowerCase().includes('bash') || perm.tool.toLowerCase().includes('shell') || perm.tool.toLowerCase().includes('exec') || (perm.input as Record<string, unknown> | null)?.command) {
			return `Allow ${who} to run this command?`;
		}
		if (cmd.includes('/')) return `Allow ${who} to use ${perm.tool}?`;
		return `Allow ${who} to run ${perm.tool}?`;
	}

	function permissionConsequence(perm: PermissionRequest, session: Session | null): string {
		const host = session ? ui.machineName(session.machineId) : ui.machineName(ui.machineId);
		const dir = session ? shortPath(session.cwd) : project ? shortPath(project.path) : '';
		return `Runs via ${perm.tool} on ${host}${dir ? ` in ${dir}` : ''}. Inspect the details before deciding.`;
	}

	function inspectPermission() {
		if (!selectedPermission || !selectedSession) return;
		const input = selectedPermission.input as Record<string, unknown> | null;
		const filePath = typeof input?.file_path === 'string' ? input.file_path : typeof input?.path === 'string' ? input.path : null;
		if (filePath && filePath.startsWith('/')) {
			ui.openFile(selectedSession.machineId, filePath);
			return;
		}
		inspectOpen = !inspectOpen;
	}

	async function decide(allow: boolean) {
		if (!selectedPermission) return;
		await attempt(() => api('POST', `/api/permissions/${selectedPermission.id}`, { allow }));
		inspectOpen = false;
	}

	function openWorker(session: Session | null) {
		if (!session) return;
		if (session.mode === 'interactive') ui.openTerminal(session.id);
		else ui.openActivity('timeline', session.id);
	}

	async function sendFollowUp(event?: SubmitEvent) {
		event?.preventDefault();
		if (!replyText.trim() || !selectedSession || sending) return;
		sending = true;
		await attempt(async () => {
			const res = await api('POST', `/api/sessions/${selectedSession.id}/message`, { content: replyText.trim() });
			replyText = '';
			ui.notify(res?.queued ? `Queued for ${selectedSession.name}` : `Sent to ${selectedSession.name}`);
		});
		sending = false;
	}

	async function applyChanges() {
		if (!run || !project) return;
		if (!(await ui.confirm('Apply the changes to your folder?', `The reviewed changes will be copied into ${project.path}. Nothing is committed, merged or pushed.`, 'Apply'))) return;
		await attempt(async () => {
			await api('POST', `/api/runs/${run.id}/apply`, { confirm: true });
			ui.notify('Changes applied to your folder');
		});
	}

	const primaryAction = $derived.by(() => {
		if (selectedPermission) {
			return { label: inspectOpen ? 'Hide details' : 'Inspect script', run: inspectPermission };
		}
		if (selectedSession) {
			return {
				label: selectedSession.mode === 'interactive' ? 'Open live terminal' : 'Open event stream',
				run: () => openWorker(selectedSession)
			};
		}
		return { label: 'Open activity', run: () => ui.openActivity('summary') };
	});

	$effect(() => {
		const cmds = [
			{ id: 'task-activity', label: 'Open full task activity', hint: 'Full width', run: () => ui.openActivity('summary') },
			{ id: 'task-changes', label: 'View changes and checks', hint: 'Diffs', run: () => ui.openActivity('evidence') },
			{ id: 'task-usage', label: 'Token usage breakdown', hint: usageLabel(detail?.usage.total), run: () => ui.openUsage(run?.id ?? '') }
		];
		if (selectedSession) {
			cmds.unshift({
				id: 'task-open-worker',
				label: selectedSession.mode === 'interactive' ? 'Open live terminal' : 'Open managed event stream',
				hint: selectedSession.name,
				run: () => openWorker(selectedSession)
			});
		}
		if (run && !finished) {
			cmds.push({
				id: 'task-stop',
				label: 'Stop task',
				hint: 'Cancel',
				run: () => void attempt(() => api('POST', `/api/runs/${run.id}/cancel`))
			});
		} else if (run && run.status !== 'completed') {
			cmds.push({
				id: 'task-resume',
				label: 'Resume task',
				hint: 'Continue',
				run: () => void attempt(() => api('POST', `/api/runs/${run.id}/resume`))
			});
		}
		if (detail?.workspace.mode === 'worktree' && finished && run?.status === 'completed') {
			cmds.push({ id: 'task-apply', label: 'Apply reviewed changes', hint: 'Worktree', run: () => void applyChanges() });
		}
		ui.screenCommands = cmds;
	});

	function onKey(event: KeyboardEvent) {
		if (ui.actionsOpen || ui.question || ui.folderRequest || ui.unlockOpen || ui.helpOpen) return;
		if (composing(event) || ownsKeys(event.target)) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			if (inspectOpen) {
				inspectOpen = false;
				return;
			}
			ui.back();
			return;
		}
		if (inField(event.target)) return;
		const ids = treeRows.map((r) => r.session.id);
		if (moveIn(event, ids, selectedSession?.id ?? null, (id) => {
			ui.sessionId = id;
			inspectOpen = false;
		})) {
			return;
		}
		// Never bind Enter to granting permission! Default Enter inspects or opens the worker.
		if (pressedEnter(event)) {
			event.preventDefault();
			primaryAction.run();
		}
	}
</script>

<svelte:window onkeydown={onKey} />

<Panel primaryLabel={primaryAction.label} onPrimary={primaryAction.run}>
	{#snippet header()}
		<span class="text-foreground truncate text-xl leading-7 font-normal">{run?.title ?? 'Task'}</span>
	{/snippet}

	{#snippet headerRight()}
		{#if project}
			<span class="mono text-muted-foreground max-w-52 truncate text-sm" title={project.path}>{shortPath(project.path)}</span>
		{/if}
	{/snippet}

	<div class="flex flex-col">
		<div class="section-title">Live sessions</div>
		{#if treeRows.length === 0}
			<p class="text-muted-foreground px-5 py-3 text-sm">
				{run ? `Task status: ${statusLabel(run.status)}` : 'No sessions recorded for this task yet.'}
			</p>
		{:else}
			<div role="listbox" aria-label="Task sessions" class="px-2 pb-2">
				{#each treeRows as row (row.session.id)}
					{const s = $derived(row.session)}
					{const selected = $derived(selectedSession?.id === s.id)}
					{const needsPerm = $derived(runPermissions.some((p) => p.sessionId === s.id) || s.status === 'waiting_permission')}
					<div
						role="option"
						tabindex="0"
						aria-selected={selected}
						class="flex min-h-12 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors outline-none {selected ? 'bg-accent' : 'hover:bg-muted/70'}"
						style="padding-left:{0.75 + row.depth * 1.25}rem"
						onclick={() => {
							ui.sessionId = s.id;
							inspectOpen = false;
						}}
						ondblclick={() => openWorker(s)}
						onkeydown={(e) => {
							if (e.key === 'ArrowRight' && row.hasChildren && collapsed[s.id]) {
								e.preventDefault();
								collapsed[s.id] = false;
							} else if (e.key === 'ArrowLeft' && row.hasChildren && !collapsed[s.id]) {
								e.preventDefault();
								collapsed[s.id] = true;
							}
						}}
					>
						{#if row.hasChildren}
							<button
								type="button"
								class="text-muted-foreground hover:text-foreground -ml-1 flex size-5 shrink-0 items-center justify-center rounded"
								aria-label={collapsed[s.id] ? 'Expand child sessions' : 'Collapse child sessions'}
								onclick={(e) => {
									e.stopPropagation();
									collapsed[s.id] = !collapsed[s.id];
								}}
							>
								{#if collapsed[s.id]}<ChevronRight class="size-3.5" />{:else}<ChevronDown class="size-3.5" />{/if}
							</button>
						{/if}

						<span class="flex size-5 shrink-0 items-center justify-center">
							{#if needsPerm}
								<AlertCircle class="text-attention size-4" strokeWidth={2} />
							{:else}
								<ProviderMark provider={s.provider} />
							{/if}
						</span>

						<div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
							<span class="text-foreground text-base leading-6 font-medium">{friendlyProvider(s.provider)}</span>
							<span class="text-muted-foreground truncate text-sm leading-5">
								{ROLE_NAME[s.roleKind] ?? s.name}{s.name && s.name !== (ROLE_NAME[s.roleKind] ?? '') ? ` · ${s.name}` : ''}
							</span>
						</div>

						<span class="shrink-0 text-sm whitespace-nowrap {needsPerm ? 'text-attention font-medium' : s.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}">
							{needsPerm ? 'Permission needed' : s.activity || statusLabel(s.status)}
						</span>
					</div>
				{/each}
			</div>
		{/if}

		<div class="border-border border-t px-5 py-4">
			{#if selectedPermission}
				<div role="alert" data-testid="permission-card" class="space-y-3">
					<div>
						<h2 class="text-foreground text-lg leading-6 font-semibold">{permissionTitle(selectedPermission, selectedSession)}</h2>
						<p class="text-muted-foreground mt-1 text-sm">{permissionConsequence(selectedPermission, selectedSession)}</p>
					</div>

					<div class="border-border flex flex-col gap-1.5 rounded-lg border bg-[#161619] px-4 py-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
						<pre class="mono text-foreground min-w-0 flex-1 whitespace-pre-wrap break-words text-sm">$ {permissionCommand(selectedPermission)}</pre>
						{#if selectedSession}
							<span
								class="mono text-muted-foreground max-w-full shrink truncate text-xs sm:max-w-[45%] sm:text-right"
								title="{ui.machineName(selectedSession.machineId)} / {selectedSession.cwd}"
							>
								{ui.machineName(selectedSession.machineId)} / {shortPath(selectedSession.cwd)}
							</span>
						{/if}
					</div>

					{#if inspectOpen}
						<pre class="mono border-border text-muted-foreground max-h-40 overflow-auto rounded-lg border bg-[#161619] p-3 text-xs whitespace-pre-wrap break-words">{JSON.stringify({ tool: selectedPermission.tool, requester: selectedSession?.name, provider: selectedSession?.provider, input: selectedPermission.input }, null, 2)}</pre>
					{/if}

					<div class="flex flex-wrap items-center justify-between gap-3 pt-1">
						<button type="button" class="action-link text-sm font-medium" onclick={inspectPermission}>
							{inspectOpen ? 'Hide details' : 'Inspect script'}
						</button>
						<div class="flex items-center gap-3">
							<button
								type="button"
								class="text-foreground hover:bg-muted rounded-lg px-4 py-2 text-sm font-medium transition-colors"
								onclick={() => void decide(false)}
							>
								Deny
							</button>
							<button
								type="button"
								class="bg-accent hover:bg-accent/80 text-foreground rounded-lg px-4 py-2 text-sm font-medium transition-colors"
								onclick={() => void decide(true)}
							>
								Allow once
							</button>
						</div>
					</div>
				</div>
			{:else}
				<div class="space-y-3">
					{#if run?.blocker}
						<div class="border-destructive border-l-2 pl-3 text-sm" role="alert">
							<p class="text-destructive font-semibold">Remaining issue</p>
							<p class="text-foreground/90 mt-0.5 whitespace-pre-wrap break-words">{run.blocker}</p>
						</div>
					{/if}

					{#if run?.finalAnswer}
						<div data-testid="final-answer" class="space-y-2">
							<p class="text-foreground text-base font-semibold">{answerTitle(run, proof?.checks ?? [])}</p>
							<p class="text-foreground/90 max-h-36 overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap break-words">{run.finalAnswer}</p>
							{#if proof && (proof.checks.length || proof.files.length)}
								<div class="mono text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
									{#each proof.checks as check (check.command)}
										<span class="inline-flex items-center gap-1 {check.exitCode === 0 ? 'text-added' : 'text-destructive'}">
											{#if check.exitCode === 0}<Check class="size-3.5" />{:else}<X class="size-3.5" />{/if}
											{check.command} (exit {check.exitCode})
										</span>
									{/each}
									{#if proof.files.length}
										<button type="button" class="action-link" onclick={() => ui.openActivity('evidence')}>
											{plural(proof.files.length, 'file')} changed
										</button>
									{/if}
								</div>
							{/if}
						</div>
					{:else if selectedSession}
						<div>
							<p class="text-foreground text-base font-medium">
								{friendlyProvider(selectedSession.provider)} · {ROLE_NAME[selectedSession.roleKind] ?? selectedSession.name}
							</p>
							<p class="text-muted-foreground mt-1 max-h-28 overflow-y-auto text-sm whitespace-pre-wrap break-words">
								{latestOutput || statusLabel(selectedSession.status)}
							</p>
						</div>
					{/if}

					{#if selectedSession}
						<form class="flex items-center gap-2 pt-1" onsubmit={sendFollowUp}>
							<input
								type="text"
								class="control flex-1 text-sm"
								placeholder="Send follow-up to {selectedSession.name} to resume conversation…"
								aria-label="Follow-up message"
								bind:value={replyText}
							/>
							<button
								type="submit"
								class="bg-accent hover:bg-accent/80 text-foreground shrink-0 rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-40"
								disabled={!replyText.trim() || sending}
							>
								Send
							</button>
						</form>
					{/if}
				</div>
			{/if}

			<div class="text-muted-foreground mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
				{#if selectedSession}
					<button type="button" class="hover:text-foreground transition-colors" onclick={() => openWorker(selectedSession)}>
						{selectedSession.mode === 'interactive' ? 'Open live terminal' : 'Open event stream'}
					</button>
					<span aria-hidden="true">·</span>
				{/if}
				<button type="button" class="hover:text-foreground transition-colors" onclick={() => ui.openActivity('evidence')}>
					View changes
				</button>
				<span aria-hidden="true">·</span>
				<button type="button" class="hover:text-foreground transition-colors" data-testid="run-usage" onclick={() => ui.openUsage(run?.id ?? '')}>
					Token usage{detail?.usage.total.total != null ? ` (${usageLabel(detail.usage.total)})` : ''}
				</button>
			</div>
		</div>
	</div>
</Panel>
