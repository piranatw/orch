<script lang="ts">
	import ChartColumn from '@lucide/svelte/icons/chart-column';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import { PROVIDER_COLOR } from '$lib/format';
	import { PROVIDER_LABEL, type Machine, type Provider, type QuotaWindow, type Run, type UsageTotals, type Workflow } from '$shared/types';
	import { api, attempt, query } from '$lib/api';
	import { cost, dateTime, tokens } from '$lib/format';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import UsageChart from './UsageChart.svelte';

	type Row = UsageTotals & { key: string };
	interface Data {
		total: UsageTotals;
		breakdowns: Record<string, Row[]>;
		series: { start: number; providers: Record<string, number> }[];
		quotas: QuotaWindow[];
	}

	let range = $state<'today' | 'week' | 'month' | 'all' | 'custom'>('week');
	let from = $state('');
	let to = $state('');
	let dimension = $state('provider');
	let data = $state<Data | null>(null);
	let runs = $state<Run[]>([]);
	let workflows = $state<Workflow[]>([]);
	let tree = $state(ui.usageRun);
	let treeData = $state<any>(null);
	$effect(() => {
		if (ui.usageRun) tree = ui.usageRun;
	});

	function bounds(): { from?: number; to?: number } {
		const start = new Date();
		start.setHours(0, 0, 0, 0);
		if (range === 'today') return { from: start.getTime() };
		if (range === 'week') return { from: start.getTime() - 6 * 86_400_000 };
		if (range === 'month') return { from: start.getTime() - 29 * 86_400_000 };
		if (range === 'custom') {
			return {
				from: from ? new Date(`${from}T00:00`).getTime() : undefined,
				to: to ? new Date(`${to}T00:00`).getTime() + 86_400_000 : undefined
			};
		}
		return {};
	}
	const bucket = $derived(range === 'today' ? 'hour' : 'day');

	$effect(() => {
		void ui.version.usage;
		void ui.version.run;
		const params = { ...bounds(), bucket, offset: -new Date().getTimezoneOffset() };
		void attempt(async () => (data = await api('GET', `/api/usage${query(params)}`)));
		void attempt(async () => (runs = await api('GET', '/api/runs')));
		void attempt(async () => (workflows = await api('GET', '/api/workflows')));
	});
	$effect(() => {
		void ui.version.usage;
		if (tree) void attempt(async () => (treeData = await api('GET', `/api/runs/${tree}`)));
		else treeData = null;
	});

	function label(key: string) {
		if (dimension === 'provider') return PROVIDER_LABEL[key as Provider] ?? key;
		if (dimension === 'machine') return ui.machineName(key);
		if (dimension === 'project') return ui.projects.find((p) => p.id === key)?.name ?? (key === 'none' ? 'No project' : key);
		if (dimension === 'workflow') return workflows.find((w) => w.id === key)?.name ?? (key === 'none' ? 'Custom team' : key);
		if (dimension === 'session') {
			const s = ui.sessions.find((s) => s.id === key);
			return s ? `${s.name} (${s.roleKind}, ${s.provider})` : key;
		}
		if (dimension === 'run') return runs.find((r) => r.id === key)?.title ?? key;
		return key || 'CLI default';
	}

	const rows = $derived(data?.breakdowns[dimension] ?? []);
	const most = $derived(Math.max(1, ...rows.map((r) => r.total ?? 0)));
	const columns = [['input', 'Input'], ['cachedInput', '↳ cached'], ['cacheCreation', '↳ cache write'], ['output', 'Output'], ['reasoning', '↳ reasoning'], ['total', 'Total']] as const;
	const nodes = $derived.by(() => {
		if (!treeData) return [];
		const list: { session: any; depth: number }[] = [];
		const visit = (parent: string | null, depth: number) => {
			for (const session of treeData.sessions.filter((s: any) => (s.parentId ?? null) === parent)) {
				list.push({ session, depth });
				visit(session.id, depth + 1);
			}
		};
		visit(null, 0);
		return list;
	});

	const QUOTA_ORDER = ['claude', 'antigravity', 'codex'] as const;
	/** Computers asked for their quota since this page was opened, and whether they answered. */
	let asked = $state<Record<string, 'answered' | 'failed'>>({});
	let refreshing = $state(false);

	/** Every provider on every computer, so a missing reading is said instead of left out. */
	const quotas = $derived(
		QUOTA_ORDER.map((provider) => ({
			provider,
			used: data?.breakdowns.provider?.find((row) => row.key === provider) ?? null,
			machines: ui.machines.map((machine) => {
				const windows = (data?.quotas ?? []).filter((q) => q.provider === provider && q.machineId === machine.id);
				return { machine, windows, missing: windows.length ? '' : whyMissing(provider, machine) };
			})
		}))
	);

	function whyMissing(provider: Provider, machine: Machine): string {
		const cli = machine.clis?.find((c) => c.provider === provider);
		if (cli && !cli.available) return 'not installed or not working on this computer.';
		if (provider === 'claude') return 'Claude Code reports its quota only while it works on a task.';
		if (asked[machine.id] === 'failed') return 'this computer could not be asked.';
		if (asked[machine.id]) return 'the CLI gave no quota when asked. Check that it is signed in.';
		return 'not read yet. Choose Refresh to ask the CLI.';
	}

	const percent = (value: number | null) => (value === null ? 'unavailable' : `${Math.round(value)}%`);

	async function refreshQuota() {
		refreshing = true;
		await Promise.all(
			ui.machines.map(async ({ id, name }) => {
				try {
					await api('POST', `/api/machines/${id}/quota`);
					asked[id] = 'answered';
				} catch (error) {
					asked[id] = 'failed';
					ui.notify(`${name}: ${(error as Error).message}`, true);
				}
			})
		);
		await attempt(async () => (data = await api('GET', `/api/usage${query({ ...bounds(), bucket, offset: -new Date().getTimezoneOffset() })}`)));
		refreshing = false;
	}
</script>

<div class="h-full overflow-auto p-6">
	<div class="mx-auto flex max-w-6xl flex-col gap-4">
		<PageHeader title="Usage" description="Tokens your agents used. Tokens are the pieces of text a model reads and writes.">
			{#snippet actions()}
				{#each [['today', 'Today'], ['week', '7 days'], ['month', '30 days'], ['all', 'All time'], ['custom', 'Custom']] as const as [id, name] (id)}
					<Button size="sm" variant={range === id ? 'default' : 'outline'} aria-pressed={range === id} onclick={() => (range = id)}>{name}</Button>
				{/each}
				{#if range === 'custom'}
					<input type="date" class="control" aria-label="From" bind:value={from} />
					<input type="date" class="control" aria-label="To" bind:value={to} />
				{/if}
			{/snippet}
		</PageHeader>

		{#if data}
			<div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
				{#each [['Total tokens', tokens(data.total.total)], ['Input', tokens(data.total.input)], ['Cached input', tokens(data.total.cachedInput)], ['Output', tokens(data.total.output)], ['Reasoning', tokens(data.total.reasoning)], ['Provider cost', cost(data.total.costUsd)]] as [name, value] (name)}
					<div class="card"><p class="hint text-xs">{name}</p><p class="text-xl font-semibold">{value}</p></div>
				{/each}
			</div>
			<p class="hint">
				{#if data.total.partial}<strong>Partial:</strong> some turns have no final usage report. {/if}
				“—” means the provider did not report the value. Cached and reasoning tokens are already inside input and output.
				Cost is only what a provider itself reported; it is not your subscription spend.
			</p>

			<section class="card" aria-labelledby="quota-title">
				<div class="mb-2 flex flex-wrap items-center gap-2">
					<h2 class="font-semibold" id="quota-title">Quota by provider</h2>
					<Button size="xs" variant="outline" disabled={refreshing} onclick={refreshQuota}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
					<span class="hint">As reported by each CLI. Never estimated from token counts.</span>
				</div>
				<div class="grid gap-3 lg:grid-cols-3">
					{#each quotas as { provider, used, machines } (provider)}
						<div class="border-border min-w-0 rounded-md border p-3" role="group" aria-label="{PROVIDER_LABEL[provider]} quota">
							<h3 class="flex items-center gap-2 font-semibold"><span class="size-2.5 rounded-sm" style="background:{PROVIDER_COLOR[provider]}"></span>{PROVIDER_LABEL[provider]}</h3>
							<p class="hint">{used ? `${used.total === null ? 'Token count unavailable' : `${tokens(used.total)} tokens${used.partial ? ' (partial)' : ''}`} in this period` : 'No tokens used in this period'}</p>
							{#each machines as { machine, windows, missing } (machine.id)}
								<div class="mt-3">
									{#if ui.machines.length > 1}<p class="text-xs font-medium">{machine.name}</p>{/if}
									{#each windows as quota (quota.name)}
										{const spent = $derived(quota.usedPercent ?? (quota.remainingPercent === null ? null : 100 - quota.remainingPercent))}
										{const left = $derived(quota.remainingPercent ?? (quota.usedPercent === null ? null : Math.max(0, 100 - quota.usedPercent)))}
										<div class="py-1.5">
											<p class="break-words">{quota.name}</p>
											{#if spent !== null}
												<div class="bg-muted my-1 h-2 overflow-hidden rounded" role="meter" aria-label="{quota.name} used" aria-valuenow={spent} aria-valuemin="0" aria-valuemax="100">
													<div class="h-full rounded-r bg-[var(--primary)]" style="width:{Math.min(100, spent)}%"></div>
												</div>
											{/if}
											<p class="tabular-nums">Used: {percent(spent)} · Remaining: {percent(left)}</p>
											<p class="hint">{quota.resetsAt === null ? 'Reset time: unavailable' : quota.resetsAt <= Date.now() ? `Reset ${dateTime(quota.resetsAt)}; this reading may be out of date` : `Resets ${dateTime(quota.resetsAt)}`} · seen {dateTime(quota.observedAt)}</p>
										</div>
									{:else}
										<p class="hint"><strong>Unavailable:</strong> {missing}</p>
									{/each}
								</div>
							{/each}
						</div>
					{/each}
				</div>
			</section>

			{#if !data.series.length}
				<EmptyState icon={ChartColumn} title="No usage in this period" text="Run a task and its token use shows up here." />
			{/if}

			<section class="card">
				<h2 class="mb-2 font-semibold">Tokens per {bucket}</h2>
				{#if data.series.length}<UsageChart series={data.series} {bucket} />{:else}<p class="hint">No usage in this period.</p>{/if}
			</section>

			<section class="card overflow-x-auto">
				<div class="mb-2 flex items-center gap-2">
					<h2 class="font-semibold">Breakdown by</h2>
					<select class="control" aria-label="Breakdown dimension" bind:value={dimension}>
						{#each ['provider', 'model', 'machine', 'project', 'workflow', 'session', 'run'] as option (option)}<option value={option}>{option === 'run' ? 'task' : option}</option>{/each}
					</select>
				</div>
				<table class="data" data-testid="usage-breakdown">
					<thead><tr><th>Name</th><th class="w-32"></th>{#each columns as [field, name] (field)}<th class="num">{name}</th>{/each}<th class="num">Cost</th></tr></thead>
					<tbody>
						{#each rows as row (row.key)}
							<tr>
								<td>{label(row.key)}{#if row.partial} <span title="Partial">*</span>{/if}</td>
								<td><div class="h-2 rounded-r" style="width:{((row.total ?? 0) / most) * 100}%;background:{dimension === 'provider' ? PROVIDER_COLOR[row.key] : '#96969d'}"></div></td>
								{#each columns as [field] (field)}<td class="num">{tokens(row[field])}</td>{/each}
								<td class="num">{cost(row.costUsd)}</td>
							</tr>
						{:else}
							<tr><td colspan="9" class="hint">No usage in this period.</td></tr>
						{/each}
					</tbody>
				</table>
			</section>

			<section class="card overflow-x-auto">
				<div class="mb-2 flex items-center gap-2">
					<h2 class="font-semibold">By agent in one task</h2>
					<select class="control max-w-96" aria-label="Task for tree" bind:value={tree}>
						<option value="">Choose a task…</option>
						{#each runs as run (run.id)}<option value={run.id}>{run.title}</option>{/each}
					</select>
				</div>
				{#if treeData}
					<table class="data" data-testid="usage-tree">
						<thead><tr><th>Agent</th><th>Provider</th><th class="num">This agent only</th><th class="num">With everything below</th></tr></thead>
						<tbody>
							{#each nodes as { session, depth } (session.id)}
								{const u = $derived(treeData.usage.sessions[session.id])}
								<tr>
									<td style="padding-left:{depth * 16 + 8}px">{session.name} <span class="hint">{session.roleKind}</span></td>
									<td>{PROVIDER_LABEL[session.provider as Provider] ?? session.provider}</td>
									<td class="num">{tokens(u?.node.total)}{u?.node.partial ? '*' : ''}</td>
									<td class="num">{tokens(u?.subtree.total)}{u?.subtree.partial ? '*' : ''}</td>
								</tr>
							{/each}
							<tr class="font-semibold"><td>Whole task</td><td></td><td></td><td class="num">{tokens(treeData.usage.total.total)}{treeData.usage.total.partial ? '*' : ''}</td></tr>
						</tbody>
					</table>
				{/if}
			</section>
		{/if}
	</div>
</div>
