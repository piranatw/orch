<script module lang="ts">
	/** Files waiting in each draft, so a visit to another screen (Settings, say) does not drop them. */
	const keptFiles = new Map<string, File[]>();
</script>

<script lang="ts">
	import { onDestroy, tick, untrack, type Snippet } from 'svelte';
	import ArrowUp from '@lucide/svelte/icons/arrow-up';
	import Check from '@lucide/svelte/icons/check';
	import Clock from '@lucide/svelte/icons/clock';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import KeyRound from '@lucide/svelte/icons/key-round';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Square from '@lucide/svelte/icons/square';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import X from '@lucide/svelte/icons/x';
	import { PERMISSION_LABEL, PERMISSION_MODES, type PermissionMode, type Session } from '$shared/types';
	import { api, attempt, query } from '$lib/api';
	import { SLASH_COMMANDS, skillToken, slashCommand, type QueuedMessage } from '$lib/domain/chat';
	import { PROVIDER_NAME } from '$lib/format';
	import { composing, pressedEnter } from '$lib/keys';
	import { ui, type ChatMode } from '$lib/stores/state.svelte';
	import ChatAttachments from './ChatAttachments.svelte';
	import ProviderLogin from '$lib/components/shell/ProviderLogin.svelte';

	let {
		recipient,
		name,
		draftKey,
		isLead,
		editable,
		locked,
		mode,
		supports,
		queue,
		onrevise,
		onsend,
		links,
		chatMode = 'desktop'
	}: {
		recipient: Session;
		name: string;
		draftKey: string | null;
		isLead: boolean;
		editable: boolean;
		/** Held read-only until the plan is approved. */
		locked: boolean;
		mode: PermissionMode;
		supports: (session: Session, wanted: PermissionMode) => boolean;
		queue: QueuedMessage[];
		/** A queued message was changed, or cancelled (null). */
		onrevise: (id: string, text: string | null) => void;
		/** Shows the text in the conversation until the returned function says it has been answered. */
		onsend: (text: string) => () => void;
		/** Shown beside the hint under the message box. */
		links: Snippet;
		/** Looks only. Switching keeps this component, and so the draft and attachments. */
		chatMode?: ChatMode;
	} = $props();

	// The parent remounts this for every task and agent, so each keeps its own draft.
	let text = $state(untrack(() => (draftKey && localStorage.getItem(draftKey)) || ''));
	let area = $state<HTMLTextAreaElement | null>(null);
	let caret = $state(untrack(() => text.length));
	let attachments = $state<File[]>(untrack(() => (draftKey && keptFiles.get(draftKey)) || []));
	$effect(() => {
		if (!draftKey) return;
		if (attachments.length) keptFiles.set(draftKey, [...attachments]);
		else keptFiles.delete(draftKey);
	});
	const uploaded = new WeakMap<File, string>();
	let sending = $state(false);
	let login = $state(false);
	let editing = $state<{ id: string; text: string } | null>(null);
	const FILE_SEARCH_DEBOUNCE_MS = 150;
	let skills = $state<{name:string;description:string}[] | null>(null);
	let files = $state<string[]>([]);
	let fileLoading = $state(false);
	let fileError = $state<string | null>(null);
	let fileRequestId = 0;
	let dismissed = $state<string | null>(null);
	let active = $state(0);

	const busy = $derived(['starting', 'running', 'reviewing', 'waiting_permission'].includes(recipient.status));
	const machine = $derived(ui.machines.find((m) => m.id === recipient.machineId));
	const cli = $derived(machine?.clis?.find((c) => c.provider === recipient.provider));
	// A running agent reports the exact model, which may have been chosen by its short name.
	const current = $derived((cli?.models.find((m) => m.id === recipient.model) ?? cli?.models.find((m) => m.resolved === recipient.model))?.id ?? recipient.model);
	const models = $derived.by(() => {
		const known = (cli?.models ?? []).map((m) => ({ id: m.id, label: m.label }));
		if (current && !known.some((m) => m.id === current)) known.push({ id: current, label: current });
		return [{ id: '', label: 'Default model' }, ...known];
	});

	function change(next: string, at = next.length) {
		text = next;
		caret = at;
		active = 0;
		if (!draftKey) return;
		if (next) localStorage.setItem(draftKey, next);
		else localStorage.removeItem(draftKey);
	}
	async function write(next: string, at = next.length) {
		change(next, at);
		await tick();
		area?.focus();
		area?.setSelectionRange(at, at);
	}

	/** The @path token that ends at the caret, excluding email addresses. */
	function fileToken(value: string, at: number): { start: number; query: string } | null {
		const found = value.slice(0, at).match(/(?:^|\s)@([^\s]*)$/);
		return found ? { start: at - found[1].length - 1, query: found[1] } : null;
	}
	function formatFileMention(path: string): string {
		return /[\s"\\]/.test(path) ? `@${JSON.stringify(path)}` : `@${path}`;
	}
	function pickFile(path: string) {
		if (!file) return;
		const mention = formatFileMention(path);
		const before = text.slice(0, file.start);
		const after = text.slice(caret);
		const spacer = after.startsWith(' ') ? '' : ' ';
		return write(`${before}${mention}${spacer}${after}`, file.start + mention.length + 1);
	}

	// Menu: commands, models after "/model ", skills after "$", or project files after "@".
	const modelQuery = $derived(text.match(/^\/model\s+(\S*)$/)?.[1]);
	const commandQuery = $derived(text.match(/^\/([a-z]*)$/)?.[1]);
	const token = $derived(skillToken(text, caret));
	const file = $derived(fileToken(text, caret));
	const kind = $derived(
		dismissed === text
			? null
			: modelQuery !== undefined
				? 'model'
				: commandQuery !== undefined
					? 'command'
					: token
						? 'skill'
						: file
							? 'file'
							: null
	);
	const items = $derived.by((): { id: string; label: string; hint: string; pick: () => unknown }[] => {
		if (kind === 'command')
			return SLASH_COMMANDS.filter(
				(c) => c.name.startsWith(commandQuery!) && (busy || !['interrupt', 'steer'].includes(c.name)) && (c.name !== 'plan' || (editable && !locked))
			).map((c) => ({ id: c.name, label: `/${c.name}`, hint: c.hint, pick: () => choose(c.name) }));
		if (kind === 'model') {
			const wanted = modelQuery!.toLowerCase();
			return models
				.filter((m) => `${m.id} ${m.label}`.toLowerCase().includes(wanted))
				.map((m) => ({ id: m.id || 'default', label: m.label, hint: m.id === current ? 'Current' : '', pick: () => (change(''), setModel(m.id)) }));
		}
		if (kind === 'skill')
			return (skills ?? [])
				.filter((s) => s.name.toLowerCase().includes(token!.query.toLowerCase()))
				.map(({name: s, description}) => ({
					id: s,
					label: `$${s}`,
					hint: description || 'Skill',
					pick: () => write(`${text.slice(0, token!.start)}$${s} ${text.slice(caret)}`, token!.start + s.length + 2)
				}));
		if (kind === 'file')
			return files.map((path) => ({
				id: path,
				label: path,
				hint: '',
				pick: () => pickFile(path)
			}));
		return [];
	});
	const menuOpen = $derived(Boolean(kind && (items.length || kind === 'skill' || kind === 'file')));

	const wantsSkills = $derived(kind === 'skill');
	$effect(() => {
		if (!wantsSkills || skills) return;
		const id = recipient.id;
		untrack(
			() =>
				void attempt(async () => {
					skills = await api('POST', `/api/sessions/${id}/available-skills`, {});
				})
		);
	});

	const fileQuery = $derived(kind === 'file' ? file!.query : null);
	$effect(() => {
		const q = fileQuery;
		const id = recipient.id;
		const requestId = ++fileRequestId;
		if (q === null) {
			fileLoading = false;
			fileError = null;
			files = [];
			return;
		}
		fileLoading = true;
		fileError = null;
		files = [];
		const timer = setTimeout(() => {
			void api<string[]>('GET', `/api/sessions/${id}/files${query({ q })}`)
				.then((result) => {
					if (gone || requestId !== fileRequestId) return;
					files = Array.isArray(result) ? Array.from(new Set(result)) : [];
					fileLoading = false;
					active = 0;
				})
				.catch((error) => {
					if (gone || requestId !== fileRequestId) return;
					files = [];
					fileError = error instanceof Error ? error.message : 'Could not load files';
					fileLoading = false;
				});
		}, FILE_SEARCH_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			fileRequestId++;
		};
	});

	const post = (path: string, body: unknown) =>
		attempt(async () => {
			await api('POST', `/api/sessions/${recipient.id}/${path}`, body);
			return true;
		});
	const setModel = (model: string) => post('model', { model });
	let interrupting = $state(false);
	async function interrupt() {
		interrupting = true;
		const done = await post('stop', { how: 'interrupt' });
		interrupting = false;
		return done;
	}
	let gone = false;
	onDestroy(() => (gone = true));

	async function deliver(content: string, path: 'message' | 'steer') {
		if (sending) return;
		sending = true;
		const [previous, key] = [text, draftKey];
		if (attachments.length) {
			const session = recipient.id;
			const paths = await attempt(async () => {
				const result: string[] = [];
				for (const attachment of attachments) {
					let target = uploaded.get(attachment);
					if (!target) {
						const url = `/api/sessions/${session}/attachments${query({ name: attachment.name })}`;
						target = (await api<{ path: string }>('POST', url, attachment.slice())).path;
						uploaded.set(attachment, target);
					}
					result.push(JSON.stringify(target));
				}
				return result;
			});
			if (!paths || gone) {
				sending = false;
				return;
			}
			content = [content, 'Attached files on this machine:', ...paths].filter(Boolean).join('\n');
		}
		const settled = onsend(content);
		const files = [...attachments];
		change('');
		if (key) keptFiles.delete(key);
		const sent = await post(path, { content });
		settled();
		sending = false;
		if (sent) {
			attachments = [];
			return;
		}
		// Not sent: the text goes back in front of anything typed since.
		const typed = gone ? ((key && localStorage.getItem(key)) || '') : text;
		const restored = typed ? `${previous}\n${typed}` : previous;
		if (!gone) change(restored);
		else if (key) localStorage.setItem(key, restored);
		if (key && files.length) keptFiles.set(key, [...files, ...(gone ? (keptFiles.get(key) ?? []) : [])]);
	}

	/** Runs one of the listed commands; anything else is refused, never executed. */
	async function command(wanted: string, rest: string) {
		switch (wanted) {
			case 'model':
				if (!rest) return write('/model ');
				if (rest !== 'default' && cli?.modelsListed && !models.some((m) => m.id === rest)) return ui.notify(`Unknown model: ${rest}`, true);
				if (await setModel(rest === 'default' ? '' : rest)) change('');
				return;
			case 'login':
			case 'status':
				change('');
				login = true;
				return;
			case 'skills':
				return write('$');
			case 'plan':
				if (!editable || locked) return ui.notify('This agent’s mode cannot be changed now', true);
				if (await post('permission', { permission: 'plan' })) change(rest);
				return;
			case 'interrupt':
				if (await interrupt()) change('');
				return;
			case 'steer':
			case 'queue':
				if (!rest) return write(`/${wanted} `);
				return deliver(rest, wanted === 'steer' && busy ? 'steer' : 'message');
			default:
				ui.notify(`/${wanted} is not a supported command`, true);
		}
	}
	const choose = (wanted: string) => (wanted === 'steer' || wanted === 'queue' ? write(`/${wanted} `) : command(wanted, ''));

	function submit(path: 'message' | 'steer' = busy ? 'steer' : 'message') {
		const value = text.trim();
		if (sending || (!value && !attachments.length)) return;
		const found = slashCommand(value);
		void (found ? command(found.name, found.rest) : deliver(value, path));
	}

	function onkeydown(event: KeyboardEvent) {
		if (composing(event)) return;
		if (kind) {
			if (kind === 'file' && fileLoading && pressedEnter(event)) {
				event.preventDefault();
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				dismissed = text;
				return;
			}
			if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
				event.preventDefault();
				active = (active + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
				return;
			}
			if (items[active] && (pressedEnter(event) || (event.key === 'Tab' && !event.shiftKey))) {
				event.preventDefault();
				void items[active].pick();
				return;
			}
		}
		if (!pressedEnter(event)) return;
		event.preventDefault();
		submit();
	}

	async function revise(message: QueuedMessage, content: string | null) {
		const done = await attempt(async () => {
			await api('POST', `/api/sessions/${message.sessionId}/queue`, content === null ? { id: message.id, cancel: true } : { id: message.id, content });
			return true;
		});
		if (!done) return;
		editing = null;
		onrevise(message.id, content);
	}
</script>

{#if queue.length}
	<ul class="queue" aria-label="Queued for the next turn">
		{#each queue as message (message.id)}
			<li>
				{#if editing?.id === message.id}
					<textarea
						aria-label="Edit queued text"
						bind:value={editing.text}
						onkeydown={(e) => e.key === 'Escape' && (e.preventDefault(), (editing = null))}
					></textarea>
					<button type="button" disabled={!editing.text.trim()} class="icon" aria-label="Save" title="Save" onclick={() => revise(message, editing!.text.trim())}><Check /></button>
					<button type="button" class="icon" aria-label="Discard" title="Discard" onclick={() => (editing = null)}><X /></button>
				{:else}
					<Clock />
					<span title={message.text}>{message.text}</span>
					<button type="button" class="icon" aria-label="Edit" title="Edit" onclick={() => (editing = { id: message.id, text: message.text })}><Pencil /></button>
					<button type="button" class="icon" aria-label="Remove" title="Remove" onclick={() => revise(message, null)}><Trash2 /></button>
				{/if}
			</li>
		{/each}
	</ul>
{/if}

<form
	class="compose"
	onsubmit={(e) => {
		e.preventDefault();
		submit();
	}}
>
	{#if menuOpen}
		<div class="palette" id="composer-menu" role="listbox" aria-label="Suggestions">
			{#each items as item, i (item.id)}
				<button
					type="button"
					role="option"
					id="composer-option-{i}"
					aria-selected={i === active}
					class={{ active: i === active }}
					onmousedown={(e) => e.preventDefault()}
					onclick={() => item.pick()}
					{@attach (node) => {
						if (i === active) node.scrollIntoView({ block: 'nearest' });
					}}
				>
					<span title={item.label}>{item.label}</span>{#if item.hint}<small>{item.hint}</small>{/if}
				</button>
			{:else}
				<small>
					{#if kind === 'file'}
						{fileLoading ? 'Loading files…' : fileError ?? 'No matching files'}
					{:else}
						{skills ? 'No matching skill for this agent' : 'Loading skills…'}
					{/if}
				</small>
			{/each}
		</div>
	{/if}

	<div class="prompt">
		{#if chatMode === 'terminal'}<span class="sign" aria-hidden="true">❯</span>{/if}
		<textarea
			bind:this={area}
			readonly={sending && attachments.length > 0}
			aria-label="Message"
			aria-controls={menuOpen ? 'composer-menu' : undefined}
			aria-activedescendant={menuOpen && items[active] ? `composer-option-${active}` : undefined}
			placeholder="Message {name}… (/ commands, $ skills, @ files)"
			value={text}
			oninput={(e) => {
				dismissed = null;
				change(e.currentTarget.value, e.currentTarget.selectionStart);
			}}
			onselectionchange={(e) => (caret = e.currentTarget.selectionStart)}
			{onkeydown}
		></textarea>
	</div>

	<div class="controls">
		<div class="settings">
			<select aria-label="Chat provider" title="Provider" disabled={busy || queue.length > 0} value={recipient.provider}
				onchange={async (event) => {
					const provider = event.currentTarget.value;
					event.currentTarget.value = recipient.provider;
					if (await ui.confirm('Switch provider?', 'The new provider receives this task and future messages. Chat history stays visible in Orch. The new CLI starts a fresh conversation with its default model.', 'Switch provider')) {
						await post('provider', { provider, confirm: true });
					}
				}}>
				{#each machine?.clis ?? [] as item (item.provider)}
					<option value={item.provider} disabled={!item.available}>{PROVIDER_NAME[item.provider]}</option>
				{/each}
			</select>
			<select
				aria-label="Model"
				title="Model"
				value={current}
				onchange={async (e) => {
					const select = e.currentTarget;
					if (!(await setModel(select.value))) select.value = current;
				}}
			>
				{#each models as model (model.id)}<option value={model.id}>{model.label}</option>{/each}
			</select>
			{#if editable}
				<select
					aria-label="Lead mode"
					title="Lead mode"
					value={mode}
					disabled={locked}
					onchange={async (e) => {
						const select = e.currentTarget;
						if (!(await post('permission', { permission: select.value }))) select.value = mode;
					}}
				>
					{#each PERMISSION_MODES as option (option)}
						<option value={option} disabled={!supports(recipient, option)}>
							{PERMISSION_LABEL[option]}{!supports(recipient, option) ? ' (not supported)' : ''}
						</option>
					{/each}
				</select>
			{:else}
				<span class="fixed-mode" title="Only the lead’s mode can be changed">{PERMISSION_LABEL[mode]}</span>
			{/if}
			<button type="button" class="icon" aria-label="Provider sign-in and status" title="Sign-in and status · {ui.machineName(recipient.machineId)}" onclick={() => (login = true)}><KeyRound /></button>
		</div>
		<ChatAttachments bind:files={attachments} disabled={sending} />
		<div class="send">
			{#if busy}
				<button type="button" class="icon" aria-label="Interrupt" title="Interrupt" disabled={interrupting} onclick={interrupt}>{#if interrupting}<LoaderCircle class="spin" />{:else}<Square />{/if}</button>
				<button type="button" class="icon" aria-label="Queue" title="Queue for the next turn" disabled={(!text.trim() && !attachments.length) || sending} onclick={() => submit('message')}><Clock /></button>
			{/if}
			<button type="submit" class="icon primary" aria-label={busy ? 'Steer' : 'Send'} title={busy ? 'Steer the current turn (Enter)' : 'Send (Enter)'} disabled={(!text.trim() && !attachments.length) || sending}>{#if sending}<LoaderCircle class="spin" />{:else}<ArrowUp />{/if}</button>
		</div>
	</div>
</form>
<div class="below">
	<small>
		{sending
			? 'Sending…'
			: locked
			? 'Locked until the plan is approved. Messages are delivered afterwards.'
			: busy
				? 'Enter steers now, Queue waits for the next turn'
				: 'Private to this agent'}
	</small>
	{@render links()}
</div>

{#if login && recipient.provider !== 'shell'}
	<ProviderLogin machineId={recipient.machineId} provider={recipient.provider} onclose={() => (login = false)} />
{/if}

<style>
	/* Only the terminal look gives the prompt a box of its own. */
	.prompt { display: contents; }
	.controls,
	.settings,
	.send {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		min-width: 0;
	}
	.controls {
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 0.5rem;
	}
	.settings { flex: 1; }
	.send {
		flex: none;
	}
	/* Settings read as text until you point at them. */
	.settings select {
		field-sizing: content;
		flex: 0 1 auto;
		min-width: 3.5rem;
		max-width: 12rem;
		height: 2rem;
		padding: 0 0.5rem;
		border-color: transparent;
		background: none;
		color: var(--muted);
		font-size: 0.75rem;
		text-overflow: ellipsis;
		transition: background-color 140ms ease-out, color 140ms ease-out;
	}
	/* The model and mode give way first. */
	.settings select:first-child {
		flex-shrink: 0;
	}
	.settings select:hover:not(:disabled),
	.settings select:focus-visible {
		background: #2f3036;
		color: inherit;
	}
	.settings option {
		background: #24252a;
		color: #ececef;
	}
	.fixed-mode {
		padding: 0 0.5rem;
		color: var(--muted);
		font-size: 0.75rem;
	}
	.palette {
		display: flex;
		flex-direction: column;
		max-height: min(12rem, 30dvh);
		overflow: auto;
		margin-bottom: 0.5rem;
		padding-bottom: 0.5rem;
		border-bottom: 1px solid #36373d;
	}
	.palette button {
		flex: none;
		justify-content: space-between;
		gap: 0.5rem;
		text-align: left;
		font-size: 0.75rem;
	}
	.palette button span {
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.queue {
		list-style: none;
		margin: 0 0 0.5rem;
		padding: 0;
		max-height: 7rem;
		overflow: auto;
	}
	.queue li {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		padding-left: 0.25rem;
		color: var(--muted);
		font-size: 0.75rem;
	}
	.queue span,
	.queue textarea {
		flex: 1;
		min-width: 0;
		margin-left: 0.25rem;
		color: #ececef;
	}
	.queue span {
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	@media (max-width: 47.5rem), (max-height: 31rem) and (pointer: coarse) {
		.controls {
			flex-wrap: wrap;
			gap: 0;
		}
		/* Three settings share the first line; sign-in and the send buttons the second. */
		.settings {
			display: contents;
		}
		.settings :is(select, .fixed-mode) {
			flex: 1 1 30%;
			min-width: 0;
			max-width: none;
			padding-inline: 0.375rem;
		}
		.settings select {
			height: 2.75rem;
		}
		.send {
			margin-left: auto;
		}
		.palette button {
			min-height: 2.75rem;
		}
		.palette {
			max-height: min(12rem, 26dvh);
			overscroll-behavior: contain;
		}
		.palette small {
			min-width: 0;
			overflow: hidden;
			white-space: nowrap;
			text-overflow: ellipsis;
		}
		.queue {
			max-height: min(9rem, 22dvh);
			overscroll-behavior: contain;
		}
		.queue li {
			flex-wrap: wrap;
		}
		.queue textarea {
			flex-basis: 100%;
		}
	}
</style>
