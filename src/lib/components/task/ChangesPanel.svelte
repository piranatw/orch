<script lang="ts">
	import { api, attempt } from '$lib/api';
	import { plural } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import { codeOf, diffOf } from '$lib/domain/tree';
	import Diff from '$lib/components/tools/git/Diff.svelte';
	import FileTree from '$lib/components/tools/files/FileTree.svelte';
	import type { RunDetail } from '$lib/components/tools/activity/run.svelte';

	let { detail }: { detail: RunDetail } = $props();

	const run = $derived(detail.run);
	const evidence = $derived(detail.evidence.find((e) => e.round === run.round && e.status === 'done') ?? null);
	const space = $derived(detail.summary.workspace);
	const project = $derived(ui.projects.find((p) => p.id === run.projectId));
	const over = $derived(['completed', 'failed', 'interrupted'].includes(run.status));
	const canApply = $derived(run.status === 'completed' && space.mode === 'worktree' && !space.removed && !space.applied && Boolean(evidence?.files.length));
	let busy = $state<'' | 'apply' | 'cleanup'>('');
	let chosen = $state<string | null>(null);
	/** The one file being looked at; null shows every change. */
	const file = $derived(chosen && evidence?.files.includes(chosen) ? chosen : null);
	const part = $derived(file && evidence ? diffOf(evidence.diff, file) : '');

	async function apply() {
		const reviewedAt = evidence?.createdAt;
		const id = run.id;
		const warning = evidence?.checks.length ? '' : ' No verification command ran.';
		const where = project?.path ?? 'your project folder';
		if (!(await ui.confirm('Apply the changes to your folder?', `The reviewed changes will be copied into ${where}. Nothing is committed, merged or pushed.${warning}`, 'Apply'))) return;
		busy = 'apply';
		await attempt(async () => {
			const result = await api<{ files: string[] }>('POST', `/api/runs/${id}/apply`, { confirm: true, reviewedAt });
			ui.notify(result.files.length ? 'Changes applied to your folder' : 'Nothing new to apply');
		});
		busy = '';
	}

	async function cleanup() {
		const kept = space.applied ? '' : ' Changes that were not applied are lost.';
		if (!(await ui.confirm('Delete this task’s worktrees?', `The worktrees and aw/ branches this task created are removed.${kept}`, 'Delete worktrees'))) return;
		busy = 'cleanup';
		await attempt(() => api('POST', `/api/runs/${run.id}/cleanup`, { confirm: true }));
		busy = '';
	}
</script>

<div class="history" data-testid="changes">
	<div class="column transcript">
		{#if !evidence}
			<p class="muted">No changes have been measured yet.</p>
		{:else}
			{#each evidence.problems as problem (problem)}
				<div class="box attention"><pre>{problem}</pre></div>
			{/each}
			<div class="box">
				<h3>Checks</h3>
				{#each evidence.checks as check (check.command)}
					<details>
						<summary class={{ warn: check.exitCode !== 0 }}>{check.exitCode === 0 ? '✓' : '✗'} {check.command} (exit {check.exitCode})</summary>
						<pre>{check.output || 'No output'}</pre>
					</details>
				{:else}
					<p class="muted">No verification command ran.</p>
				{/each}
			</div>
			<div class="box">
				<h3>{plural(evidence.files.length, 'file')} changed</h3>
				<FileTree files={evidence.files.map((path) => ({ path, status: codeOf(diffOf(evidence.diff, path)) }))} selected={file} onselect={(path) => (chosen = file === path ? null : path)} />
			</div>
			{#if evidence.diff}
				{#if file}
					<div class="line">
						<code>{file}</code>
						<button class="outlined" onclick={() => (chosen = null)}>Show all files</button>
					</div>
					{#if part}<Diff diff={part} />{:else}<p class="note">The diff of this file is not stored, because the combined diff is too large. Open it in its worktree instead.</p>{/if}
				{:else}
					<Diff diff={evidence.diff} />
				{/if}
			{/if}
		{/if}

		{#if space.mode === 'shared' && evidence?.files.length}
			<p class="note">This task works in the shared checkout, so these changes are already in your folder.</p>
		{:else if space.mode === 'none'}
			<p class="note">This is a plain folder: edits are made in place and no diff is available.</p>
		{/if}
		<div class="line">
			{#if space.applied && !space.removed}<p class="note">All measured changes applied.</p>
			{:else if canApply && evidence?.problems.length}
				<p class="note">Apply is blocked. Ask the writing agent to fix the problems above and run the checks again.</p>
			{:else if canApply}<button class="primary" disabled={Boolean(busy)} onclick={apply}>{busy === 'apply' ? 'Applying…' : 'Apply changes'}</button>{/if}
			{#if over && space.trees.length}<button class="outlined" disabled={Boolean(busy)} onclick={cleanup}>{busy === 'cleanup' ? 'Deleting…' : 'Delete worktrees'}</button>{/if}
		</div>
	</div>
</div>
