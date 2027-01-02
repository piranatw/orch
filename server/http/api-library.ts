// Skills and workflow presets.

import type { IncomingMessage } from 'node:http';
import type { App } from '../app.ts';
import { parseDefinition } from '../harness/workflows.ts';
import { httpError, type Router } from './router.ts';

export function registerLibrary(app: App, router: Router): void {
	const { skills, workflows, store } = app;

	router.add('GET', '/api/skills', () => ({ skills: skills.list(), assignments: skills.assignments() }));
	router.add('POST', '/api/skills/discover', ({ body }) => skills.discover(String(body.machineId ?? 'local')));
	router.add('POST', '/api/skills', ({ body }) => skills.create(String(body.name ?? ''), String(body.description ?? ''), body.body));
	router.add('GET', '/api/skills/:id', ({ params }) => skills.detail(params.id));
	router.add('GET', '/api/skills/:id/file', ({ params, query }) => skills.readFile(params.id, query.get('path') ?? ''));
	router.add('PUT', '/api/skills/:id/file', ({ params, body }) =>
		skills.save(params.id, String(body.path ?? ''), String(body.content ?? ''), body.approve === true));
	router.add('PUT', '/api/skills/:id', ({ params, body }) => skills.update(params.id, body));
	router.add('POST', '/api/skills/:id/assign', ({ params, body }) => {
		skills.assign(params.id, body.scope, String(body.targetId ?? ''), body.on !== false);
		return skills.assignments();
	});
	router.add('POST', '/api/skills/:id/import', ({ params }) => skills.import(params.id));
	router.add('POST', '/api/skills/:id/delete', ({ params, body }) => skills.remove(params.id, body.approve === true));
	router.add('POST', '/api/skills/:id/sync', ({ params, body }) => {
		const to = String(body.machineId ?? '');
		if (!to) throw httpError(400, 'Choose a destination machine');
		return body.preview ? skills.previewSync(params.id, to) : skills.sync(params.id, to, body.approve === true);
	});
	router.add('POST', '/api/sessions/:id/available-skills', async ({params}) => {
		const session = store.session(params.id);
		if (!session) throw httpError(404, 'Unknown agent');
		await skills.discover(session.machineId);
		return skills.available(params.id).map(({name, description}) => ({name, description}));
	});
	router.add('GET', '/api/sessions/:id/skills', ({ params }) => skills.forSessionRecord(params.id));

	router.add('GET', '/api/workflows', () => workflows.list());
	router.add('GET', '/api/workflows/export', () => workflows.export());
	// Presets may carry verification commands, which run on the machine.
	const guard = (req: IncomingMessage, definitions: unknown[]) => {
		const runsCommands = definitions.some((d) => parseDefinition(d).policies.checkCommands.length > 0);
		if (runsCommands && !app.auth.terminalUnlocked(req)) {
			throw httpError(423, 'Unlock terminals first: verification commands run on the machine');
		}
	};
	router.add('POST', '/api/workflows/import', ({ req, body }) => {
		if (Array.isArray(body.workflows)) guard(req, body.workflows.map((w: { definition: unknown }) => w.definition));
		return workflows.import(body);
	});
	router.add('POST', '/api/workflows', ({ req, body }) => {
		guard(req, [body.definition]);
		return workflows.create(body.name, body.description, body.definition);
	});
	router.add('GET', '/api/workflows/:id', ({ params, query }) => workflows.get(params.id, Number(query.get('version')) || undefined));
	router.add('PUT', '/api/workflows/:id', ({ req, params, body }) => {
		guard(req, [body.definition]);
		return workflows.save(params.id, body as never);
	});
	router.add('DELETE', '/api/workflows/:id', ({ params }) => (workflows.delete(params.id), { ok: true }));

	router.add('GET', '/api/harness/roles', () => workflows.roleDefaults());
	router.add('PUT', '/api/harness/roles', ({ body }) => workflows.setRoleDefaults(body));

	// Anything unexpected in the database reads as the default chat.
	const chatMode = () => (store.setting<unknown>('chatMode', 'desktop') === 'terminal' ? 'terminal' : 'desktop');
	router.add('GET', '/api/settings', () => ({
		providerDefaults: store.setting('providerDefaults', {}),
		memoryInPrompts: store.setting('memoryInPrompts', true),
		chatMode: chatMode()
	}));
	router.add('PUT', '/api/settings', ({ body }) => {
		// Checked first, so a rejected request saves nothing.
		if ('chatMode' in body && body.chatMode !== 'desktop' && body.chatMode !== 'terminal') throw httpError(400, 'Invalid chat mode');
		if (body.providerDefaults) store.setSetting('providerDefaults', body.providerDefaults);
		if (typeof body.memoryInPrompts === 'boolean') store.setSetting('memoryInPrompts', body.memoryInPrompts);
		if ('chatMode' in body) store.setSetting('chatMode', body.chatMode);
		return { ok: true, chatMode: chatMode() };
	});
}
