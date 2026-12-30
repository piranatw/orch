<script lang="ts">
	import { ROLE_HELP } from '$lib/format';
	import { MOD } from '$lib/keys';
	import { ui } from '$lib/stores/state.svelte';
	import * as Dialog from '$lib/components/ui/dialog';

	const steps = [
		['Open a folder', 'Pick a computer and the folder the agents should work in.'],
		['Describe a task', 'Say what you want, choose who does it, and save it as a draft, plan it or run it.'],
		['Approve the plan', 'In Plan mode every agent only reads until you approve what the lead proposes.'],
		['Watch and answer', 'Open a task to talk to the lead, or privately to any other agent. Allow or deny requests.'],
		['Check and apply', 'Read the answer and the changes. If agents used separate worktrees, choose Apply changes to bring them into your folder; otherwise they are already there.']
	];
	const words = [
		['Task or run', 'One request from you and everything the agents did for it.'],
		['Provider', 'Which command-line tool does a role: Codex, Antigravity (agy) or Claude Code.'],
		['Preset', 'A saved team you can reuse.'],
		['Verification command', 'A command such as npm test. The task only counts as done when it passes.'],
		['Correction round', 'A trip back to the worker to fix what the review or a command found.'],
		['Worktree', 'A separate copy of your project, so parallel workers do not overwrite each other.'],
		['Harness', 'The instructions, limits and rules the agents follow.'],
		['Skill', 'A folder of instructions you can give to an agent.']
	];
</script>

<Dialog.Root bind:open={ui.helpOpen}>
	<Dialog.Content class="flex max-h-[85dvh] flex-col sm:max-w-2xl">
		<Dialog.Title>How Orch works</Dialog.Title>
		<Dialog.Description>You give one task, a team of agents does it, and you check the result.</Dialog.Description>
		<div class="flex flex-col gap-5 overflow-auto">
			<ol class="flex flex-col gap-2">
				{#each steps as [title, text], i (title)}
					<li class="flex gap-3">
						<span class="bg-muted mono flex size-6 shrink-0 items-center justify-center rounded-full">{i + 1}</span>
						<span><span class="font-medium">{title}.</span> <span class="hint">{text}</span></span>
					</li>
				{/each}
			</ol>
			<section>
				<h2 class="mb-1 font-semibold">Who does what</h2>
				<dl class="grid grid-cols-[7.5rem_1fr] gap-x-3 gap-y-1">
					{#each Object.entries(ROLE_HELP) as [role, text] (role)}
						<dt class="capitalize">{role}</dt>
						<dd class="hint">{text}</dd>
					{/each}
				</dl>
			</section>
			<section>
				<h2 class="mb-1 font-semibold">Words used here</h2>
				<dl class="grid grid-cols-[9.375rem_1fr] gap-x-3 gap-y-1">
					{#each words as [word, text] (word)}
						<dt>{word}</dt>
						<dd class="hint">{text}</dd>
					{/each}
				</dl>
			</section>
			<p class="hint">
				Shortcuts: <kbd>{MOD} K</kbd> search everything, <kbd>↑ ↓</kbd> move between tasks, <kbd>Enter</kbd> open a task or send a message,
				<kbd>Esc</kbd> close execution, then the wide view, then the task, <kbd>{MOD} Enter</kbd> start a new task, <kbd>{MOD} S</kbd> save a file.
				No key ever allows a permission request.
			</p>
		</div>
	</Dialog.Content>
</Dialog.Root>
