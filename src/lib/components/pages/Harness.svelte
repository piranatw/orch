<script lang="ts">
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import { PROVIDERS, PROVIDER_LABEL, ROLE_KINDS, type RoleSpec, type Skill, type SkillAssignment, type Workflow } from '$shared/types';
	import { api, attempt } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';
	import PolicyFields from '$lib/components/team/PolicyFields.svelte';

	let workflows = $state<Workflow[]>([]);
	let current = $state<Workflow | null>(null);
	let versions = $state<number>(1);
	let roles = $state<Record<string, string>>({});
	let providerDefaults = $state<Record<string, { model?: string; reasoning?: string }>>({});
	let memoryInPrompts = $state(true);
	let skills = $state<Skill[]>([]);
	let assignments = $state<SkillAssignment[]>([]);

	$effect(() => {
		void attempt(async () => {
			[workflows, roles] = await Promise.all([api('GET', '/api/workflows'), api('GET', '/api/harness/roles')]);
			const settings = await api('GET', '/api/settings');
			providerDefaults = Object.fromEntries(PROVIDERS.map((p) => [p, settings.providerDefaults[p] ?? { model: '', reasoning: '' }]));
			memoryInPrompts = settings.memoryInPrompts;
		});
	});
	$effect(() => {
		void ui.version.skill;
		void attempt(async () => ({ skills, assignments } = await api('GET', '/api/skills')));
	});

	async function select(id: string, version?: number) {
		await attempt(async () => {
			current = id ? await api('GET', `/api/workflows/${id}${version ? `?version=${version}` : ''}`) : null;
			if (current && !version) versions = current.version;
		});
	}

	const team = $derived(current?.definition.team);
	const members = $derived(team ? ([team.orchestrator, team.planner, ...team.workers, team.reviewer].filter(Boolean) as RoleSpec[]) : []);

	async function savePreset() {
		await attempt(async () => {
			current = await api('PUT', `/api/workflows/${current!.id}`, { definition: $state.snapshot(current!.definition) });
			versions = current!.version;
			workflows = await api('GET', '/api/workflows');
			ui.notify(`Saved version ${current!.version}`);
		});
	}
	const saveDefaults = () =>
		attempt(async () => {
			roles = await api('PUT', '/api/harness/roles', $state.snapshot(roles));
			await api('PUT', '/api/settings', { providerDefaults: $state.snapshot(providerDefaults), memoryInPrompts });
			ui.notify('Defaults saved');
		});
	const assigned = (skillId: string) => assignments.some((a) => a.skillId === skillId && a.scope === 'workflow' && a.targetId === current?.id);
	const assign = (skillId: string, on: boolean) =>
		attempt(async () => (assignments = await api('POST', `/api/skills/${skillId}/assign`, { scope: 'workflow', targetId: current!.id, on })));

	const field = 'control';
</script>

<div class="h-full overflow-auto p-6">
	<div class="mx-auto flex max-w-4xl flex-col gap-4">
		<PageHeader title="Harness" description="The instructions and limits your agents follow. The defaults work, so you can leave this until you need it." />

		<section class="card flex flex-col gap-2">
			<h2 class="font-semibold">Rules for a saved team</h2>
			<div class="flex flex-wrap items-center gap-2">
				<select class={field} aria-label="Preset" value={current?.id ?? ''} onchange={(e) => select(e.currentTarget.value)}>
					<option value="">Choose a saved team…</option>
					{#each workflows as workflow (workflow.id)}<option value={workflow.id}>{workflow.name}</option>{/each}
				</select>
				{#if current}
					<label class="flex items-center gap-1">Version
						<select class={field} value={current.version} onchange={(e) => select(current!.id, Number(e.currentTarget.value))}>
							{#each Array.from({ length: versions }, (_, i) => versions - i) as version (version)}<option value={version}>{version}</option>{/each}
						</select>
					</label>
					<span class="hint">Each run records the version it used.</span>
				{/if}
			</div>
			{#if current}
				{#each members as member (member.id)}
					<label class="field"><span>{member.name} ({member.kind}) instructions</span><textarea class={field} rows="3" bind:value={member.instructions}></textarea></label>
				{/each}
				<PolicyFields bind:policies={current.definition.policies} />
				<p class="hint">
					Permission policy: “Read only” keeps workers from editing. Planners and reviewers never get editing tools. Every agent except the lead works in Auto. No permission-bypass flags are ever passed to a CLI.
				</p>
				<div class="field">
					<span>Skills given to every agent in this preset</span>
					<div class="flex flex-wrap gap-x-3">
						{#each skills.filter((s) => s.enabled) as skill (skill.id)}
							<label class="flex items-center gap-1"><input type="checkbox" checked={assigned(skill.id)} onchange={(e) => assign(skill.id, e.currentTarget.checked)} />{skill.name}</label>
						{:else}
							<span class="hint">No skills registered. Discover them on the Skills page.</span>
						{/each}
					</div>
				</div>
				<div class="flex justify-end"><Button onclick={savePreset}>{current.version === versions ? 'Save new version' : 'Restore as new version'}</Button></div>
			{/if}
		</section>

		<section class="card flex flex-col gap-2">
			<h2 class="font-semibold">Defaults for newly added roles</h2>
			{#each ROLE_KINDS as kind (kind)}
				<label class="field"><span class="capitalize">{kind} instructions</span><textarea class={field} rows="2" bind:value={roles[kind]}></textarea></label>
			{/each}
			<h3 class="pt-1 font-semibold">Provider defaults</h3>
			<p class="hint">Used when a role leaves model or reasoning empty.</p>
			{#each PROVIDERS as provider (provider)}
				{#if providerDefaults[provider]}
					<div class="flex flex-wrap items-end gap-2">
						<span class="w-40">{PROVIDER_LABEL[provider]}</span>
						<label class="field w-64"><span>Model</span><input class={field} bind:value={providerDefaults[provider].model} placeholder="CLI default" /></label>
						<label class="field w-32"><span>Reasoning</span><input class={field} bind:value={providerDefaults[provider].reasoning} placeholder="CLI default" /></label>
					</div>
				{/if}
			{/each}
			<label class="flex items-center gap-2"><input type="checkbox" bind:checked={memoryInPrompts} /> Include shared project memory in agent prompts</label>
			<div class="flex justify-end"><Button onclick={saveDefaults}>Save defaults</Button></div>
		</section>
		<p class="hint">Import and export presets on the Workflows page.</p>
	</div>
</div>
