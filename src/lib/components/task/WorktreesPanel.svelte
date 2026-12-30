<script lang="ts">
	import type { FolderInfo, Project } from '$shared/types';
	import { ui } from '$lib/stores/state.svelte';

	let { project, folder }: { project: Project; folder: FolderInfo | null } = $props();

	const rows = $derived(
		ui.runs.filter((r) => r.projectId === project.id).flatMap((run) => run.workspace.trees.map((tree) => ({ run, tree })))
	);
</script>

<div data-testid="worktrees">
	<table>
		<thead>
			<tr><th>Branch</th><th>Used by</th><th>Computer and path</th><th>Task</th></tr>
		</thead>
		<tbody>
			<tr>
				<td><code>{folder?.branch ?? '—'}</code></td>
				<td>Your checkout</td>
				<td>{ui.machineName(project.machineId)} · {project.path}</td>
				<td></td>
			</tr>
			{#each rows as { run, tree } (tree.path + tree.machineId)}
				<tr>
					<td><code>{tree.branch}</code></td>
					<td>{tree.name}</td>
					<td>{ui.machineName(tree.machineId)} · {tree.path}</td>
					<td><button class="outlined" onclick={() => ui.openRun(run.id, null, run.projectId)}>{run.title}</button></td>
				</tr>
			{/each}
		</tbody>
	</table>
	{#if !rows.length}
		<p class="empty">No task worktrees exist. One is created when an agent first needs to write in isolation.</p>
	{/if}
</div>
