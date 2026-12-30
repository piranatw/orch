<script lang="ts">
	import Skeleton from '$lib/components/app/Skeleton.svelte';
	import { onMount } from 'svelte';
	import { attempt } from '$lib/api';
	import { isPanel, ui } from '$lib/state.svelte';
	import Dialogs from '$lib/components/app/Dialogs.svelte';
	import FolderPicker from '$lib/components/app/FolderPicker.svelte';
	import Help from '$lib/components/app/Help.svelte';
	import Login from '$lib/components/app/Login.svelte';
	import Actions from '$lib/components/command/Actions.svelte';
	import FullView from '$lib/components/command/FullView.svelte';
	import Setup from '$lib/components/shell/Setup.svelte';
	import Workspace from '$lib/components/shell/Workspace.svelte';

	onMount(() => {
		const url = new URL(location.href);
		if (url.searchParams.get('setup') === '1') {
			ui.setupOpen = true;
			url.searchParams.delete('setup');
			const target = new URLSearchParams(url.hash.slice(1)).get('ssh');
			if (target && /^[\w][\w.@-]*$/.test(target)) {
				sessionStorage.setItem('orch.setupHint', target);
				url.hash = '';
			}
			history.replaceState(history.state, '', url);
		}
		void start();
	});

	let failed = $state(false);
	async function start() {
		failed = false;
		failed = !(await attempt(async () => (await ui.boot(), true)));
	}
</script>

{#if ui.authenticated === false}
	<Login />
{:else if ui.authenticated}
	 {#if ui.setupOpen}
		<Setup />
	{:else if isPanel(ui.screen)}
		<!-- One mounted workspace: the list keeps its place behind a task, a draft or the team editor. -->
		<Workspace />
	{:else}
		<FullView />
	{/if}

	<Actions />
	<Help />
	<FolderPicker />
{:else}
	<!-- The frame of the workspace, so nothing jumps when it arrives. -->
	<div class="ws">
		<aside><div class="brand">Orch</div>{#if !failed}<Skeleton kind="tree" label="Connecting" count={9} indent={0.625} />{/if}</aside>
		<main>
			{#if failed}
				<p class="empty">The server could not be reached. <button class="outlined" onclick={start}>Try again</button></p>
			{:else}
				<div class="body"><div class="scroll"><Skeleton label="Loading the workspace" count={6} /></div></div>
			{/if}
		</main>
	</div>
{/if}
<Dialogs />
