<script lang="ts">
	import { onMount } from 'svelte';
	import { Terminal } from '@xterm/xterm';
	import { FitAddon } from '@xterm/addon-fit';
	import { SearchAddon } from '@xterm/addon-search';
	import { WebLinksAddon } from '@xterm/addon-web-links';
	import '@xterm/xterm/css/xterm.css';
	import { api, attempt } from '$lib/api';
	import { scale } from '$lib/stores/scale.svelte';
	import { ui } from '$lib/stores/state.svelte';

	let { sessionId }: { sessionId: string } = $props();
	const session = $derived(ui.sessions.find((s) => s.id === sessionId));

	let element: HTMLDivElement;
	let frame: HTMLDivElement;
	let link = $state<'connecting' | 'open' | 'detached' | 'locked'>('connecting');
	let message = $state('');
	let search = $state<string | null>(null);
	let searchAddon: SearchAddon;
	let terminal: Terminal;
	let socket: WebSocket | null = null;
	let fit: FitAddon;
	let gone = false;

	const send = (data: object) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(data));
	function refit() {
		if (!element?.offsetWidth) return;
		fit.fit();
		send({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
	}

	async function connect() {
		if (!ui.terminalUnlocked && !(await ui.requestUnlock())) return void (link = 'locked');
		socket?.close();
		terminal.reset();
		link = 'connecting';
		const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
		const ws = new WebSocket(`${scheme}://${location.host}/ws/terminal?session=${sessionId}&cols=${terminal.cols}&rows=${terminal.rows}`);
		socket = ws;
		ws.onopen = () => (link = 'open');
		ws.onmessage = (event) => {
			const data = JSON.parse(event.data);
			if (data.type === 'data') terminal.write(data.data);
			else if (data.type === 'error') message = data.message;
		};
		ws.onclose = () => {
			if (!gone && socket === ws) link = 'detached';
		};
	}

	async function copy() {
		const selection = terminal.getSelection();
		if (selection) await attempt(() => navigator.clipboard.writeText(selection));
	}

	$effect(() => {
		const fontSize = Math.round(scale.rem * 0.8125);
		if (terminal && terminal.options.fontSize !== fontSize) {
			terminal.options.fontSize = fontSize;
			refit();
		}
	});

	onMount(() => {
		terminal = new Terminal({ fontSize: Math.round(scale.rem * 0.8125), cursorBlink: true, scrollback: 10_000, theme: { background: '#111112' } });
		fit = new FitAddon();
		searchAddon = new SearchAddon();
		terminal.loadAddon(fit);
		terminal.loadAddon(searchAddon);
		terminal.loadAddon(new WebLinksAddon());
		terminal.open(element);
		terminal.onData((data) => send({ type: 'input', data }));
		terminal.attachCustomKeyEventHandler((event) => {
			const mod = event.metaKey || (event.ctrlKey && event.shiftKey);
			if (event.type !== 'keydown' || !mod) return true;
			if (event.key.toLowerCase() === 'f') {
				search = search ?? '';
				event.preventDefault();
				return false;
			}
			if (event.key.toLowerCase() === 'c' && event.ctrlKey) {
				void copy();
				event.preventDefault();
				return false;
			}
			return true;
		});
		const observer = new ResizeObserver(refit);
		observer.observe(element);
		fit.fit();
		void connect();
		return () => {
			gone = true;
			observer.disconnect();
			socket?.close();
			terminal.dispose();
		};
	});

	async function terminate() {
		if (!(await ui.confirm('Terminate this session?', `The process for "${session?.name}" is stopped. Closing the tab only detaches.`, 'Terminate'))) return;
		await attempt(() => api('POST', `/api/terminals/${sessionId}/terminate`));
	}
	async function showAttach() {
		await attempt(async () => {
			const { command } = await api('GET', `/api/terminals/${sessionId}/attach-command`);
			await ui.ask({ title: 'Attach from your own terminal', value: command ?? 'tmux is not available for this session', confirm: 'Close' });
		});
	}
</script>

<div bind:this={frame} class="bg-background flex h-full min-h-0 min-w-0 flex-col">
	<div class="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-2 py-0.5">
		<span class="mono text-muted-foreground min-w-0 flex-1 truncate" title={session?.cwd}>
			<strong class="text-foreground">{session ? ui.machineName(session.machineId) : ''}</strong>
			{session?.cwd} · {link === 'open' ? (session?.status ?? '') : link}
		</span>
		{#if search !== null}
			<!-- svelte-ignore a11y_autofocus -->
			<input
				autofocus
				class="control"
				placeholder="Find"
				aria-label="Find in terminal"
				bind:value={search}
				onkeydown={(e) => {
					if (e.key === 'Enter') searchAddon[e.shiftKey ? 'findPrevious' : 'findNext'](search ?? '');
					if (e.key === 'Escape') search = null;
				}}
			/>
		{/if}
		<button class="text-muted-foreground hover:text-foreground" onclick={() => (search = search === null ? '' : null)}>Find</button>
		<button class="text-muted-foreground hover:text-foreground" onclick={copy}>Copy</button>
		<button class="text-muted-foreground hover:text-foreground" onclick={() => attempt(async () => terminal.paste(await navigator.clipboard.readText()))}>Paste</button>
		<button class="text-muted-foreground hover:text-foreground" onclick={() => frame.requestFullscreen()}>Full screen</button>
		<button class="text-muted-foreground hover:text-foreground" onclick={showAttach}>Attach…</button>
		{#if link === 'open'}
			<button class="text-muted-foreground hover:text-foreground" title="Stop viewing; the process keeps running" onclick={() => socket?.close()}>Detach</button>
		{:else}
			<button class="link" onclick={connect}>Reconnect</button>
		{/if}
		<button class="hover:bg-muted rounded px-1.5" title="Send Ctrl-C" onclick={() => attempt(() => api('POST', `/api/terminals/${sessionId}/interrupt`))}>Interrupt</button>
		<button class="text-destructive" onclick={terminate}>Terminate</button>
	</div>
	{#if message}<p class="text-destructive px-2 py-1">{message}</p>{/if}
	<div bind:this={element} class="min-h-0 flex-1 overflow-hidden p-1" data-testid="terminal"></div>
</div>
