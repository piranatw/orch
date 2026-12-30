<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import { PROVIDERS, PROVIDER_LABEL, PROVIDER_BINARY } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { draft } from '$lib/stores/draft.svelte';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';

	const server = $derived(ui.machines.find((m) => m.id === ui.machineId));
	const ready = $derived(server?.clis?.filter((c) => c.available).length ?? 0);
	let checking = $state(false);

	async function check() {
		checking = true;
		await attempt(async () => {
			await api('POST', `/api/machines/${ui.machineId}/detect`);
			await ui.reload();
		});
		checking = false;
	}
	let asked = '';
	$effect(() => {
		if (server && !server.clis && asked !== server.id) {
			asked = server.id;
			void check();
		}
	});

	const examples = ['Explain what this project does and how to run it', 'Add a section about setup to the README', 'Find a failing test and fix it'];
	const done = $derived([ready > 0, ui.project !== null, false]);
	const number = 'flex size-7 shrink-0 items-center justify-center rounded-full border font-mono text-xs';
</script>

<div class="h-full overflow-auto">
	<div class="mx-auto flex max-w-2xl flex-col gap-4 px-6 py-8" data-testid="get-started">
		<header>
			<h1 class="text-2xl leading-8 font-semibold">{ui.project ? `What should the agents do in ${ui.project.name}?` : 'Get started'}</h1>
			<p class="hint">Three steps. You can change anything later.</p>
		</header>

		<section class="card flex gap-3">
			<span class="{number} {done[0] ? 'bg-primary text-primary-foreground border-primary' : ''}">{#if done[0]}<Check class="size-4" />{:else}1{/if}</span>
			<div class="min-w-0 flex-1">
				<h2 class="font-semibold">Set up your AI tools</h2>
				<p class="hint">You need at least one, installed on {server?.name} and signed in there once.</p>
				<ul class="mt-2 flex flex-col gap-1">
					{#each PROVIDERS as provider (provider)}
						{const cli = $derived(server?.clis?.find((c) => c.provider === provider))}
						<li class="flex flex-wrap items-center gap-2">
							<ProviderIcon {provider} />
							<span class="w-40">{PROVIDER_LABEL[provider]}</span>
							{#if !cli}<span class="hint">{checking ? 'Checking…' : 'Not checked yet'}</span>
							{:else if cli.available}<span class="flex items-center gap-1"><Check class="size-3.5" />Installed</span>
							{:else}<span class="hint">Not found. Install it, then run <code>{PROVIDER_BINARY[provider]}</code> once to sign in.</span>{/if}
						</li>
					{/each}
				</ul>
				<Button class="mt-2" size="sm" variant="outline" disabled={checking} onclick={check}>Check again</Button>
			</div>
		</section>

		<section class="card flex gap-3">
			<span class="{number} {done[1] ? 'bg-primary text-primary-foreground border-primary' : ''}">{#if done[1]}<Check class="size-4" />{:else}2{/if}</span>
			<div class="min-w-0 flex-1">
				<h2 class="font-semibold">Choose a project folder</h2>
				<p class="hint">{ui.project ? `Using ${ui.project.path}` : 'The agents only work inside the folder you choose.'}</p>
				<Button class="mt-2" size="sm" variant={ui.project ? 'outline' : 'default'} onclick={() => ui.openProject()}>{ui.project ? 'Choose another folder' : 'Choose folder'}</Button>
			</div>
		</section>

		<section class="card flex gap-3">
			<span class={number}>3</span>
			<div class="min-w-0 flex-1">
				<h2 class="font-semibold">Describe your first task</h2>
				<p class="hint">Write it as you would ask a colleague. Or start from an example:</p>
				<div class="mt-2 flex flex-col items-start gap-1">
					{#each examples as example (example)}
						<button class="link text-left disabled:opacity-50" disabled={!ui.project} onclick={() => draft.startDraft(example)}>{example}</button>
					{/each}
				</div>
				<Button class="mt-3" size="sm" disabled={!ui.project} onclick={() => draft.startDraft()}>New task</Button>
			</div>
		</section>
	</div>
</div>
