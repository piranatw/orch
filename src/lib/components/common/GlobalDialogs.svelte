<script lang="ts">
	import { api } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';

	const doing = $derived(ui.waiting.findLast((w) => w.label)?.label ?? '');
	const slow = $derived(ui.waiting.some((w) => w.slow));

	let token = $state('');
	let error = $state('');
	let answer = $state('');

	$effect(() => {
		answer = ui.question?.value ?? '';
	});

	async function unlock(event: SubmitEvent) {
		event.preventDefault();
		try {
			await api('POST', '/api/auth/unlock-terminal', { token: token.trim() });
			token = '';
			error = '';
			ui.finishUnlock(true);
		} catch (e) {
			error = (e as Error).message;
		}
	}
</script>

<Dialog.Root open={ui.unlockOpen} onOpenChange={(open) => !open && ui.finishUnlock(false)}>
	<Dialog.Content>
		<form class="flex flex-col gap-3" onsubmit={unlock}>
			<Dialog.Title>Confirm it is you</Dialog.Title>
			<Dialog.Description>
				Terminals and commands can change anything your account can. Paste the same access token once more to allow them for 8 hours.
			</Dialog.Description>
			<Input type="password" bind:value={token} aria-label="Access token to unlock terminals" autocomplete="current-password" />
			{#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
			<Button type="submit" disabled={!token.trim()}>Unlock</Button>
		</form>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root open={ui.question !== null} onOpenChange={(open) => !open && ui.answer(null)}>
	<Dialog.Content>
		<form
			class="flex flex-col gap-3"
			onsubmit={(e) => {
				e.preventDefault();
				ui.answer(answer);
			}}
		>
			<Dialog.Title>{ui.question?.title}</Dialog.Title>
			{#if ui.question?.message}
				<Dialog.Description class="break-words whitespace-pre-wrap">{ui.question.message}</Dialog.Description>
			{/if}
			{#if ui.question?.value !== undefined}
				<Input bind:value={answer} aria-label={ui.question.title} />
			{/if}
			<div class="flex justify-end gap-2">
				<Button variant="ghost" onclick={() => ui.answer(null)}>Cancel</Button>
				<Button type="submit" variant={ui.question?.danger ? 'destructive' : 'default'}>{ui.question?.confirm ?? 'OK'}</Button>
			</div>
		</form>
	</Dialog.Content>
</Dialog.Root>

<div class="pointer-events-none fixed z-[60] flex w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-2 {ui.screen === 'task' ? 'top-3 left-1/2 -translate-x-1/2' : 'right-3 bottom-9'}" aria-live="polite">
	{#each ui.toasts as toast (toast.id)}
		<div class="card break-words shadow-lg {toast.error ? 'border-destructive/60 text-destructive' : ''}" role={toast.error ? 'alert' : 'status'}>
			{toast.text}
		</div>
	{/each}
</div>

{#if ui.waiting.length}
	<div class="progress" aria-hidden="true"></div>
{/if}
<div class="pointer-events-none fixed bottom-9 left-1/2 z-[60] -translate-x-1/2" role="status">
	{#if slow || doing}<div class="card shadow-lg">{slow ? 'Still waiting for the server…' : doing}</div>{/if}
</div>

<style>
	/* Appears only when an answer takes long enough to notice. */
	.progress {
		position: fixed;
		inset: 0 0 auto;
		z-index: 70;
		height: 2px;
		overflow: hidden;
		pointer-events: none;
		opacity: 0;
		animation: show 120ms ease-out 200ms forwards;
	}
	.progress::after {
		content: '';
		position: absolute;
		inset: 0;
		width: 30%;
		background: var(--coral);
		animation: slide 1.1s linear infinite;
	}
	@keyframes show {
		to {
			opacity: 1;
		}
	}
	@keyframes slide {
		from {
			transform: translateX(-100%);
		}
		to {
			transform: translateX(340%);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.progress::after {
			width: 100%;
			animation: none;
		}
	}
</style>
