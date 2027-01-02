// What the resource guard sees and decides, and its settings.

import { desc, eq, and, sql } from 'drizzle-orm';
import type { ResourceReport } from '../../shared/resources.ts';
import type { App } from '../app.ts';
import * as t from '../db/schema.ts';
import { saveSettings } from '../resources/settings.ts';
import type { Router } from './router.ts';

export function registerResources(app: App, router: Router): void {
	const { governor, isolation, housekeeper, engine, store } = app;

	router.add('GET', '/api/resources', async (): Promise<ResourceReport> => {
		await governor.refresh();
		const failures = store.db.select({ at: t.events.ts, runId: t.events.runId, payload: t.events.payload }).from(t.events)
			.where(and(eq(t.events.type, 'system'), sql`json_extract(${t.events.payload}, '$.resource') is not null`))
			.orderBy(desc(t.events.id)).limit(20).all();
		return {
			active: governor.active,
			level: governor.level,
			reasons: governor.gauge.reasons,
			sample: governor.sample,
			isolation: isolation.status,
			running: governor.runningCount,
			waiting: engine.waitingForRoom(),
			hosts: await governor.hosts(true),
			decisions: governor.decisions().slice(0, 50),
			failures: failures.map((f) => ({ at: f.at, runId: f.runId, message: String(f.payload.message ?? '') })),
			cleanup: housekeeper.last(),
			settings: governor.settings
		};
	});

	// These limits protect the computer, so changing them needs the same unlock as a shell.
	router.add('PUT', '/api/resources/settings', async ({ body }) => {
		const settings = saveSettings(store, body);
		await isolation.reload();
		await governor.refresh(0);
		engine.wakeHeld();
		return settings;
	}, { terminal: true });

	router.add('POST', '/api/resources/cleanup', () => housekeeper.run());
}
