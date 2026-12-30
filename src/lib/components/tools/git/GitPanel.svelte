<script module lang="ts">
	import { Recent } from '$lib/folders';
	/** Git status as last read, by project. */
	const seen = new Recent<{ status: any; history: any[] }>(20);
</script>

<script lang="ts">
	import Skeleton from '$lib/components/common/Skeleton.svelte';
	import { api, attempt, query } from '$lib/api';
	import { dateTime } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import FileTree from '$lib/components/tools/files/FileTree.svelte';

	let status = $state<{ repo: string | null; branch?: string; branches?: string[]; files?: { status: string; path: string }[] } | null>(null);
	let history = $state<{ hash: string; author: string; time: number; subject: string }[]>([]);
	/** The project on screen; answers for another one arrive too late to matter. */
	let shown: string | undefined;
	let failed = $state(false);
	const project = $derived(ui.project);

	async function load() {
		const id = project?.id;
		if (id !== shown) {
			shown = id;
			const known = id ? seen.get(id) : undefined;
			status = known?.status ?? null;
			history = known?.history ?? [];
			failed = false;
		}
		if (!project) return;
		const params = query({ machine: project.machineId, path: project.path });
		await attempt(async () => {
			const log = () => api('GET', `/api/git/log${params}`);
			// Known to be a repository: both are asked for at once.
			const early = status?.repo ? log().catch(() => null) : null;
			const found = await api('GET', `/api/git/status${params}`);
			if (id !== shown) return;
			status = found;
			if (!found.repo) return;
			const commits = (await early) ?? (await log());
			if (id !== shown) return;
			history = commits;
			seen.set(project.id, { status: found, history: commits });
		});
		if (id === shown) failed = !status;
	}
	$effect(() => {
		void ui.projectId;
		void ui.version.run;
		void load();
	});

	async function switchTo(branch: string) {
		if (!(await ui.confirm('Switch branch?', `Check out ${branch} in ${status!.repo}. Git refuses if uncommitted changes would be lost.`, 'Switch'))) return void load();
		await attempt(() => api('POST', '/api/git/switch', { machine: project!.machineId, path: project!.path, branch }));
		await load();
	}
</script>

<div class="h-full overflow-auto p-3">
	{#if !project}
		<p class="text-muted-foreground">Select a project.</p>
	{:else if !status}
		{#if failed}
			<p class="text-muted-foreground">Git status could not be read. <button class="link" onclick={load}>Try again</button></p>
		{:else}
			<Skeleton kind="tree" label="Reading Git status" count={8} />
		{/if}
	{:else if !status.repo}
		<p class="text-muted-foreground">{project.path} is not a Git repository.</p>
	{:else}
		<div class="mb-3 flex flex-wrap items-center gap-2">
			<span class="mono"><strong>{ui.machineName(project.machineId)}</strong> {status.repo}</span>
			<select class="control" aria-label="Branch" value={status.branch} onchange={(e) => switchTo(e.currentTarget.value)}>
				{#each status.branches ?? [] as branch (branch)}<option>{branch}</option>{/each}
			</select>
			<button class="link" onclick={load}>Refresh</button>
		</div>
		<h3 class="mb-1 font-semibold">Changes ({status.files?.length ?? 0})</h3>
		{#if status.files?.length}
			<FileTree files={status.files} onselect={(path) => ui.openFile(project!.machineId, `${status!.repo}/${path}`, true)} />
		{:else}
			<p class="text-muted-foreground">No uncommitted changes.</p>
		{/if}
		<h3 class="mt-4 mb-1 font-semibold">History</h3>
		<table class="data">
			<tbody>
				{#each history as commit (commit.hash)}
					<tr><td class="mono">{commit.hash.slice(0, 8)}</td><td>{commit.subject}</td><td>{commit.author}</td><td class="whitespace-nowrap">{dateTime(commit.time)}</td></tr>
				{/each}
			</tbody>
		</table>
	{/if}
</div>
