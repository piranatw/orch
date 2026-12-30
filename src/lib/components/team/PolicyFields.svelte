<script lang="ts">
	import type { Policies } from '$shared/types';

	let { policies = $bindable(), advanced = true, commands = true }: { policies: Policies; advanced?: boolean; commands?: boolean } = $props();
	const numbers = [
		['maxCorrectionRounds', 'Correction rounds', 0, 5],
		['maxConcurrency', 'Agents at once', 1, 16],
		['maxAgents', 'Agents in total', 1, 30],
		['maxDepth', 'Levels of helpers', 1, 4],
		['maxRuntimeMinutes', 'Time limit (minutes)', 1, 1440],
		['maxTotalTokens', 'Token limit (0 = none)', 0, 1_000_000_000]
	] as const;
	const texts = [
		['delegationRules', 'Delegation rules'],
		['reviewPolicy', 'Review policy'],
		['completionCriteria', 'Completion criteria']
	] as const;
</script>

<div class="flex flex-col gap-3">
	{#if commands}
		<label class="field">
			<span>Verification commands, one per line, run in the project folder</span>
			<textarea class="control mono" rows="2" value={policies.checkCommands.join('\n')} onchange={(e) => (policies.checkCommands = e.currentTarget.value.split('\n').map((l) => l.trim()).filter(Boolean))} placeholder="npm test"></textarea>
		</label>
	{/if}
	<div class="flex flex-wrap gap-3">
		{#each numbers as [key, name, min, max] (key)}
			<label class="field w-36"><span>{name}</span><input type="number" class="control" {min} {max} bind:value={policies[key]} /></label>
		{/each}
		<label class="field w-44"><span>Workers may</span>
			<select aria-label="Worker access" class="control" bind:value={policies.workerAccess}><option value="edit">Edit files</option><option value="read-only">Only read files</option></select>
		</label>
		<label class="field w-48"><span>Parallel workers use</span>
			<select aria-label="Parallel isolation" class="control" bind:value={policies.isolation}><option value="auto">Automatic</option><option value="worktree">Separate copies (worktrees)</option><option value="shared">One folder, one at a time</option></select>
		</label>
		<label class="field w-48"><span>Passed to the next agent</span>
			<select aria-label="Context shared onward" class="control" bind:value={policies.contextSharing}><option value="summary+diff">Summaries and changes</option><option value="summary">Summaries only</option></select>
		</label>
	</div>
	{#if advanced}
		{#each texts as [key, name] (key)}
			<label class="field"><span>{name}</span><textarea class="control" rows="2" bind:value={policies[key]}></textarea></label>
		{/each}
	{/if}
</div>
