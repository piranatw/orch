<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import Columns2 from '@lucide/svelte/icons/columns-2';
	import Rows2 from '@lucide/svelte/icons/rows-2';
	import Plus from '@lucide/svelte/icons/plus';
	import SquareTerminal from '@lucide/svelte/icons/square-terminal';
	import { PROVIDERS, PROVIDER_LABEL, type Provider } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';
	import Terminal from './Terminal.svelte';

	let split = $state<'none' | 'columns' | 'rows'>('none');
	let second = $state<string | null>(null);
	let ratio = $state(50);
	let area: HTMLDivElement;
	let kind = $state<Provider | 'shell'>('shell');

	const tabs = $derived(ui.terminalIds.flatMap((id) => ui.sessions.find((s) => s.id === id) ?? []));
	const first = $derived(tabs.find((s) => s.id === ui.sessionId) ?? tabs.at(-1));
	const other = $derived(tabs.find((s) => s.id === second && s.id !== first?.id) ?? tabs.find((s) => s.id !== first?.id));
	// Live interactive sessions that have no tab, e.g. after a page refresh.
	const hidden = $derived(ui.sessions.filter((s) => s.mode === 'interactive' && !ui.terminalIds.includes(s.id) && ['running', 'starting', 'disconnected'].includes(s.status)));

	function show(id: string) {
		if (!ui.terminalIds.includes(id)) ui.terminalIds.push(id);
		ui.sessionId = id;
	}

	async function create() {
		const project = ui.project?.machineId === ui.machineId ? ui.project : null;
		const cwd = project?.path ?? ui.machine?.defaultCwd;
		if (!cwd) return;
		const name = await ui.ask({ title: `New ${kind === 'shell' ? 'shell' : PROVIDER_LABEL[kind]} session in ${cwd}`, value: '', message: 'Session name (optional)', confirm: 'Start' });
		if (name === null) return;
		await attempt(async () => {
			const session = await api('POST', '/api/terminals', { machineId: ui.machineId, cwd, name, provider: kind, projectId: project?.id });
			await ui.reload();
			show(session.id);
		});
	}

	async function rename(id: string, current: string) {
		const name = await ui.ask({ title: 'Rename session', value: current, confirm: 'Rename' });
		if (name) await attempt(() => api('PUT', `/api/sessions/${id}/name`, { name }));
	}

	function dragDivider(event: PointerEvent) {
		const target = event.currentTarget as HTMLElement;
		target.setPointerCapture(event.pointerId);
		const move = (e: PointerEvent) => {
			const box = area.getBoundingClientRect();
			const value = split === 'columns' ? (e.clientX - box.left) / box.width : (e.clientY - box.top) / box.height;
			ratio = Math.min(85, Math.max(15, value * 100));
		};
		target.addEventListener('pointermove', move);
		target.addEventListener('pointerup', () => target.removeEventListener('pointermove', move), { once: true });
	}

	function keys(event: KeyboardEvent) {
		// Alt+1…9 switches terminal tabs.
		const index = event.altKey && /^Digit[1-9]$/.test(event.code) ? Number(event.code.slice(5)) - 1 : -1;
		if (tabs[index]) show(tabs[index].id);
	}
</script>

<svelte:window onkeydown={keys} />

<div class="flex h-full flex-col">
	<div class="border-border flex shrink-0 items-center gap-1 overflow-x-auto border-b pr-2">
		<div class="flex" role="tablist" aria-label="Terminal sessions">
			{#each tabs as session (session.id)}
				<div class="border-border flex items-center gap-1 border-r px-2 {first?.id === session.id ? 'bg-accent' : ''}">
					<button role="tab" aria-selected={first?.id === session.id} class="flex items-center gap-1 py-1 whitespace-nowrap" onclick={() => show(session.id)} ondblclick={() => rename(session.id, session.name)} title="Double-click to rename">
						<ProviderIcon provider={session.provider} />{session.name}
					</button>
					<button class="text-muted-foreground hover:text-foreground" aria-label="Close tab (the session keeps running)" title="Close tab; the session keeps running" onclick={() => (ui.terminalIds = ui.terminalIds.filter((i) => i !== session.id))}><X class="size-3" /></button>
				</div>
			{/each}
		</div>
		<select class="control ml-1" bind:value={kind} aria-label="New session type">
			<option value="shell">Shell</option>
			{#each PROVIDERS as provider (provider)}<option value={provider}>{PROVIDER_LABEL[provider]}</option>{/each}
		</select>
		<button class="row w-auto" onclick={create}><Plus class="size-3.5" /> New terminal</button>
		{#if hidden.length}
			<select class="control" aria-label="Reopen a running session" onchange={(e) => (e.currentTarget.value && show(e.currentTarget.value), (e.currentTarget.value = ''))}>
				<option value="">Running sessions ({hidden.length})</option>
				{#each hidden as session (session.id)}<option value={session.id}>{session.name} · {ui.machineName(session.machineId)}</option>{/each}
			</select>
		{/if}
		<span class="flex-1"></span>
		<button class="p-1 {split === 'columns' ? 'text-foreground' : 'text-muted-foreground'}" aria-label="Split side by side" aria-pressed={split === 'columns'} onclick={() => (split = split === 'columns' ? 'none' : 'columns')}><Columns2 class="size-4" /></button>
		<button class="p-1 {split === 'rows' ? 'text-foreground' : 'text-muted-foreground'}" aria-label="Split top and bottom" aria-pressed={split === 'rows'} onclick={() => (split = split === 'rows' ? 'none' : 'rows')}><Rows2 class="size-4" /></button>
	</div>
	<div bind:this={area} class="flex min-h-0 flex-1 {split === 'rows' ? 'flex-col' : 'flex-row'}">
		{#if first}
			<div class="min-h-0 min-w-0" style={split !== 'none' && other ? `flex:0 0 ${ratio}%` : 'flex:1'}>
				{#key first.id}<Terminal sessionId={first.id} />{/key}
			</div>
			{#if split !== 'none' && other}
				<div class="bg-border shrink-0 {split === 'columns' ? 'w-1 cursor-col-resize' : 'h-1 cursor-row-resize'}" role="separator" aria-label="Resize split" onpointerdown={dragDivider}></div>
				<div class="flex min-h-0 min-w-0 flex-1 flex-col">
					<select class="control shrink-0" aria-label="Session in second pane" value={other.id} onchange={(e) => (second = e.currentTarget.value)}>
						{#each tabs.filter((s) => s.id !== first.id) as session (session.id)}<option value={session.id}>{session.name}</option>{/each}
					</select>
					<div class="min-h-0 flex-1">{#key other.id}<Terminal sessionId={other.id} />{/key}</div>
				</div>
			{/if}
		{:else}
			<div class="m-auto max-w-md p-6">
				<EmptyState icon={SquareTerminal} title="No terminal open" text="A terminal lets you type to a shell or one of the AI tools yourself. Pick a type above, then select New terminal." />
			</div>
		{/if}
	</div>
</div>
