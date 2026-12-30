import { mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type TestServer } from '../helpers.ts';

let s: TestServer;
let projectId = '';
const original = '---\nname: demo-skill\ndescription: >-\n  Demonstrates a folded\n  description.\n---\n\nUse the AskUserQuestion tool. Then run scripts/run.sh.\n';

beforeAll(async () => {
	s = await startServer();
	await s.login();
	// A project skill that is reached through a symlink, like many real setups.
	const real = join(s.root, 'shared/demo-skill');
	mkdirSync(join(real, 'scripts'), { recursive: true });
	writeFileSync(join(real, 'SKILL.md'), original);
	writeFileSync(join(real, 'scripts/run.sh'), `touch "${join(s.root, 'script-ran')}"\n`);
	mkdirSync(join(s.root, '.claude/skills'), { recursive: true });
	symlinkSync(real, join(s.root, '.claude/skills/demo-skill'));
	projectId = (await s.api('POST', '/api/projects', { machineId: 'local', path: s.root })).data.id;
});
afterAll(() => s.close());

const demo = async () => (await s.api('POST', '/api/skills/discover', { machineId: 'local' })).data.find((k: any) => k.name === 'demo-skill');

describe('skills', () => {
	it('discovers existing skills in place with compatibility notes', async () => {
		const skill = await demo();
		expect(skill).toMatchObject({ scope: 'project', description: 'Demonstrates a folded description.', hasScripts: true });
		expect(skill.realPath).toBe(join(s.root, 'shared/demo-skill'));
		expect(skill.compatibility.claude.level).toBe('ok');
		expect(skill.compatibility.codex.level).toBe('adapt');
	});

	it('assigns a skill, delivers it to a session and leaves the original intact', async () => {
		const skill = await demo();
		await s.api('POST', `/api/skills/${skill.id}/assign`, { scope: 'project', targetId: projectId });
		const text = await s.app.skills.forSession({
			sessionId: s.app.store.createSession({ name: 'x', provider: 'codex', machineId: 'local', cwd: s.root, mode: 'managed', roleId: 'r', roleKind: 'implementer' }).id,
			machineId: 'local',
			provider: 'codex',
			roleId: 'r',
			roleSkills: [],
			projectId,
			workflowId: null
		});
		expect(text).toContain('## Skill: demo-skill');
		expect(text).toContain('Adapt where needed');
		expect(readFileSync(join(s.root, 'shared/demo-skill/SKILL.md'), 'utf8')).toBe(original);
		expect(existsSync(join(s.root, 'script-ran'))).toBe(false);
		await s.api('PUT', `/api/skills/${skill.id}`, { enabled: false });
		expect((await demo()).enabled).toBe(false);
	});

	it('requires approval and keeps a verified backup before changing or deleting', async () => {
		const skill = await demo();
		const refused = await s.api('PUT', `/api/skills/${skill.id}/file`, { path: 'SKILL.md', content: 'changed' });
		expect(refused.status).toBe(409);
		expect((await s.api('PUT', `/api/skills/${skill.id}/file`, { path: '../escape', content: 'x', approve: true })).status).toBe(403);
		const saved = await s.api('PUT', `/api/skills/${skill.id}/file`, { path: 'SKILL.md', content: original + 'More.\n', approve: true });
		expect(readFileSync(join(saved.data.backup, 'SKILL.md'), 'utf8')).toBe(original);

		const again = await demo();
		expect((await s.api('POST', `/api/skills/${again.id}/delete`, {})).status).toBe(409);
		const deleted = await s.api('POST', `/api/skills/${again.id}/delete`, { approve: true });
		expect(existsSync(join(deleted.data.backup, 'scripts/run.sh'))).toBe(true);
		expect(existsSync(join(s.root, '.claude/skills/demo-skill'))).toBe(false);
		// Only the link was removed.
		expect(existsSync(join(s.root, 'shared/demo-skill/SKILL.md'))).toBe(true);
	});

	it('creates registry skills', async () => {
		const made = await s.api('POST', '/api/skills', { name: 'house-style', description: 'Our style' });
		expect(made.data).toMatchObject({ scope: 'registry', name: 'house-style' });
		expect((await s.api('POST', '/api/skills', { name: '../bad', description: '' })).status).toBe(400);
	});
});

describe('harness presets', () => {
	it('versions every save and keeps older versions readable', async () => {
		const list = (await s.api('GET', '/api/workflows')).data;
		expect(list.map((w: any) => w.id)).toEqual(expect.arrayContaining(['codex-gemini-claude', 'claude-codex-gemini', 'fast-path', 'solo-claude', 'manual', 'blank']));
		const preset = list.find((w: any) => w.id === 'fast-path');
		const edited = structuredClone(preset.definition);
		edited.team.workers[0].provider = 'codex';
		const saved = await s.api('PUT', '/api/workflows/fast-path', { definition: edited });
		expect(saved.data.version).toBe(2);
		expect((await s.api('GET', '/api/workflows/fast-path?version=1')).data.definition.team.workers[0].provider).toBe('claude');
	});

	it('round-trips export and import, and rejects invalid definitions entirely', async () => {
		const exported = (await s.api('GET', '/api/workflows/export')).data;
		const count = exported.workflows.length;
		const imported = await s.api('POST', '/api/workflows/import', { ...exported, workflows: exported.workflows.slice(0, 2) });
		expect(imported.data).toHaveLength(2);
		const broken = structuredClone(exported);
		broken.workflows[1].definition.team.orchestrator.provider = 'other';
		expect((await s.api('POST', '/api/workflows/import', broken)).status).toBe(400);
		expect((await s.api('GET', '/api/workflows')).data).toHaveLength(count + 2);
		expect((await s.api('DELETE', '/api/workflows/fast-path')).status).toBe(400);
	});
});
