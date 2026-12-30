<script lang="ts">
	import BookOpen from '@lucide/svelte/icons/book-open';
	import EmptyState from '$lib/components/common/EmptyState.svelte';
	import PageHeader from '$lib/components/common/PageHeader.svelte';
	import { PROVIDERS, PROVIDER_LABEL, type Skill, type SkillAssignment, type Workflow } from '$shared/types';
	import { api, attempt, query } from '$lib/api';
	import { ui } from '$lib/stores/state.svelte';
	import { Button } from '$lib/components/ui/button';

	let skills = $state<Skill[]>([]);
	let assignments = $state<SkillAssignment[]>([]);
	let workflows = $state<Workflow[]>([]);
	let filter = $state('');
	let selected = $state<string | null>(null);
	let detail = $state<{ skill: Skill; files: { path: string; size: number }[] } | null>(null);
	let file = $state('SKILL.md');
	let content = $state('');
	let saved = $state('');
	let newFile = $state('');

	const load = () =>
		attempt(async () => {
			({ skills, assignments } = await api('GET', '/api/skills'));
			workflows = await api('GET', '/api/workflows');
		});
	$effect(() => {
		void ui.version.skill;
		void load();
	});

	const shown = $derived(skills.filter((s) => `${s.name} ${s.description} ${s.category}`.toLowerCase().includes(filter.toLowerCase())));

	async function open(id: string, path = 'SKILL.md') {
		if (content !== saved && !(await ui.confirm('Discard unsaved changes?', file, 'Discard'))) return;
		await attempt(async () => {
			detail = await api('GET', `/api/skills/${id}`);
			selected = id;
			file = path;
			const read = await api('GET', `/api/skills/${id}/file${query({ path })}`);
			content = saved = typeof read === 'string' ? read : (read.content ?? '');
		});
	}

	const discover = () =>
		attempt(async () => {
			const found = await api('POST', '/api/skills/discover', { machineId: ui.machineId });
			ui.notify(`${found.length} skill(s) found on ${ui.machine?.name}. Originals stay where they are.`);
			await load();
		});

	async function create() {
		const name = await ui.ask({ title: 'New skill name', value: '', message: 'Lowercase letters, digits and hyphens', confirm: 'Next' });
		if (!name) return;
		const description = await ui.ask({ title: 'When should an agent use it?', value: '', confirm: 'Create' });
		if (description === null) return;
		await attempt(async () => {
			await api('POST', '/api/skills', { name, description });
			await load();
		});
	}

	async function save() {
		const id = detail!.skill.id;
		const overwrite = detail!.files.some((f) => f.path === file);
		if (overwrite && !(await ui.confirm('Overwrite the original skill file?', `${detail!.skill.path}/${file}\nA verified backup is written first.`, 'Back up and save'))) return;
		await attempt(async () => {
			const result = await api('PUT', `/api/skills/${id}/file`, { path: file, content, approve: overwrite });
			saved = content;
			ui.notify(result?.backup ? `Saved. Backup: ${result.backup}` : 'Saved');
			detail = await api('GET', `/api/skills/${id}`);
		});
	}

	async function addFile(event: SubmitEvent) {
		event.preventDefault();
		if (!newFile.trim()) return;
		file = newFile.trim();
		content = '';
		saved = '\0';
		newFile = '';
	}

	async function remove() {
		const skill = detail!.skill;
		if (!(await ui.confirm(`Delete ${skill.name}?`, `${skill.path}\nA verified backup is written first.`, 'Back up and delete'))) return;
		await attempt(async () => {
			await api('POST', `/api/skills/${skill.id}/delete`, { approve: true });
			selected = detail = null;
			content = saved = '';
			await load();
		});
	}

	async function sync(to: string) {
		const skill = detail!.skill;
		await attempt(async () => {
			const plan = await api('POST', `/api/skills/${skill.id}/sync`, { machineId: to, preview: true });
			const lines = plan.files.map((f: { rel?: string; path?: string; state: string }) => `${f.state}: ${f.rel ?? f.path}`).join('\n');
			const note = plan.conflicts ? `\n\n${plan.conflicts} conflicting file(s) will be backed up and replaced.` : '';
			if (!(await ui.confirm(`Copy ${skill.name} to ${ui.machineName(to)}?`, `${plan.target}\n\n${lines}${note}`, 'Copy'))) return;
			await api('POST', `/api/skills/${skill.id}/sync`, { machineId: to, approve: true });
			ui.notify('Skill copied');
			await load();
		});
	}

	const has = (scope: 'project' | 'workflow', targetId: string) => assignments.some((a) => a.skillId === selected && a.scope === scope && a.targetId === targetId);
	const assign = (scope: 'project' | 'workflow', targetId: string, on: boolean) =>
		attempt(async () => (assignments = await api('POST', `/api/skills/${selected}/assign`, { scope, targetId, on })));
	const update = (patch: object) =>
		attempt(async () => {
			await api('PUT', `/api/skills/${selected}`, patch);
			await load();
			detail = await api('GET', `/api/skills/${selected}`);
		});
</script>

<div class="flex h-full max-md:flex-col">
	<aside class="bg-surface border-border flex w-72 shrink-0 flex-col border-r max-md:h-52 max-md:w-full max-md:border-b">
		<div class="flex flex-col gap-2 p-2">
			<input class="control" placeholder="Search skills" aria-label="Search skills" bind:value={filter} />
			<div class="flex gap-2">
				<Button size="sm" variant="outline" onclick={discover}>Find skills</Button>
				<Button size="sm" variant="outline" onclick={create}>New skill</Button>
			</div>
		</div>
		<div class="min-h-0 flex-1 overflow-auto px-2 pb-2">
			{#each shown as skill (skill.id)}
				<button class="row flex-col items-start !gap-0 !py-1.5" aria-current={selected === skill.id} onclick={() => open(skill.id)}>
					<span class="font-medium">{skill.name}{skill.enabled ? '' : ' (disabled)'}</span>
					<span class="hint text-xs">{skill.scope} · {ui.machineName(skill.machineId)}{skill.category ? ` · ${skill.category}` : ''}{skill.duplicateOf.length ? ' · duplicate name or content' : ''}</span>
				</button>
			{:else}
				<p class="hint p-2">No skills listed yet.</p>
			{/each}
		</div>
	</aside>
	<div class="min-w-0 flex-1 overflow-auto p-6">
		{#if detail}
			{const skill = $derived(detail.skill)}
			<div class="mx-auto flex max-w-4xl flex-col gap-3">
				<div class="flex flex-wrap items-center gap-2">
					<h1 class="text-base font-semibold">{skill.name}</h1>
					<span class="flex-1"></span>
					<label class="flex items-center gap-1"><input type="checkbox" checked={skill.enabled} onchange={(e) => update({ enabled: e.currentTarget.checked })} /> Enabled</label>
					<label class="flex items-center gap-1">Category <input class="control w-32" value={skill.category} onchange={(e) => update({ category: e.currentTarget.value })} /></label>
					{#if skill.scope !== 'registry'}<Button size="xs" variant="outline" onclick={() => attempt(async () => (await api('POST', `/api/skills/${skill.id}/import`), await load(), ui.notify('Copied into the registry; the original is unchanged')))}>Import copy</Button>{/if}
					{#if ui.machines.length > 1}
						<select class="control" aria-label="Copy to machine" onchange={(e) => (e.currentTarget.value && sync(e.currentTarget.value), (e.currentTarget.value = ''))}>
							<option value="">Sync to machine…</option>
							{#each ui.machines.filter((m) => m.id !== skill.machineId) as m (m.id)}<option value={m.id}>{m.name}</option>{/each}
						</select>
					{/if}
					<Button size="xs" variant="destructive" onclick={remove}>Delete</Button>
				</div>
				<p>{skill.description}</p>
				<p class="mono hint break-all">{skill.path}{skill.realPath !== skill.path ? ` → ${skill.realPath}` : ''}</p>
				<div class="flex flex-wrap gap-2">
					{#each PROVIDERS as provider (provider)}
						{const c = $derived(skill.compatibility[provider])}
						<div class="card flex-1">
							<p class="font-medium">{PROVIDER_LABEL[provider]} <span class="hint font-normal">{c.level === 'ok' ? 'works as is' : 'needs adapting'}</span></p>
							{#each c.notes as note (note)}<p class="hint">{note}</p>{/each}
						</div>
					{/each}
				</div>
				{#if skill.hasScripts}<p>This skill contains scripts. They are never run automatically.</p>{/if}

				<div class="card flex flex-col gap-1">
					<p class="font-medium">Assignments</p>
					<div class="flex flex-wrap gap-x-4">
						<span class="hint">Projects:</span>
						{#each ui.projects as project (project.id)}
							<label class="flex items-center gap-1"><input type="checkbox" checked={has('project', project.id)} onchange={(e) => assign('project', project.id, e.currentTarget.checked)} />{project.name}</label>
						{/each}
					</div>
					<div class="flex flex-wrap gap-x-4">
						<span class="hint">Workflows:</span>
						{#each workflows as workflow (workflow.id)}
							<label class="flex items-center gap-1"><input type="checkbox" checked={has('workflow', workflow.id)} onchange={(e) => assign('workflow', workflow.id, e.currentTarget.checked)} />{workflow.name}</label>
						{/each}
					</div>
					<p class="hint">Assign to a single agent in the Team panel of a task or preset.</p>
				</div>

				<div class="flex flex-wrap items-center gap-2">
					<select class="control" aria-label="Skill file" value={file} onchange={(e) => open(skill.id, e.currentTarget.value)}>
						{#each detail.files as f (f.path)}<option value={f.path}>{f.path}</option>{/each}
						{#if !detail.files.some((f) => f.path === file)}<option value={file}>{file} (new)</option>{/if}
					</select>
					<form class="flex gap-1" onsubmit={addFile}>
						<input class="control" placeholder="new/file.md" aria-label="New file path" bind:value={newFile} />
						<Button size="xs" variant="outline" type="submit">Add file</Button>
					</form>
					<span class="flex-1"></span>
					<Button size="sm" disabled={content === saved} onclick={save}>Save</Button>
				</div>
				<textarea class="control mono min-h-80" aria-label="File content" spellcheck="false" bind:value={content}></textarea>
			</div>
		{:else}
			<div class="mx-auto flex max-w-4xl flex-col gap-4">
				<PageHeader title="Skills" description="A skill is a folder of instructions you can give to an agent. Existing ones are used where they are, never moved." />
				<EmptyState icon={BookOpen} title={shown.length ? 'Choose a skill on the left' : 'Find the skills you already have'} text={shown.length ? 'Preview it, then give it to a project or a saved team.' : `Looks through the skill folders on ${ui.machine?.name} without changing them.`}>
					{#if !shown.length}<Button onclick={discover}>Find skills</Button>{/if}
				</EmptyState>
			</div>
		{/if}
	</div>
</div>
