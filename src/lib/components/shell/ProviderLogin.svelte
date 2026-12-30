<script lang="ts">
	import { onMount } from 'svelte';
	import { loginArgs, sshTarget } from '$shared/login';
	import { PROVIDER_BINARY, PROVIDER_LABEL, type Provider } from '$shared/types';
	import { api } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';

	let { machineId, provider, onclose }: { machineId: string; provider: Provider; onclose: () => void } = $props();
	let dialog: HTMLDialogElement;
	const machine = $derived(ui.machines.find(m => m.id === machineId));
	const endpoint = $derived(`/api/machines/${machineId}/provider/${provider}`);
	const cli = $derived([PROVIDER_BINARY[provider], ...loginArgs[provider]].join(' '));
	let target = $state('');
	let status = $state('Checking sign-in…');
	let busy = $state(false);
	let copied = $state(false);
	let terminal = $state('');
	const command = $derived(target ? `ssh -t ${machine?.port && !machine.sshAlias ? '-p ' + machine.port + ' ' : ''}${target} '${cli}'` : cli);

	onMount(() => {
		dialog.showModal();
		target = machine?.kind === 'ssh' ? machine.sshAlias || (machine.username ? machine.username + '@' : '') + (machine.host ?? '') : localStorage.getItem('orch.sshTarget') || '';
		void check();
	});
	async function check() {
		busy = true;
		try {
			const data = await api('POST', endpoint + '/status', {});
			status = data.signedIn ? 'Signed in' : 'Sign-in could not be verified';
			if (!target && data.hostname && location.hostname !== data.hostname && location.port === '4318') target = data.hostname;
		} catch (e) { status = (e as Error).message; }
		finally { busy = false; }
	}
	async function login() {
		busy = true;
		try {
			const session = await api('POST', endpoint + '/login', {});
			terminal = session.id;
			status = 'Follow the terminal instructions, then check sign-in.';
			await ui.reload();
		} catch (e) { status = (e as Error).message; }
		finally { busy = false; }
	}
</script>

<dialog bind:this={dialog} aria-label="Provider sign-in" onclose={onclose} onkeydown={(e) => e.stopPropagation()}>
	<header><strong>{PROVIDER_LABEL[provider]} · {machine?.name}</strong>
		<button onclick={() => dialog.close()} aria-label="Close sign-in">×</button></header>
	<p aria-live="polite">{status}</p>
	<div class="controls">
		{#if !terminal}<button disabled={busy} onclick={login}>Open sign-in terminal</button>{/if}
		<button disabled={busy} onclick={check}>Check sign-in</button>
	</div>
	{#if terminal}
		<div class="term">
			{#await import('$lib/components/tools/terminals/Terminal.svelte') then module}
				<module.default sessionId={terminal} />
			{/await}
		</div>
		<p>Closing detaches the terminal. You can reopen it from Terminals.</p>
	{/if}
	<label>SSH destination for your own terminal
		<input placeholder="Leave empty to run on this computer" bind:value={target} oninput={() => copied = false} />
	</label>
	{#if !target || sshTarget.test(target)}
		<code>{command}</code>
		<button onclick={async () => {
			try { await navigator.clipboard.writeText(command); copied = true; }
			catch { status = 'Select the command and copy it manually.'; }
		}}>{copied ? 'Copied' : 'Copy command'}</button>
	{:else}
		<p>Enter an SSH alias or user@host.</p>
	{/if}
</dialog>
<style>
	dialog { margin:auto; width:min(92vw, 38rem); max-height:90dvh; padding:1.25rem; background:var(--card); color:var(--foreground); border:1px solid var(--border); border-radius:14px; font-size:14px }
	dialog::backdrop {background:#0009}
	header,.controls {display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
	header {justify-content:space-between;font-size:16px}
	p,label {display:block;margin:.85rem 0;color:var(--muted-foreground)}
	button,input,code {border:1px solid var(--border);padding:.48rem .7rem;border-radius:.5rem;color:var(--foreground);background:var(--background)}
	input,code {display:block;margin:.4rem 0 .7rem;width:100%;overflow-wrap:anywhere}
	button:hover {background:var(--muted)}
	button:disabled {opacity:.6}
	.term {height: min(38dvh,22rem); margin-top:1rem}
</style>
