<script lang="ts">
	import { onMount } from 'svelte';
	import { api, attempt } from '$lib/api';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';

	type State = { enabled: boolean; email: string; configured: boolean };
	let current = $state<State | null>(null);
	let email = $state('');
	let busy = $state(false);

	async function request(method: string, body?: unknown) {
		busy = true;
		const next = await attempt(() => api<State>(method, '/api/notifications', body));
		if (next) {
			current = next;
			email = next.email;
		}
		busy = false;
	}
	function save(event: SubmitEvent) {
		event.preventDefault();
		void request('PUT', { email });
	}
	onMount(() => void request('GET'));
</script>

<section class="card flex flex-col gap-2">
	<h2 class="font-semibold">Email notifications</h2>
	{#if current}
		<p>
			{#if current.enabled}
				{current.configured ? 'On. Emails go to' : 'Waiting for delivery setup. Saved address'} <span class="break-all">{current.email}</span>.
			{:else}
				Do you want Orch to email you when a task completes or fails, or needs your permission or plan approval?
			{/if}
		</p>
		<form class="flex flex-wrap items-center gap-2" onsubmit={save}>
			<Input class="max-w-xs" type="email" required maxlength={254} aria-label="Email address" placeholder="you@example.com" bind:value={email} />
			<Button type="submit" size="sm" disabled={busy}>{current.enabled ? 'Change address' : 'Yes, email me'}</Button>
			{#if current.enabled}
				<Button type="button" size="sm" variant="outline" disabled={busy} onclick={() => request('DELETE')}>Turn off and forget my email</Button>
			{/if}
		</form>
		<p class="hint">Only the team lead or solo agent sends updates. Worker activity stays in Orch. Emails omit prompts, file names and commands.</p>
		{#if !current.configured}
			<p class="hint break-words" role="status">
				Delivery is unavailable. Configure SMTP in <code class="break-all">~/.agent-workspace/config/smtp.json</code> or install sendmail on the server, then restart Orch.
			</p>
		{/if}
	{:else}
		<p class="hint">{busy ? 'Loading…' : 'Notification settings could not be loaded.'}</p>
	{/if}
</section>
