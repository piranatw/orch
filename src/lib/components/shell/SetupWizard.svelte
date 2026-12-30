<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import { PERMISSION_LABEL, PERMISSION_MODES, PROVIDERS, PROVIDER_BINARY, PROVIDER_LABEL, type PermissionMode, type Project, type Provider } from '$shared/types';
	import { api } from '$lib/api';
	import { ui, type FolderPick } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import ProviderIcon from '$lib/components/common/ProviderIcon.svelte';
	import Notifications from '$lib/components/pages/NotificationSettings.svelte';
	import ProviderLogin from './ProviderLogin.svelte';

	const STEPS = ['Machine', 'Tools', 'Defaults', 'Project'];
	const SSH_TARGET = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

	// Personal settings live in this browser. Nothing is written until the user changes it.
	function read(key: string) {
		try {
			return localStorage.getItem(key) ?? '';
		} catch {
			return '';
		}
	}
	function write(key: string, value: string) {
		try {
			if (value) localStorage.setItem(key, value);
			else localStorage.removeItem(key);
		} catch {
			failure = 'This browser would not save the setting (private browsing?).';
		}
	}

	let step = $state(0);
	let busy = $state('');
	let failure = $state('');
	let copied = $state(false);
	let login = $state<{ machineId: string; provider: Provider } | null>(null);

	let sshTarget = $state(read('orch.sshTarget') || sessionStorage.getItem('orch.setupHint') || '');
	sessionStorage.removeItem('orch.setupHint');
	let workspace = $state(read('orch.workspace'));
	let lead = $state(read('orch.lead'));
	let mode = $state(read('orch.mode'));

	let parent = $state<FolderPick | null>(null);
	let name = $state('');
	let url = $state('');

	const machine = $derived(ui.machine);
	const installed = $derived(machine?.clis?.filter((c) => c.available) ?? []);
	const leadCli = $derived(installed.find((c) => c.provider === lead));
	const project = $derived(ui.project && ui.project.machineId === ui.machineId ? ui.project : null);
	const here = $derived(ui.projects.filter((p) => p.machineId === ui.machineId));
	const sshValid = $derived(!sshTarget.trim() || SSH_TARGET.test(sshTarget.trim()));
	const nameValid = $derived(/^[^/\\-][^/\\]*$/.test(name.trim()) && !['.', '..'].includes(name.trim()));

	const status = $derived([
		{ done: machine?.status === 'connected', text: machine?.status === 'connected' ? 'Connected' : 'Not verified' },
		{ done: installed.length > 0, text: !machine?.clis ? 'Not checked' : `${installed.length} installed` },
		{ done: Boolean(workspace || lead || mode), text: workspace || lead || mode ? 'Saved' : 'Using defaults' },
		{ done: project !== null, text: project?.name ?? 'None chosen' }
	]);

	const supportsAuto = (provider: string) => Boolean(installed.find((c) => c.provider === provider)?.capabilities.permissionModes?.includes('auto'));
	const supports = (wanted: PermissionMode) => wanted !== 'auto' || supportsAuto(lead);

	async function run(label: string, action: () => Promise<unknown>) {
		if (busy) return;
		busy = label;
		failure = '';
		try {
			await action();
		} catch (error) {
			failure = (error as Error).message;
		} finally {
			busy = '';
		}
	}

	// Reload after a failure too, so the recorded status is the current one.
	const probe = (action: 'test' | 'detect') =>
		run(action, () => api('POST', `/api/machines/${ui.machineId}/${action}`).finally(() => ui.reload()));

	function chooseMachine(id: string) {
		failure = '';
		login = null;
		parent = null;
		ui.selectMachine(id);
	}

	function chooseLead(value: string) {
		lead = value;
		write('orch.lead', value);
		if (mode === 'auto' && !supportsAuto(value)) chooseMode('edit');
	}
	function chooseMode(value: string) {
		mode = value;
		write('orch.mode', value);
	}
	function saveSshTarget() {
		sshTarget = sshTarget.trim();
		if (sshValid) write('orch.sshTarget', sshTarget);
	}

	async function copy() {
		try {
			await navigator.clipboard.writeText('npm run setup');
			copied = true;
		} catch {
			failure = 'Copying is not available here. Select the command and copy it by hand.';
		}
	}

	async function chooseParent() {
		parent = (await ui.pickFolder(ui.machineId)) ?? parent;
	}

	async function create(event: SubmitEvent) {
		event.preventDefault();
		if (!parent || !nameValid) return;
		const { machineId, path: folder } = parent;
		await run('create', async () => {
			const { path } = await api<{ path: string }>('POST', '/api/projects/prepare', {
				machineId,
				parent: folder,
				name: name.trim(),
				url: url.trim() || undefined
			});
			try {
				await api('POST', '/api/workspaces', { machineId, path });
				const made = await api<Project>('POST', '/api/projects', { machineId, path });
				await ui.reload();
				ui.version.project++;
				ui.show(made.id);
				name = url = '';
			} catch (error) {
				throw new Error(`The folder is ready at ${path}, but adding it failed: ${(error as Error).message}. Use “Open existing folder” to add it.`);
			}
		});
	}

	function leave(projectId?: string) {
		ui.setupOpen = false;
		if (projectId) ui.show(projectId);
		else ui.home();
	}
	function manageMachines() {
		leave();
		ui.open('machines');
	}
	function go(to: number) {
		if (step === 0 && machine?.kind === 'local') saveSshTarget();
		failure = '';
		step = to;
	}
</script>

<div class="setup" data-testid="setup">
	<div class="page">
		<header class="top">
			<div>
				<h1>Set up Orch</h1>
				<p class="hint">These are your personal settings. You can change them later.</p>
			</div>
			<Button size="sm" variant="ghost" onclick={() => leave()}>Skip setup</Button>
		</header>

		<nav aria-label="Setup steps">
			<ol>
				{#each STEPS as title, i (title)}
					<li>
						<button type="button" class={{current: step === i, done: status[i].done}} aria-current={step === i ? 'step' : undefined} onclick={() => go(i)}>
							<span class="dot">{#if status[i].done}<Check size={14} />{:else}{i + 1}{/if}</span>
							<span class="label"><strong>{title}</strong><small>{status[i].text}</small></span>
						</button>
					</li>
				{/each}
			</ol>
		</nav>

		{#if failure}<p class="error" role="alert">{failure}</p>{/if}

		{#if step === 0}
			<section class="card">
				<h2>Choose your development machine</h2>
				<p class="hint">Code, AI tools and terminals run on this machine.</p>
				<div class="choices">
					{#each ui.machines as item (item.id)}
						<label class="choice">
							<input type="radio" name="machine" checked={item.id === ui.machineId} disabled={Boolean(busy)} onchange={() => chooseMachine(item.id)} />
							<span><strong>{item.name}</strong><small>{item.kind === 'local' ? 'Runs the Orch server' : (item.host ?? item.sshAlias ?? 'SSH')} · {item.status}</small></span>
						</label>
					{:else}
						<p class="hint">{ui.lastSync ? 'No machines yet. Check the server connection below.' : 'Connecting to the server…'}</p>
					{/each}
				</div>
				<div class="row">
					<Button size="sm" disabled={!machine || Boolean(busy)} onclick={() => probe('test')}>{busy === 'test' ? 'Verifying…' : 'Verify connection'}</Button>
					<Button size="sm" variant="outline" onclick={manageMachines}>Add or manage machines</Button>
				</div>
				{#if machine?.statusDetail}<p class="hint wrap">{machine.statusDetail}</p>{/if}

				{#if machine?.kind === 'local'}
					<label class="field">
						<span>SSH alias for this server, from the device you are using (optional)</span>
						<input class="control mono" bind:value={sshTarget} onchange={saveSshTarget} placeholder="user@host" autocapitalize="off" spellcheck="false" aria-invalid={!sshValid} />
						<small class={{bad: !sshValid}}>{sshValid ? 'Saved in this browser only.' : 'Use host or user@host: letters, numbers, dots, dashes and underscores.'}</small>
					</label>
				{/if}
			</section>

			<section class="card">
				<h2>Reaching Orch from somewhere else?</h2>
				<p class="hint">Run the launcher in the Orch folder on the computer you use to connect. It guides you through local, Tailscale, SSH or VPN access.</p>
				<div class="row">
					<code>npm run setup</code>
					<Button size="sm" variant="outline" onclick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
				</div>
			</section>
		{:else if step === 1}
			<section class="card">
				<h2>AI tools on {machine?.name ?? 'this machine'}</h2>
				<p class="hint">You need at least one installed and signed in.</p>
				<ul class="tools">
					{#each PROVIDERS as provider (provider)}
						{const cli = $derived(machine?.clis?.find((c) => c.provider === provider))}
						<li>
							<ProviderIcon {provider} />
							<span class="grow">
								<strong>{PROVIDER_LABEL[provider]}</strong>
								<small>
									{#if !cli}Not checked yet
									{:else if cli.available}Installed{cli.version ? ` · ${cli.version}` : ''}
									{:else}Not found. Install the <code>{PROVIDER_BINARY[provider]}</code> CLI, then check again.{/if}
								</small>
							</span>
							{#if machine && cli?.available}
								<Button size="sm" variant="outline" onclick={() => (login = { machineId: machine.id, provider })}>Sign in / status</Button>
							{/if}
						</li>
					{/each}
				</ul>
				<div class="row">
					<Button size="sm" disabled={!machine || Boolean(busy)} onclick={() => probe('detect')}>{busy === 'detect' ? 'Checking…' : machine?.clis ? 'Check again' : 'Find AI tools'}</Button>
				</div>
			</section>
		{:else if step === 2}
			<section class="card">
				<h2>Where agents work</h2>
				<div class="choices">
					{#each [['worktree', 'Isolated worktree', 'Each task gets its own copy, so your checkout stays untouched.'], ['shared', 'Shared folder', 'Agents edit the project folder directly.']] as [value, title, text] (value)}
						<label class="choice">
							<input type="radio" name="workspace" {value} checked={(workspace || 'worktree') === value} onchange={() => write('orch.workspace', (workspace = value))} />
							<span><strong>{title}</strong><small>{text}</small></span>
						</label>
					{/each}
				</div>
			</section>

			<section class="card">
				<h2>Default leader and mode</h2>
				<label class="field">
					<span>Leader</span>
					<select class="control" value={lead} onchange={(e) => chooseLead(e.currentTarget.value)}>
						<option value="">No preference</option>
						{#each installed as cli (cli.provider)}<option value={cli.provider}>{PROVIDER_LABEL[cli.provider]}</option>{/each}
						{#if lead && !leadCli}<option value={lead} disabled>{PROVIDER_LABEL[lead as Provider] ?? lead} (not available here)</option>{/if}
					</select>
					{#if !installed.length}<small>Find AI tools in the Tools step to choose a leader.</small>{/if}
				</label>
				<label class="field">
					<span>Permission mode</span>
					<select class="control" value={mode} onchange={(e) => chooseMode(e.currentTarget.value)}>
						<option value="">No preference</option>
						{#each PERMISSION_MODES as option (option)}
							<option value={option} disabled={!supports(option)}>{PERMISSION_LABEL[option]}{supports(option) ? '' : ' (needs a leader that supports it)'}</option>
						{/each}
					</select>
					{#if mode === 'auto' && !supports('auto')}<small class="bad">The leader on this machine does not support Auto. Choose another mode or leader.</small>{/if}
				</label>
			</section>
			<Notifications />
		{:else}
			<section class="card">
				<h2>Open a project on {machine?.name ?? 'this machine'}</h2>
				{#if project}<p class="ready" role="status"><Check size={16} /><span class="wrap">{project.name} · {project.path}</span></p>{/if}
				<div class="row">
					{#if here.length > 1}
						<select class="control" aria-label="Open projects" value={project?.id ?? ''} onchange={(e) => ui.show(e.currentTarget.value)}>
							{#each here as item (item.id)}<option value={item.id}>{item.name}</option>{/each}
						</select>
					{/if}
					<Button size="sm" variant="outline" disabled={!machine || Boolean(busy)} onclick={() => ui.openProject(ui.machineId)}>Open existing folder</Button>
				</div>
			</section>

			<form class="card" onsubmit={create}>
				<h2>Or create or clone one</h2>
				<div class="row">
					<Button type="button" size="sm" variant="outline" disabled={!machine || Boolean(busy)} onclick={chooseParent}>Choose parent folder</Button>
					<span class="hint wrap">{parent ? `${ui.machineName(parent.machineId)} · ${parent.path}` : 'No folder chosen'}</span>
				</div>
				<label class="field">
					<span>Folder name</span>
					<input class="control" bind:value={name} placeholder="my-project" autocapitalize="off" spellcheck="false" aria-invalid={Boolean(name) && !nameValid} />
					{#if name && !nameValid}<small class="bad">Use a single folder name without slashes that does not start with a dash.</small>{/if}
				</label>
				<label class="field">
					<span>Repository URL (leave empty to create a new project)</span>
					<input class="control mono" bind:value={url} placeholder="https://… or git@host:owner/repo.git" autocapitalize="off" spellcheck="false" />
				</label>
				<div class="row">
					<Button type="submit" size="sm" disabled={!parent || !nameValid || Boolean(busy)}>
						{busy === 'create' ? (url.trim() ? 'Cloning…' : 'Creating…') : url.trim() ? 'Clone project' : 'Create project'}
					</Button>
				</div>
			</form>
		{/if}

		<footer>
			<Button variant="ghost" disabled={step === 0} onclick={() => go(step - 1)}>Back</Button>
			{#if step < STEPS.length - 1}
				<Button variant={status[step].done ? 'default' : 'outline'} onclick={() => go(step + 1)}>{status[step].done ? 'Next' : 'Skip this step'}</Button>
			{:else}
				<Button disabled={!project || Boolean(busy)} onclick={() => leave(project?.id)}>Continue into project</Button>
			{/if}
		</footer>

		<details>
			<summary>Diagnostics</summary>
			<dl>
				<dt>Orch server</dt>
				<dd>{ui.connected ? 'Live updates connected' : 'Reconnecting'}{ui.lastSync ? ` · synced ${new Date(ui.lastSync).toLocaleTimeString()}` : ''}</dd>
				<dt>Machine</dt>
				<dd>{machine ? `${machine.name} · ${machine.kind} · ${machine.status}` : 'None selected'}</dd>
				{#if machine?.statusDetail}<dt>Detail</dt><dd>{machine.statusDetail}</dd>{/if}
				{#each machine?.clis ?? [] as cli (cli.provider)}
					<dt>{PROVIDER_LABEL[cli.provider]}</dt>
					<dd>{cli.error ?? cli.path ?? 'Not found'}{cli.capabilities.notes.length ? ` · ${cli.capabilities.notes.join(' ')}` : ''}</dd>
				{/each}
			</dl>
		</details>
	</div>
</div>

{#if login}
	<ProviderLogin
		machineId={login.machineId}
		provider={login.provider}
		onclose={() => {
			login = null;
			void probe('detect');
		}}
	/>
{/if}

<style>
	.setup {
		height: 100dvh;
		overflow: auto;
		background: var(--background);
		color: var(--foreground);
		font-size: 0.8125rem;
	}
	.page {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		max-width: 44rem;
		margin: 0 auto;
		padding: 2rem 1.5rem;
	}
	.top,
	footer {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
	}
	h1 {
		font-size: 1.5rem;
		line-height: 2rem;
		font-weight: 600;
	}
	h2 {
		font-size: 0.9375rem;
		font-weight: 600;
	}
	ol {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 0.5rem;
	}
	nav button {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		width: 100%;
		padding: 0.5rem 0;
		border-top: 2px solid var(--border);
		text-align: left;
	}
	nav button.current {
		border-color: var(--primary);
	}
	.dot {
		display: grid;
		place-items: center;
		flex: none;
		width: 1.5rem;
		height: 1.5rem;
		border: 1px solid var(--input);
		border-radius: 50%;
		font-family: var(--font-mono);
		font-size: 0.75rem;
	}
	.done .dot {
		border-color: var(--added);
		color: var(--added);
	}
	.label,
	.choice span,
	.grow {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.label small {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	small {
		color: var(--muted-foreground);
		font-size: 0.75rem;
	}
	.card,
	.choices,
	.field,
	.tools {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.field,
	.choices {
		gap: 0.375rem;
	}
	.choice {
		display: flex;
		align-items: flex-start;
		gap: 0.625rem;
		padding: 0.625rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		cursor: pointer;
	}
	.choice:has(input:checked) {
		border-color: var(--primary);
		background: var(--muted);
	}
	.choice input {
		margin-top: 0.2rem;
		accent-color: var(--primary);
	}
	.row,
	.tools li,
	.ready {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}
	.grow {
		flex: 1;
	}
	.ready {
		flex-wrap: nowrap;
		color: var(--added);
	}
	code {
		padding: 0.25rem 0.5rem;
		border-radius: var(--radius);
		background: var(--background);
		font-family: var(--font-mono);
	}
	.wrap,
	dd {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.bad,
	.error {
		color: var(--destructive);
	}
	.error {
		overflow-wrap: anywhere;
	}
	summary {
		cursor: pointer;
		color: var(--muted-foreground);
	}
	dl {
		display: grid;
		grid-template-columns: max-content minmax(0, 1fr);
		gap: 0.25rem 1rem;
		margin-top: 0.5rem;
	}
	dt {
		color: var(--muted-foreground);
	}
	@media (max-width: 34rem) {
		.page {
			padding: 1rem;
		}
		ol {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
