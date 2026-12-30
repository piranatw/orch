<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Unplug from '@lucide/svelte/icons/unplug';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import { PROVIDERS, PROVIDER_LABEL, type Machine } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { dateTime } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';

	const blank = () => ({ id: '', name: '', kind: 'ssh' as 'local' | 'ssh', role: 'remote' as Machine['role'], sshAlias: '', host: '', port: '', username: '', identityFile: '', defaultCwd: '', roots: '', codex: '', antigravity: '', claude: '' });
	let form = $state<ReturnType<typeof blank> | null>(null);
	let aliases = $state<{ alias: string; host: string; port: number; username: string }[]>([]);
	let busy = $state<Record<string, string>>({});

	function edit(machine?: Machine) {
		form = machine
			? {
					id: machine.id, name: machine.name, kind: machine.kind, role: machine.role,
					sshAlias: machine.sshAlias ?? '', host: machine.host ?? '', port: machine.port ? String(machine.port) : '',
					username: machine.username ?? '', identityFile: machine.identityFile ?? '', defaultCwd: machine.defaultCwd,
					roots: machine.roots.join('\n'), codex: machine.cliPaths.codex ?? '', antigravity: machine.cliPaths.antigravity ?? '', claude: machine.cliPaths.claude ?? ''
				}
			: blank();
		void attempt(async () => (aliases = await api('GET', '/api/machines/aliases')));
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		const f = form!;
		await attempt(async () => {
			const body = {
				name: f.name, kind: f.kind, role: f.role, sshAlias: f.sshAlias || null, host: f.host || null,
				port: f.port ? Number(f.port) : null, username: f.username || null, identityFile: f.identityFile || null,
				defaultCwd: f.defaultCwd, roots: f.roots.split('\n').map((r) => r.trim()).filter(Boolean),
				cliPaths: Object.fromEntries(PROVIDERS.filter((p) => f[p].trim()).map((p) => [p, f[p].trim()]))
			};
			await api(f.id ? 'PUT' : 'POST', f.id ? `/api/machines/${f.id}` : '/api/machines', body);
			form = null;
			await ui.reload();
		});
	}

	async function run(machine: Machine, what: string, action: () => Promise<unknown>) {
		busy[machine.id] = what;
		await attempt(action);
		delete busy[machine.id];
		await ui.reload();
	}

	async function test(machine: Machine) {
		const result = await api('POST', `/api/machines/${machine.id}/test`);
		if (result.ok) return ui.notify(`${machine.name}: connected (${result.system})`);
		if (!result.hostKey) return ui.notify(`${machine.name}: ${result.error}`, true);
		const warning = result.mismatch
			? 'WARNING: the host key differs from the one you trusted. Only continue if you know the server was rebuilt.'
			: 'This host has not been verified. Compare the fingerprint with one obtained on the server itself.';
		if (await ui.confirm(`Trust ${machine.name}?`, `${warning}\n\nSHA256 fingerprint:\n${result.fingerprint}`, 'Trust this key')) {
			const after = await api('POST', `/api/machines/${machine.id}/trust`, { hostKey: result.hostKey });
			ui.notify(after.ok ? `${machine.name}: connected` : `${machine.name}: ${after.error}`, !after.ok);
		}
	}

	async function remove(machine: Machine) {
		if (!(await ui.confirm(`Remove ${machine.name}?`, 'The connection profile is deleted. Nothing on that computer changes.', 'Remove'))) return;
		await run(machine, 'removing', () => api('DELETE', `/api/machines/${machine.id}`));
	}

	const field = 'control';
</script>

<div class="h-full overflow-auto p-6">
	<div class="mx-auto flex max-w-5xl flex-col gap-3">
		<PageHeader title="Machines" description="The computers agents can run on. They connect with SSH keys, each tool signs in on its own machine, and no passwords are stored or copied.">
			{#snippet actions()}<Button onclick={() => edit()}>Add machine</Button>{/snippet}
		</PageHeader>

		{#if form}
			<form class="card flex flex-col gap-2" onsubmit={save}>
				<h2 class="font-semibold">{form.id ? 'Edit' : 'Add'} machine</h2>
				<div class="flex flex-wrap gap-2">
					<label class="field w-48"><span>Name</span><input class={field} required bind:value={form.name} /></label>
					<label class="field w-44"><span>Role</span>
						<select aria-label="Role" class={field} bind:value={form.role}>
							<option value="server">Ubuntu server</option><option value="remote">Remote host</option><option value="mac">MacBook</option>
						</select>
					</label>
					{#if form.kind === 'ssh'}
						<label class="field w-56"><span>SSH alias from ~/.ssh/config</span>
							<select aria-label="SSH alias from ~/.ssh/config" class={field} bind:value={form.sshAlias} onchange={() => !form!.name && (form!.name = form!.sshAlias)}>
								<option value="">None — enter address</option>
								{#each aliases as a (a.alias)}<option value={a.alias}>{a.alias} ({a.username}@{a.host}:{a.port})</option>{/each}
							</select>
						</label>
						<label class="field w-48"><span>Host</span><input class={field} bind:value={form.host} disabled={!!form.sshAlias} /></label>
						<label class="field w-20"><span>Port</span><input class={field} type="number" bind:value={form.port} disabled={!!form.sshAlias} placeholder="22" /></label>
						<label class="field w-36"><span>User</span><input class={field} bind:value={form.username} disabled={!!form.sshAlias} /></label>
						<label class="field w-64"><span>Private key file (optional)</span><input class={field} bind:value={form.identityFile} /></label>
					{/if}
				</div>
				<label class="field"><span>Default folder</span><input class={field} required bind:value={form.defaultCwd} placeholder="/home/you/projects" /></label>
				<label class="field"><span>Folders agents may use, one per line</span><textarea class="{field} mono" rows="3" bind:value={form.roots}></textarea></label>
				<details>
					<summary class="hint">Tool locations (only if they are not found automatically)</summary>
					<div class="flex flex-wrap gap-2 pt-2">
						{#each PROVIDERS as provider (provider)}<label class="field w-72"><span>{PROVIDER_LABEL[provider]}</span><input class={field} bind:value={form[provider]} /></label>{/each}
					</div>
				</details>
				<div class="flex justify-end gap-2">
					<Button variant="ghost" onclick={() => (form = null)}>Cancel</Button>
					<Button type="submit">Save</Button>
				</div>
			</form>
		{/if}

		{#each ui.machines as machine (machine.id)}
			<section class="card flex flex-col gap-2" data-testid="machine">
				<div class="flex flex-wrap items-center gap-2">
					<h2 class="font-semibold">{machine.name}</h2>
					<span class="flex items-center gap-1.5 {machine.status === 'disconnected' ? 'text-destructive' : 'hint'}">
						{#if machine.status === 'connected'}<Check class="size-3.5" />Connected{:else if machine.status === 'disconnected'}<Unplug class="size-3.5" />Unreachable{:else}Not tested yet{/if}
					</span>
					<span class="hint">{machine.kind === 'local' ? 'this server' : (machine.sshAlias ?? `${machine.username ?? ''}@${machine.host}`)} · {machine.role}</span>
					<span class="flex-1"></span>
					{#if busy[machine.id]}<span class="hint">{busy[machine.id]}…</span>{/if}
					<Button size="xs" variant="outline" onclick={() => run(machine, 'testing', () => test(machine))}>Test connection</Button>
					<Button size="xs" variant="outline" onclick={() => run(machine, 'looking for tools', () => api('POST', `/api/machines/${machine.id}/detect`))}>Find AI tools</Button>
					<Button size="xs" variant="outline" onclick={() => edit(machine)}>Edit</Button>
					{#if machine.kind !== 'local'}<Button size="xs" variant="destructive" onclick={() => remove(machine)}>Remove</Button>{/if}
				</div>
				{#if machine.statusDetail}<p>{machine.statusDetail} {machine.lastSeenAt ? `· last seen ${dateTime(machine.lastSeenAt)}` : ''}</p>{/if}
				<p class="hint">Agents may use: <span class="mono">{machine.roots.join(', ')}</span></p>
				{#if machine.clis}
					<table class="data">
						<thead><tr><th>Tool</th><th>Version</th><th>Installed at</th><th>Details</th></tr></thead>
						<tbody>
							{#each machine.clis as cli (cli.provider)}
								<tr>
									<td>{PROVIDER_LABEL[cli.provider]}</td>
									<td class={cli.available ? '' : 'text-destructive'}>{cli.available ? cli.version : (cli.error ?? 'unavailable')}</td>
									<td class="mono break-all">{cli.path ?? '—'}</td>
									<td>
										<details>
											<summary>{cli.models.length} models{cli.capabilities.notes.length ? ` · ${cli.capabilities.notes.length} notes` : ''}</summary>
											<p>Resume {cli.capabilities.nativeResume ? 'yes' : 'no'} · events {cli.capabilities.structuredEvents ? 'yes' : 'no'} · permission prompts in this UI {cli.capabilities.permissionRequests ? 'yes' : 'no'} · live input {cli.capabilities.liveInjection ? 'yes' : 'no (queued)'} · MCP {cli.capabilities.mcp} · cost {cli.capabilities.cost ? 'yes' : 'no'}</p>
											<ul class="list-disc pl-4">{#each cli.capabilities.notes as note (note)}<li>{note}</li>{/each}</ul>
											<p class="hint">{cli.models.map((m) => m.id).join(', ')}</p>
										</details>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				{/if}
			</section>
		{/each}
	</div>
</div>
