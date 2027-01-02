<script lang="ts">
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import Notifications from './NotificationSettings.svelte';
	import { api, attempt } from '$lib/api';
	import { dateTime } from '$lib/format';
	import { CHAT_MODES, ui, type ChatMode } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';

	const CHAT_MODE_TEXT: Record<ChatMode, { name: string; description: string }> = {
		desktop: { name: 'Desktop', description: 'Roomy messages with icons and a message box.' },
		terminal: { name: 'Terminal', description: 'A compact monospace transcript with a prompt.' }
	};

	const clearDefault = (id: string) => attempt(async () => (await api('PUT', `/api/projects/${id}`, { defaultDefinition: null, defaultWorkflowId: null }), await ui.reload()));
	async function signOut() {
		await attempt(() => api('POST', '/api/auth/logout'));
		location.reload();
	}
</script>

<div class="h-full overflow-auto p-6">
	<div class="mx-auto flex max-w-3xl flex-col gap-3">
		<PageHeader title="Settings" description="Your projects, notifications and keyboard shortcuts.">
			{#snippet actions()}<Button variant="outline" onclick={() => (ui.helpOpen = true)}>How this works</Button>{/snippet}
		</PageHeader>
		<section class="card flex flex-wrap items-center justify-between gap-3">
			<div><h2 class="font-semibold">Workspace setup</h2>
				<p class="hint">Server connection, AI accounts and development folders</p></div>
			<Button variant="outline" onclick={() => ui.setupOpen = true}>Open setup</Button>
		</section>
		<section class="card">
			<h2 class="font-semibold" id="chat-mode-title">Chat mode</h2>
			<p class="hint" id="chat-mode-hint">How task conversations look. Both modes have the same features and permissions.</p>
			<div class="chat-modes" role="radiogroup" aria-labelledby="chat-mode-title" aria-describedby="chat-mode-hint">
				{#each CHAT_MODES as mode (mode)}
					<label class={{ chosen: ui.chatMode === mode }}>
						<input type="radio" name="chat-mode" value={mode} checked={ui.chatMode === mode} aria-describedby="chat-mode-{mode}" aria-label={CHAT_MODE_TEXT[mode].name} onchange={() => void ui.setChatMode(mode)} />
						<span><b>{CHAT_MODE_TEXT[mode].name}</b><span class="hint block" id="chat-mode-{mode}">{CHAT_MODE_TEXT[mode].description}</span></span>
					</label>
				{/each}
			</div>
		</section>
		{#if ui.tokenRequired}
			<section class="card flex flex-col gap-2">
				<h2 class="font-semibold">Sign-in</h2>
				<p>Terminals and commands are {ui.terminalUnlocked ? 'unlocked for now' : 'locked'}.</p>
				<div class="flex gap-2">
					{#if !ui.terminalUnlocked}<Button size="sm" variant="outline" onclick={() => ui.requestUnlock()}>Unlock terminals</Button>{/if}
					<Button size="sm" variant="outline" onclick={signOut}>Sign out</Button>
				</div>
			</section>
		{/if}
		<details class="card">
			<summary class="cursor-pointer font-semibold">Connect a phone with Tailscale</summary>
			<ol class="mt-3 ml-4 list-decimal space-y-2">
				<li>Connect your phone to the same Tailscale network as the server.</li>
				<li>In an SSH app with local port forwarding, connect to the server’s Tailscale name or IP with your SSH account and verify its host key.</li>
				<li>Forward <code>127.0.0.1:4318</code> on the phone to <code>127.0.0.1:4317</code> on the server. Bind the phone listener to loopback only.</li>
				<li>Keep the SSH session running and open <code>http://127.0.0.1:4318</code> in the phone browser. Reconnect if the phone suspends the SSH app.</li>
			</ol>
		</details>
		<Notifications />
		<section class="card">
			<h2 class="mb-1 font-semibold">Projects</h2>
			<table class="data projects">
				<tbody>
					{#each ui.projects as project (project.id)}
						<tr>
							<td>{project.name}</td>
							<td class="mono break-all">{ui.machineName(project.machineId)}:{project.path}</td>
							<td>{project.defaultDefinition ? 'Custom team' : (project.defaultWorkflowId ?? 'Standard team')}</td>
							<td class="whitespace-nowrap">{dateTime(project.createdAt)}</td>
							<td class="whitespace-nowrap">
								<button class="link" onclick={() => attempt(() => ui.renameProject(project))}>Rename</button>
								{#if project.defaultDefinition || project.defaultWorkflowId}<button class="link ml-3" onclick={() => clearDefault(project.id)}>Clear default</button>{/if}
							</td>
						</tr>
					{:else}
						<tr><td class="hint">No projects yet. Open a folder from the Workspace.</td></tr>
					{/each}
				</tbody>
			</table>
		</section>
		{#if ui.archivedProjects.length}
			<section class="card">
				<h2 class="mb-2 font-semibold">Archived projects</h2>
				{#each ui.archivedProjects as project (project.id)}
					<div class="flex items-center gap-3 py-2">
						<div class="min-w-0 flex-1 break-all">{project.name}<div class="hint">{ui.machineName(project.machineId)} · {project.path}</div></div>
						<Button size="sm" variant="outline" onclick={() => attempt(() => ui.changeVisibility(project, 'active'))}>Restore</Button>
					</div>
				{/each}
			</section>
		{/if}
		<section class="card">
			<h2 class="mb-1 font-semibold">Keyboard shortcuts</h2>
			<dl class="grid grid-cols-[6rem_1fr] gap-y-1.5">
				{#each [['⌘ K', 'Search and commands'], ['⌘ B', 'Show or hide the left panel'], ['⌘ J', 'Show or hide details'], ['⌘ S', 'Save the open file'], ['Alt 1–9', 'Switch terminal'], ['⌘ F', 'Find in a terminal']] as [keys, what] (keys)}
					<dt><kbd>{keys}</kbd></dt>
					<dd>{what}</dd>
				{/each}
			</dl>
			<p class="hint mt-2">On Linux and Windows use Ctrl instead of ⌘. Find in a terminal is Ctrl Shift F.</p>
		</section>
	</div>
</div>

<style>
	.chat-modes { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: .625rem; margin-top: .75rem; }
	.chat-modes label { display: flex; align-items: flex-start; gap: .625rem; padding: .75rem; border: 1px solid var(--border); border-radius: var(--radius); cursor: pointer; transition: border-color 140ms ease-out, background-color 140ms ease-out; }
	.chat-modes label:hover { background: var(--accent); }
	.chat-modes label.chosen { border-color: var(--primary); background: var(--secondary); }
	.chat-modes input { flex: none; margin-top: .25rem; accent-color: var(--primary); }
	.chat-modes b { font-weight: 600; }
	@media (max-width: 44rem) {
		.projects, .projects tbody, .projects tr, .projects td { display: block; }
		.projects tr { padding: .625rem 0; border-block-start: 1px solid var(--border); }
		.projects td { border: none; padding: .175rem 0; white-space: normal; overflow-wrap: anywhere; }
		.projects td:first-child { font-weight: 600; }
		.projects button { min-height: 2.75rem; }
	}
</style>
