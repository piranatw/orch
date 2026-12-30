// Skills are referenced where they already live. Nothing existing is changed without
// a verified backup and an explicit approval, and scripts are never executed.

import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { posix } from 'node:path';
import { PROVIDERS, type Provider, type Skill, type SkillAssignment } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import type { Machines } from '../hosts/registry.ts';
import type { Host } from '../hosts/types.ts';
import { isDenied } from '../security/paths.ts';
import { newId, type Store } from '../store.ts';

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const MAX_FILES = 200;
const MAX_FILE = 512 * 1024;
const INLINE_LIMIT = 24_000;

const CLAUDE_ONLY: [RegExp, string][] = [
	[/\b(AskUserQuestion|TodoWrite|ExitPlanMode|EnterPlanMode|SendMessage)\b|\b(Task|Agent|Skill) tool\b/, 'Names Claude Code tools'],
	[/^allowed-tools:/m, 'Uses the allowed-tools frontmatter'],
	[/\$ARGUMENTS\b/, 'Expects slash-command arguments ($ARGUMENTS)'],
	[/(^|\s)!`[^`]+`/, 'Uses inline command injection (!`cmd`)'],
	[/\bmcp__\w+/, 'Depends on specific MCP tools'],
	[/~\/\.claude\//, 'Refers to files under ~/.claude']
];

export function compatibility(body: string): Skill['compatibility'] {
	const claudeNotes = CLAUDE_ONLY.filter(([pattern]) => pattern.test(body)).map(([, note]) => note);
	const codexNotes = /~\/\.codex\/|\bapply_patch\b/.test(body) ? ['Refers to Codex-specific tools or files'] : [];
	const rate = (notes: string[]) => ({ level: notes.length ? ('adapt' as const) : ('ok' as const), notes });
	return { claude: rate(codexNotes), codex: rate(claudeNotes), antigravity: rate(claudeNotes) };
}

export function frontmatter(text: string): { name: string; description: string } {
	const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
	const field = (key: string) => {
		const match = block.match(new RegExp(`^${key}:[ \\t]*(.*)$((?:\\r?\\n[ \\t]+.*)*)`, 'm'));
		if (!match) return '';
		const value = `${/^[>|][-+]?$/.test(match[1]) ? '' : match[1]} ${match[2]}`.replace(/\s+/g, ' ').trim();
		return value.replace(/^["']|["']$/g, '');
	};
	return { name: field('name'), description: field('description') };
}

interface SkillFile {
	rel: string;
	data: Buffer;
}

async function readTree(host: Host, dir: string): Promise<SkillFile[]> {
	const files: SkillFile[] = [];
	const walk = async (relative: string, depth: number) => {
		if (depth > 4 || files.length >= MAX_FILES) return;
		for (const entry of await host.list(posix.join(dir, relative))) {
			const rel = posix.join(relative, entry.name);
			if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store' || isDenied(entry.path)) continue;
			if (entry.type === 'dir') await walk(rel, depth + 1);
			else if (entry.type === 'file' && entry.size <= MAX_FILE) files.push({ rel, data: await host.readFile(entry.path, MAX_FILE) });
		}
	};
	await walk('', 0);
	return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function treeHash(files: SkillFile[]): string {
	const hash = createHash('sha256');
	for (const file of files) hash.update(`${file.rel}\0${file.data.length}\0`).update(file.data);
	return hash.digest('hex').slice(0, 32);
}

const hasScripts = (files: SkillFile[]) => files.some((f) => /(^|\/)scripts\/|\.(sh|py|js|mjs|ts|rb)$/.test(f.rel));

function safeRelative(rel: string): string {
	const normal = posix.normalize(rel);
	if (!rel || posix.isAbsolute(normal) || normal === '..' || normal.startsWith('../')) throw fail('Invalid file path', 403);
	return normal;
}

export class Skills {
	constructor(
		private store: Store,
		private machines: Machines,
		private home: string
	) {}

	private get registry() {
		return posix.join(this.home, 'skills');
	}

	private async roots(machineId: string) {
		const host = this.machines.host(machineId);
		const home = await host.home();
		const roots: { dir: string; scope: Skill['scope']; source: string }[] = [
			{ dir: posix.join(home, '.claude/skills'), scope: 'user', source: '~/.claude/skills' },
			{ dir: posix.join(home, '.agents/skills'), scope: 'user', source: '~/.agents/skills' },
			{ dir: posix.join(home, '.codex/skills'), scope: 'user', source: '~/.codex/skills' }
		];
		if (host.machine.kind === 'local') roots.push({ dir: this.registry, scope: 'registry', source: 'Application registry' });
		for (const project of this.store.db.select().from(t.projects).where(eq(t.projects.machineId, machineId)).all()) {
			for (const sub of ['.claude/skills', '.agents/skills']) {
				roots.push({ dir: posix.join(project.path, sub), scope: 'project', source: `${project.name}/${sub}` });
			}
		}
		return roots;
	}

	/** Reads what exists; it never writes to a skill folder. */
	async discover(machineId: string): Promise<Skill[]> {
		const host = this.machines.host(machineId);
		const seen = new Map<string, string>();
		const found: (typeof t.skills.$inferInsert)[] = [];
		for (const root of await this.roots(machineId)) {
			if ((await host.stat(root.dir))?.type !== 'dir') continue;
			for (const entry of await host.list(root.dir)) {
				if (entry.name.startsWith('.')) continue;
				const manifest = posix.join(entry.path, 'SKILL.md');
				if (!(await host.stat(manifest).catch(() => null))) continue;
				const realPath = await host.realpath(entry.path);
				// One folder linked from several places is one skill.
				if (seen.has(realPath)) continue;
				seen.set(realPath, entry.path);
				const files = await readTree(host, realPath);
				const body = files.find((f) => f.rel === 'SKILL.md')?.data.toString('utf8') ?? '';
				const meta = frontmatter(body);
				found.push({
					id: newId('sk'),
					machineId,
					name: meta.name || entry.name,
					description: meta.description,
					path: entry.path,
					realPath,
					scope: root.scope,
					source: root.source,
					hash: treeHash(files),
					hasScripts: hasScripts(files),
					compatibility: compatibility(body)
				});
			}
		}
		const known = this.store.db.select().from(t.skills).where(eq(t.skills.machineId, machineId)).all();
		for (const skill of found) {
			const existing = known.find((k) => k.path === skill.path);
			if (existing) {
				const { id: _id, ...update } = skill;
				this.store.db.update(t.skills).set(update).where(eq(t.skills.id, existing.id)).run();
			} else this.store.db.insert(t.skills).values(skill).run();
		}
		const gone = known.filter((k) => !found.some((f) => f.path === k.path)).map((k) => k.id);
		if (gone.length) this.store.db.delete(t.skills).where(inArray(t.skills.id, gone)).run();
		this.store.bus.publish({ topic: 'skill', id: machineId });
		return this.list().filter((s) => s.machineId === machineId);
	}

	list(): Skill[] {
		const rows = this.store.db.select().from(t.skills).all();
		return rows
			.map((row) => ({
				...row,
				compatibility: row.compatibility as Skill['compatibility'],
				duplicateOf: rows
					.filter((o) => o.id !== row.id && o.machineId === row.machineId && (o.name === row.name || o.hash === row.hash))
					.map((o) => o.path)
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	get(id: string): Skill {
		const skill = this.list().find((s) => s.id === id);
		if (!skill) throw fail('Unknown skill', 404);
		return skill;
	}

	async detail(id: string) {
		const skill = this.get(id);
		const files = await readTree(this.machines.host(skill.machineId), skill.realPath);
		return {
			skill,
			files: files.map((f) => ({ path: f.rel, size: f.data.length })),
			content: files.find((f) => f.rel === 'SKILL.md')?.data.toString('utf8') ?? '',
			assignments: this.assignments().filter((a) => a.skillId === id)
		};
	}

	async readFile(id: string, rel: string) {
		const skill = this.get(id);
		const host = this.machines.host(skill.machineId);
		const path = await host.realpath(posix.join(skill.realPath, safeRelative(rel)));
		if (!path.startsWith(`${skill.realPath}/`) || isDenied(path)) throw fail('Outside the skill folder', 403);
		return { path: rel, content: (await host.readFile(path, MAX_FILE)).toString('utf8') };
	}

	/** Copies the folder to the management server and checks the copy byte for byte. */
	private async backup(skill: Skill): Promise<string> {
		const files = await readTree(this.machines.host(skill.machineId), skill.realPath);
		const local = this.machines.host('local');
		const target = posix.join(this.home, 'backups', 'skills', `${posix.basename(skill.realPath)}-${Date.now()}`);
		await this.copy(local, target, files);
		if (treeHash(await readTree(local, target)) !== treeHash(files)) throw fail('Backup could not be verified; nothing was changed', 500);
		return target;
	}

	private async copy(host: Host, target: string, files: SkillFile[]) {
		await host.mkdir(target);
		for (const file of files) {
			await host.mkdir(posix.dirname(posix.join(target, file.rel)));
			await host.writeFile(posix.join(target, file.rel), file.data);
		}
	}

	async save(id: string, rel: string, content: string, approved: boolean) {
		const skill = this.get(id);
		const host = this.machines.host(skill.machineId);
		const path = posix.join(skill.realPath, safeRelative(rel));
		if (isDenied(path)) throw fail('That file is not accessible', 403);
		let backup: string | null = null;
		const existing = await host.stat(path);
		if (existing) {
			const real = await host.realpath(path);
			if (!real.startsWith(`${skill.realPath}/`)) throw fail('Outside the skill folder', 403);
			if (!approved) throw fail('Approval is required to overwrite an existing skill file', 409);
			backup = await this.backup(skill);
		}
		await host.mkdir(posix.dirname(path));
		if (!(await host.realpath(posix.dirname(path))).startsWith(skill.realPath)) throw fail('Outside the skill folder', 403);
		await host.writeFile(path, content);
		await this.discover(skill.machineId);
		return { backup };
	}

	async create(name: string, description: string, body = '') {
		if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw fail('Use lower-case letters, digits and hyphens for the name');
		const host = this.machines.host('local');
		const dir = posix.join(this.registry, name);
		if (await host.stat(dir)) throw fail('A registry skill with that name already exists', 409);
		await host.mkdir(dir);
		await host.writeFile(
			posix.join(dir, 'SKILL.md'),
			`---\nname: ${name}\ndescription: ${description.replace(/\s+/g, ' ')}\n---\n\n${body || `# ${name}\n`}`
		);
		await this.discover('local');
		return this.list().find((s) => s.path === dir)!;
	}

	/** Copies a skill into the registry. The original stays exactly where it is. */
	async import(id: string) {
		const skill = this.get(id);
		const local = this.machines.host('local');
		const target = posix.join(this.registry, posix.basename(skill.path));
		if (await local.stat(target)) throw fail('The registry already has a skill with that folder name', 409);
		await this.copy(local, target, await readTree(this.machines.host(skill.machineId), skill.realPath));
		await this.discover('local');
		return this.list().find((s) => s.path === target)!;
	}

	async remove(id: string, approved: boolean) {
		const skill = this.get(id);
		if (!approved) throw fail('Approval is required to delete a skill', 409);
		const backup = await this.backup(skill);
		// Removing a link leaves the folder it points to untouched.
		await this.machines.host(skill.machineId).remove(skill.path);
		await this.discover(skill.machineId);
		return { backup };
	}

	update(id: string, patch: { enabled?: boolean; category?: string }) {
		this.get(id);
		const values = {
			...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
			...(typeof patch.category === 'string' ? { category: patch.category.trim() } : {})
		};
		if (Object.keys(values).length) this.store.db.update(t.skills).set(values).where(eq(t.skills.id, id)).run();
		this.store.bus.publish({ topic: 'skill', id });
		return this.get(id);
	}

	assignments(): SkillAssignment[] {
		return this.store.db.select().from(t.skillAssignments).all();
	}

	assign(skillId: string, scope: SkillAssignment['scope'], targetId: string, on: boolean) {
		this.get(skillId);
		if (!['project', 'workflow', 'role'].includes(scope) || !targetId) throw fail('Invalid assignment');
		const table = t.skillAssignments;
		if (on) this.store.db.insert(table).values({ skillId, scope, targetId }).onConflictDoNothing().run();
		else this.store.db.delete(table).where(and(eq(table.skillId, skillId), eq(table.scope, scope), eq(table.targetId, targetId))).run();
		this.store.bus.publish({ topic: 'skill', id: skillId });
	}

	private async plan(id: string, toMachine: string) {
		const skill = this.get(id);
		if (skill.machineId === toMachine) throw fail('Choose another machine');
		const source = await readTree(this.machines.host(skill.machineId), skill.realPath);
		const host = this.machines.host(toMachine);
		const target = posix.join(await host.home(), '.claude/skills', posix.basename(skill.path));
		const existing = (await host.stat(target)) ? await readTree(host, await host.realpath(target)) : [];
		const files = source.map((file) => {
			const other = existing.find((e) => e.rel === file.rel);
			const state = !other ? 'new' : other.data.equals(file.data) ? 'same' : 'conflict';
			return { path: file.rel, state };
		});
		return { skill, source, host, target, files };
	}

	async previewSync(id: string, toMachine: string) {
		const { target, files } = await this.plan(id, toMachine);
		return { target, files, conflicts: files.filter((f) => f.state === 'conflict').length };
	}

	async sync(id: string, toMachine: string, approved: boolean) {
		const { skill, source, host, target, files } = await this.plan(id, toMachine);
		let backup: string | null = null;
		if (files.some((f) => f.state === 'conflict')) {
			if (!approved) throw fail('Files differ on the destination. Review the preview and approve the overwrite.', 409);
			backup = await this.backup({ ...skill, machineId: toMachine, realPath: await host.realpath(target) });
		}
		await this.copy(host, target, source.filter((f) => files.find((x) => x.path === f.rel)?.state !== 'same'));
		await this.discover(toMachine);
		return { target, backup };
	}

	/**
	 * The skills a session receives: those named by its role plus project, workflow and
	 * role assignments. Their text is included in the prompt and recorded per session.
	 */
	async forSession(input: {
		sessionId: string;
		machineId: string;
		provider: Provider;
		roleId: string;
		roleSkills: string[];
		projectId: string | null;
		workflowId: string | null;
	}): Promise<string> {
		const assigned = this.assignments()
			.filter(
				(a) =>
					(a.scope === 'project' && a.targetId === input.projectId) ||
					(a.scope === 'workflow' && a.targetId === input.workflowId) ||
					(a.scope === 'role' && (a.targetId === input.roleId || a.targetId === input.sessionId))
			)
			.map((a) => a.skillId);
		const wanted = new Set([...input.roleSkills, ...assigned]);
		if (!wanted.size || !PROVIDERS.includes(input.provider)) return '';
		const sections: string[] = [];
		for (const skill of this.list()) {
			if (!(wanted.has(skill.id) || wanted.has(skill.name)) || !skill.enabled) continue;
			const host = this.machines.host(skill.machineId);
			const content = (await host.readFile(posix.join(skill.realPath, 'SKILL.md'), MAX_FILE).catch(() => null))?.toString('utf8');
			if (!content) continue;
			const sameMachine = skill.machineId === input.machineId;
			const delivery = sameMachine ? 'instructions in prompt, supporting files readable at its path' : 'instructions in prompt only (stored on another machine)';
			const values = { sessionId: input.sessionId, skillId: skill.id, name: skill.name, hash: skill.hash, delivery, ts: Date.now() };
			this.store.db.insert(t.sessionSkills).values(values).onConflictDoUpdate({ target: [t.sessionSkills.sessionId, t.sessionSkills.skillId], set: values }).run();
			const notes = skill.compatibility[input.provider].notes;
			sections.push(
				[
					`## Skill: ${skill.name}`,
					sameMachine ? `Folder: ${skill.realPath}` : '',
					notes.length ? `Adapt where needed: ${notes.join('; ')}.` : '',
					content.slice(0, INLINE_LIMIT)
				]
					.filter(Boolean)
					.join('\n')
			);
		}
		return sections.length
			? `# Skills assigned to you\nDo not run a skill's scripts unless the task requires it.\n\n${sections.join('\n\n')}`
			: '';
	}

	available(sessionId: string) {
		const session = this.store.session(sessionId);
		if (!session) throw fail('Unknown agent', 404);
		const project = session.projectId ? this.store.db.select().from(t.projects).where(eq(t.projects.id, session.projectId)).get() : null;
		const assigned = new Set(this.forSessionRecord(sessionId).map(s => s.skillId));
		const names = new Map<string, Skill>();
		for (const skill of this.list()) {
			if (!skill.enabled) continue;
			if (!assigned.has(skill.id)) {
				if (skill.machineId !== session.machineId) continue;
				if (skill.scope === 'project' && (!project || project.machineId !== session.machineId || !skill.path.startsWith(project.path + '/'))) continue;
			}
			if (!names.has(skill.name) || skill.scope === 'project' || assigned.has(skill.id)) names.set(skill.name, skill);
		}
		return [...names.values()];
	}

	mentioned(sessionId: string, texts: string[]) {
		const names = new Set(texts.flatMap(text => [...text.matchAll(/(?:^|\s)\$([\w.:-]+)/g)].map(m => m[1])));
		return names.size ? this.available(sessionId).filter(s => names.has(s.name)).map(s => s.id) : [];
	}

	forSessionRecord(sessionId: string) {
		return this.store.db.select().from(t.sessionSkills).where(eq(t.sessionSkills.sessionId, sessionId)).all();
	}
}
