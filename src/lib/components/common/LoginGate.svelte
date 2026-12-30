<script lang="ts">
	import { api } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';

	let token = $state('');
	let error = $state('');
	let copied = $state(false);
	const command = 'cat ~/.agent-workspace/config/access-token';

	async function signIn(event: SubmitEvent) {
		event.preventDefault();
		error = '';
		try {
			await api('POST', '/api/auth/login', { token: token.trim() });
			await ui.boot();
		} catch (e) {
			error = (e as Error).message;
		}
	}
	async function copy() {
		await navigator.clipboard.writeText(command);
		copied = true;
	}
</script>

<main class="flex h-dvh items-center justify-center p-4">
	<form class="flex w-full max-w-md flex-col gap-4" onsubmit={signIn}>
		<div>
			<h1 class="text-2xl leading-8 font-semibold">Sign in to Orch</h1>
			<p class="hint">The access token keeps other people on this network out.</p>
		</div>
		<div class="card flex flex-col gap-2">
			<p>1. On the computer that runs Orch, run:</p>
			<div class="flex items-center gap-2">
				<code class="bg-background min-w-0 flex-1 rounded-md px-2 py-1.5 break-all">{command}</code>
				<Button size="sm" variant="outline" onclick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
			</div>
			<p>2. Paste what it prints here:</p>
			<input class="control mono" type="password" bind:value={token} aria-label="Access token" placeholder="Access token" autocomplete="current-password" />
			{#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
			<Button type="submit" disabled={!token.trim()}>Sign in</Button>
		</div>
	</form>
</main>
