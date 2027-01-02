<script lang="ts">
	import { onMount } from 'svelte';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import { Button } from '$lib/components/ui/button';
	import { api, ApiError, attempt } from '$lib/api';
	import { ago, dateTime, plural } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import type { HostSample, ProjectResources, ResourceReport, ResourceSettings } from '$shared/resources';
	import { PROVIDER_LABEL, type Provider } from '$shared/types';

	const REFRESH = 10_000;
	let data = $state<ResourceReport | null>(null);
	let problem = $state('');
	let form = $state<ResourceSettings | null>(null);
	let cleaning = $state(false);

	async function load() {
		try {
			data = await api<ResourceReport>('GET', '/api/resources');
			problem = '';
		} catch (error) {
			problem = error instanceof ApiError && error.status === 404 ? 'The running server is older than this page. Restart Orch to turn resource protection on.' : (error as Error).message;
		}
	}
	// Measured only while someone is looking.
	onMount(() => {
		void load();
		const timer = setInterval(() => document.visibilityState === 'visible' && void load(), REFRESH);
		return () => clearInterval(timer);
	});

	const LEVEL = {
		ok: { text: 'Plenty of room', color: 'bg-added' },
		elevated: { text: 'Busy: fewer agents at once', color: 'bg-attention' },
		critical: { text: 'Overloaded: new agents wait', color: 'bg-destructive' }
	};
	const gb = (mb: number | null | undefined) => (mb === null || mb === undefined ? '—' : mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`);
	const percent = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${Math.round(value)}%`);

	function meters(s: HostSample) {
		const used = s.memTotalMb - s.memAvailableMb;
		const disk = s.diskTotalMb && s.diskFreeMb !== null ? s.diskTotalMb - s.diskFreeMb : null;
		const limit = s.workers?.memoryMaxMb;
		return [
			{ name: 'Processors', value: s.cpuPercent, text: `${percent(s.cpuPercent)} of ${s.cpus} cores` },
			{ name: 'Memory', value: (100 * used) / s.memTotalMb, text: `${gb(used)} of ${gb(s.memTotalMb)}` },
			{ name: 'Disk', value: disk === null ? null : (100 * disk) / s.diskTotalMb!, text: `${gb(s.diskFreeMb)} free of ${gb(s.diskTotalMb)}` },
			{ name: 'Agents: processors', value: s.workers?.cpuPercent ?? null, text: s.workers ? `${percent(s.workers.cpuPercent)} of the server` : 'No agent is running' },
			{ name: 'Agents: memory', value: s.workers && limit ? (100 * s.workers.memoryMb) / limit : null, text: s.workers ? `${gb(s.workers.memoryMb)} of ${gb(limit)} allowed` : 'No agent is running' }
		];
	}

	const projectName = (id: string) => ui.projects.find((p) => p.id === id)?.name ?? 'Removed project';
	const ownRules = (id: string): ProjectResources => form?.projects[id] ?? { maxConcurrent: 0, keepDays: 0, removeAppliedAfterDays: 0, workers: [] };
	function setRule(id: string, change: Partial<ProjectResources>) {
		if (form) form.projects[id] = { ...ownRules(id), ...change };
	}
	/** One "computer: folder" per line; an unknown name is reported instead of dropped. */
	function setWorkers(id: string, text: string) {
		const workers = [];
		for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
			const at = line.lastIndexOf(':');
			const machine = ui.machines.find((m) => m.kind === 'ssh' && m.name === line.slice(0, at).trim());
			if (!machine) return ui.notify(`There is no computer for “${line}”. Write it as name: /folder`, true);
			workers.push({ machineId: machine.id, cwd: line.slice(at + 1).trim() });
		}
		setRule(id, { workers });
	}
	const workersText = (id: string) => ownRules(id).workers.map((w) => `${ui.machineName(w.machineId)}: ${w.cwd}`).join('\n');

	async function save(event: SubmitEvent) {
		event.preventDefault();
		await attempt(async () => {
			await api('PUT', '/api/resources/settings', $state.snapshot(form));
			form = null;
			ui.notify('Limits saved');
			await load();
		});
	}
	async function clean() {
		cleaning = true;
		await attempt(() => api('POST', '/api/resources/cleanup'));
		cleaning = false;
		await load();
	}
	async function removeWorktree(run: { runId: string; title: string; mb: number; applied: boolean }) {
		const warning = run.applied ? 'Its changes were already applied to your project.' : 'Its changes were NOT applied to your project and will be lost.';
		if (!(await ui.confirm(`Delete the worktrees of “${run.title}”?`, `${warning} This frees about ${gb(run.mb)}. The conversation stays.`, 'Delete worktrees'))) return;
		await attempt(() => api('POST', `/api/runs/${run.runId}/cleanup`, { confirm: true }));
		await clean();
	}

	const NUMBERS: { title: string; fields: [keyof ResourceSettings, string][] }[] = [
		{ title: 'Agents at once', fields: [['maxGlobal', 'In total'], ['maxPerHost', 'Per computer'], ['maxPerProject', 'Per project']] },
		{ title: 'All agents on this server together', fields: [['cpuPercent', 'Processors (%)'], ['memoryHighMb', 'Memory, slowed above (MB)'], ['memoryMaxMb', 'Memory, hard limit (MB)'], ['swapMaxMb', 'Swap (MB)'], ['maxProcesses', 'Processes'], ['cpuWeight', 'CPU weight (normal 100)'], ['ioWeight', 'Disk weight (normal 100)'], ['ioMaxMbps', 'Disk speed (MB/s, 0 = no limit)']] },
		{ title: 'Each agent', fields: [['jobMemoryMaxMb', 'Memory (MB)'], ['jobMaxProcesses', 'Processes'], ['reserveMb', 'Free memory needed to start (MB)']] },
		{ title: 'Kept free for everything else', fields: [['minAvailableMb', 'Memory (MB)'], ['diskElevatedPercent', 'Disk: fewer agents below (%)'], ['diskCriticalPercent', 'Disk: no new agents below (%)']] },
		{ title: 'Under pressure', fields: [['cooldownSeconds', 'Calm before relaxing (s)'], ['shedAfterSeconds', 'Overload before an agent is stopped (s)'], ['maxSheds', 'Stops before a task gives up'], ['backoffSeconds', 'First pause before continuing (s)']] },
		{ title: 'History', fields: [['keepDays', 'Keep step-by-step detail (days)']] }
	];
</script>

<div class="h-full overflow-auto p-6">
	<div class="mx-auto flex max-w-5xl flex-col gap-3">
		<PageHeader title="Server Resources" description="Agents only use what the rest of this server can spare. When it gets busy they wait, and as a last resort they stop and continue later.">
			{#snippet actions()}{#if data}<Button variant="outline" onclick={() => (form = form ? null : ($state.snapshot(data!.settings) as ResourceSettings))}>{form ? 'Close limits' : 'Change limits'}</Button>{/if}{/snippet}
		</PageHeader>

		{#if problem}<p class="card text-destructive" role="alert">{problem}</p>{/if}

		{#if data}
			<section class="card flex flex-col gap-3" data-testid="resource-status">
				<div class="flex flex-wrap items-center gap-2">
					<span class="size-2 rounded-full {data.active ? LEVEL[data.level].color : 'bg-muted-foreground'}"></span>
					<h2 class="font-semibold">{data.active ? LEVEL[data.level].text : 'Protection is off'}</h2>
					<span class="hint">{plural(data.running, 'agent')} working · {data.waiting.length} waiting</span>
				</div>
				{#if data.active && data.reasons.length}<p class="first-letter:uppercase">{data.reasons.join('; ')}.</p>{/if}
				{#if data.sample}
					<dl class="meters">
						{#each meters(data.sample) as m (m.name)}
							<div>
								<dt class="hint">{m.name}</dt>
								<dd>{m.text}</dd>
								<div class="bar" role="meter" aria-label={m.name} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(m.value ?? 0)} aria-valuetext={m.text}><span style:width="{Math.min(100, m.value ?? 0)}%"></span></div>
							</div>
						{/each}
					</dl>
					{#if data.sample.psi}
						<p class="hint">Time lost waiting: processor {data.sample.psi.cpuSome60}% · memory {data.sample.psi.memSome10}% · disk {data.sample.psi.ioFull10}%</p>
					{/if}
				{/if}
			</section>

			{#if form}
				<form class="card flex flex-col gap-4" onsubmit={save}>
					<div class="flex flex-wrap gap-4">
						<label class="flex items-center gap-2"><input type="checkbox" bind:checked={form.enabled} /> Protect this server</label>
						<label class="flex items-center gap-2"><input type="checkbox" bind:checked={form.allowDocker} /> Let agents use Docker (equals administrator access)</label>
					</div>
					<label class="field w-80"><span>Isolation</span>
						<select class="control" bind:value={form.isolation}>
							<option value="auto">When possible</option><option value="required">Required: otherwise start nothing</option><option value="off">Off</option>
						</select>
					</label>
					{#each NUMBERS as group (group.title)}
						<fieldset>
							<legend class="mb-1 font-semibold">{group.title}</legend>
							<div class="flex flex-wrap gap-2">
								{#each group.fields as [key, name] (key)}
									<label class="field w-52"><span>{name}</span><input class="control" type="number" min="0" required bind:value={form[key] as number} /></label>
								{/each}
							</div>
						</fieldset>
					{/each}
					<label class="field"><span>Files and folders hidden from agents, one per line (for example the folder with your cluster credentials)</span>
						<textarea class="control mono" rows="2" value={form.hiddenPaths.join('\n')} onchange={(e) => (form!.hiddenPaths = e.currentTarget.value.split('\n').map((l) => l.trim()).filter(Boolean))}></textarea>
					</label>
					{#if ui.projects.length}
						<fieldset class="flex flex-col gap-3">
							<legend class="mb-1 font-semibold">Rules for one project</legend>
							<p class="hint">0 uses the general rule. Worktrees are only deleted automatically after their changes were applied.</p>
							{#each ui.projects as project (project.id)}
								<details>
									<summary>{project.name}</summary>
									<div class="flex flex-wrap gap-2 pt-2">
										<label class="field w-44"><span>Agents at once</span><input class="control" type="number" min="0" value={ownRules(project.id).maxConcurrent} onchange={(e) => setRule(project.id, { maxConcurrent: e.currentTarget.valueAsNumber || 0 })} /></label>
										<label class="field w-44"><span>Keep detail (days)</span><input class="control" type="number" min="0" value={ownRules(project.id).keepDays} onchange={(e) => setRule(project.id, { keepDays: e.currentTarget.valueAsNumber || 0 })} /></label>
										<label class="field w-64"><span>Delete applied worktrees after (days, 0 = never)</span><input class="control" type="number" min="0" value={ownRules(project.id).removeAppliedAfterDays} onchange={(e) => setRule(project.id, { removeAppliedAfterDays: e.currentTarget.valueAsNumber || 0 })} /></label>
										<label class="field w-full"><span>Computers that may help when this server is busy, one “name: /folder of its clone” per line</span><textarea class="control mono" rows="2" value={workersText(project.id)} onchange={(e) => setWorkers(project.id, e.currentTarget.value)}></textarea></label>
									</div>
								</details>
							{/each}
						</fieldset>
					{/if}
					<div class="flex justify-end gap-2"><Button variant="ghost" onclick={() => (form = null)}>Cancel</Button><Button type="submit">Save limits</Button></div>
				</form>
			{/if}

			{#if data.waiting.length}
				<section class="card">
					<h2 class="mb-1 font-semibold">Waiting for room</h2>
					<ul class="flex flex-col gap-1">{#each data.waiting as w (w.runId)}<li><button class="link" onclick={() => ui.openRun(w.runId)}>{w.title}</button> <span class="hint">{w.reason}</span></li>{/each}</ul>
				</section>
			{/if}

			<section class="card">
				<h2 class="mb-1 font-semibold">Isolation</h2>
				<table class="data"><tbody>
					{#each [['Memory and process limits', data.isolation.limits], ['Docker, service manager and sudo out of reach', data.isolation.sandbox], ['Exact CPU limit', data.isolation.cpu], ['Disk limits', data.isolation.io]] as [name, on] (name)}
						<tr><td>{name}</td><td class={on ? '' : 'text-attention'}>{on ? 'Working' : 'Not active'}</td></tr>
					{/each}
				</tbody></table>
				{#each data.isolation.problems as text (text)}<p class="hint mt-1">{text}</p>{/each}
			</section>

			<section class="card overflow-x-auto">
				<h2 class="mb-1 font-semibold">Computers</h2>
				<table class="data">
					<thead><tr><th>Computer</th><th>State</th><th>Agents</th><th>Free memory</th><th>Free disk</th><th>Tools</th></tr></thead>
					<tbody>
						{#each data.hosts as host (host.machineId)}
							<tr>
								<td>{host.name}</td>
								<td class={host.healthy === false ? 'text-destructive' : ''}>{host.healthy === null ? 'Not checked' : host.healthy ? 'Available' : 'Unreachable'}</td>
								<td>{host.active} of {host.limit}</td>
								<td>{gb(host.sample?.memAvailableMb)}</td>
								<td>{gb(host.sample?.diskFreeMb)}</td>
								<td>{host.providers.map((p) => PROVIDER_LABEL[p as Provider]).join(', ') || '—'}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</section>

			<section class="card flex flex-col gap-2" data-testid="storage">
				<div class="flex flex-wrap items-center gap-2">
					<div class="min-w-0 flex-1">
						<h2 class="font-semibold">Storage by project</h2>
						<p class="hint">{data.cleanup ? `Checked ${ago(data.cleanup.at)}. Database ${data.cleanup.databaseMb} MB.` : 'Not checked yet.'} Cleans up by itself every 6 hours.</p>
					</div>
					<Button size="sm" variant="outline" disabled={cleaning} onclick={clean}>{cleaning ? 'Cleaning up…' : 'Clean up now'}</Button>
				</div>
				{#each data.cleanup?.problems ?? [] as text (text)}<p class="text-destructive">{text}</p>{/each}
				{#each data.cleanup?.projects.filter((p) => p.events || p.worktreeMb) ?? [] as project (project.projectId)}
					<div>
						<p><b class="font-semibold">{projectName(project.projectId)}</b> <span class="hint">worktrees {gb(project.worktreeMb)} · {plural(project.events, 'record')}</span></p>
						{#each project.finished as run (run.runId)}
							<p class="flex flex-wrap items-center gap-2 pl-3"><span class="min-w-0 truncate">{run.title}</span><span class="hint">{gb(run.mb)} · {run.applied ? 'applied' : 'not applied'} · {dateTime(run.endedAt)}</span><button class="link" onclick={() => removeWorktree(run)}>Delete worktrees</button></p>
						{/each}
					</div>
				{/each}
			</section>

			{#if data.failures.length}
				<section class="card">
					<h2 class="mb-1 font-semibold">Stopped or failed because of resources</h2>
					<ul class="flex flex-col gap-1">{#each data.failures as f, i (i)}<li><span class="hint">{dateTime(f.at)}</span> {#if f.runId}<button class="link" onclick={() => ui.openRun(f.runId!)}>{f.message}</button>{:else}{f.message}{/if}</li>{/each}</ul>
				</section>
			{/if}

			<section class="card">
				<h2 class="mb-1 font-semibold">Recent decisions</h2>
				<ul class="flex flex-col gap-1">
					{#each data.decisions.slice(0, 20) as d, i (i)}<li><span class="hint">{dateTime(d.at)}</span> {d.message}</li>{:else}<li class="hint">None since the server started.</li>{/each}
				</ul>
			</section>
		{/if}
	</div>
</div>

<style>
	.meters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: .875rem; }
	.bar { height: .375rem; margin-top: .25rem; border-radius: 999px; background: var(--muted); overflow: hidden; }
	.bar span { display: block; height: 100%; border-radius: inherit; background: var(--primary); }
	summary { cursor: pointer; }
</style>
