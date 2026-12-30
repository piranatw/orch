<script lang="ts">
	import ChartColumn from '@lucide/svelte/icons/chart-column';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import { PROVIDER_COLOR } from '$lib/format';
	import { PROVIDER_LABEL, type Provider, type QuotaWindow, type Run, type UsageTotals, type Workflow } from '$shared/types';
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

	const refreshQuota = () =>
		attempt(async () => {
			for (const machine of ui.machines) await api('POST', `/api/machines/${machine.id}/quota`).catch(() => null);
			data = await api('GET', `/api/usage${query({ ...bounds(), bucket, offset: -new Date().getTimezoneOffset() })}`);
		});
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

			<section class="card">
				<div class="mb-2 flex items-center gap-2">
					<h2 class="font-semibold">Quota</h2>
					<Button size="xs" variant="outline" onclick={refreshQuota}>Refresh</Button>
					<span class="hint">As reported by each CLI. Never estimated from token counts.</span>
				</div>
				{#each data.quotas as quota (quota.machineId + quota.provider + quota.name)}
					{const used = $derived(quota.usedPercent ?? (quota.remainingPercent === null ? null : 100 - quota.remainingPercent))}
					<div class="flex flex-wrap items-center gap-2 py-1">
						<span class="w-64">{PROVIDER_LABEL[quota.provider]} · {quota.name} · {ui.machineName(quota.machineId)}</span>
						<div class="bg-muted h-2 w-48 overflow-hidden rounded" role="meter" aria-label="{quota.name} used" aria-valuenow={used ?? undefined} aria-valuemin="0" aria-valuemax="100">
							<div class="h-full rounded-r bg-[var(--primary)]" style="width:{Math.min(100, used ?? 0)}%"></div>
						</div>
						<span class="tabular-nums">{used === null ? 'unavailable' : `${Math.round(used)}% used`}</span>
						<span class="hint">{quota.resetsAt ? `resets ${dateTime(quota.resetsAt)}` : ''} · seen {dateTime(quota.observedAt)}</span>
					</div>
				{:else}
					<p class="hint">No quota has been reported yet.</p>
				{/each}
			</section>
		{/if}
	</div>
</div>
