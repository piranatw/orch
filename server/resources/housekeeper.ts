// Keeps Orch's own storage small, project by project. It is a small routine and not an AI
// agent: deciding by age and size needs no model, and a model would cost more than it saves.
// It only touches what Orch created, and never unapplied work.

import { execFile } from 'node:child_process';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { copyFileSync, readFileSync, renameSync, statSync, truncateSync } from 'node:fs';
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CleanupReport, ProjectUsage } from '../../shared/resources.ts';
import { TERMINAL_STATUSES } from '../../shared/types.ts';
import * as t from '../db/schema.ts';
import type { Engine } from '../engine/engine.ts';
import type { WorkspaceState } from '../engine/changes.ts';
import type { Store } from '../store.ts';
import type { Governor } from './governor.ts';
import { NO_PROJECT } from './settings.ts';

const KEY = 'housekeeping';
const DAY = 86_400_000;
const LOOK = 60 * 60_000;
const INTERVAL = 6 * LOOK;
const BATCH = 500;
const MAX_LOG = 10 * 1048576;
/** What made a task work, as opposed to what was said and decided. */
const DETAIL = ['tool', 'mcp', 'prompt'];

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

function diskUse(path: string): Promise<number> {
	return new Promise((resolve) => {
		execFile('nice', ['-n', '19', 'du', '-sk', path], { timeout: 60_000, encoding: 'utf8' }, (_error, out) => resolve(Math.round((Number.parseInt(out, 10) || 0) / 1024)));
	});
}

export class Housekeeper {
	private timer: NodeJS.Timeout | null = null;
	private working: Promise<CleanupReport> | null = null;
	private closed = false;

	constructor(
		private store: Store,
		private governor: Governor,
		private engine: Pick<Engine, 'cleanup'>,
		private home: string
	) {}

	start(): void {
		if (!this.governor.active) return;
		this.timer = setInterval(() => this.look(), LOOK);
		this.timer.unref();
		// Not during start-up, when agents are being picked up again.
		setTimeout(() => this.look(), 2 * 60_000).unref();
	}

	private look(): void {
		if (this.closed || !this.governor.active) return;
		const last = this.last()?.at ?? 0;
		if (Date.now() - last >= INTERVAL || this.governor.level === 'critical') void this.run().catch(() => {});
	}

	last(): CleanupReport | null {
		return this.store.setting<CleanupReport | null>(KEY, null);
	}

	run(): Promise<CleanupReport> {
		return (this.working ??= this.clean().finally(() => (this.working = null)));
	}

	private async clean(): Promise<CleanupReport> {
		const report: CleanupReport = { at: Date.now(), removedRows: 0, removedFolders: 0, removedWorktrees: 0, databaseMb: 0, projects: [], problems: [] };
		const attempt = async (what: string, work: () => unknown) => {
			if (this.closed || !this.store.open) return;
			try {
				await work();
			} catch (error) {
				report.problems.push(`${what}: ${(error as Error).message}`);
			}
		};
		for (const project of this.store.db.select({ id: t.projects.id, name: t.projects.name }).from(t.projects).all()) {
			await attempt(project.name, async () => {
				report.removedRows += await this.trim(project.id);
				report.projects.push(await this.measure(project.id, report));
			});
		}
		await attempt('job folders', async () => (report.removedFolders = await this.jobFolders()));
		await attempt('server log', () => this.rotateLog());
		await attempt('database', () => this.compact());
		if (this.closed || !this.store.open) return report;
		report.databaseMb = Math.round(statSync(join(this.home, 'workspace.db')).size / 104857.6) / 10;
		this.store.setSetting(KEY, report);
		this.governor.note('cleanup', `Cleaned up: ${report.removedRows} old records, ${report.removedFolders} job folders, ${report.removedWorktrees} worktrees`);
		return report;
	}

	private policy(projectId: string) {
		const s = this.governor.settings;
		const own = s.projects[projectId] ?? NO_PROJECT;
		return { keepDays: own.keepDays || s.keepDays, removeAppliedAfterDays: own.removeAppliedAfterDays };
	}

	/** Drops the step-by-step detail of old tasks. Requests, answers, reports and usage stay. */
	private async trim(projectId: string): Promise<number> {
		const before = Date.now() - this.policy(projectId).keepDays * DAY;
		const { db } = this.store;
		const old = db.select({ id: t.runs.id }).from(t.runs)
			.where(and(eq(t.runs.projectId, projectId), inArray(t.runs.status, TERMINAL_STATUSES), sql`${t.runs.updatedAt} < ${before}`)).all();
		let removed = 0;
		for (const { id } of old) {
			for (;;) {
				if (this.closed || !this.store.open) return removed;
				// Small batches keep the interface responsive.
				const { changes } = db.delete(t.events).where(inArray(t.events.id,
					db.select({ id: t.events.id }).from(t.events).where(and(eq(t.events.runId, id), inArray(t.events.type, DETAIL))).limit(BATCH))).run();
				removed += changes;
				await pause();
				if (changes < BATCH) break;
			}
			const sessions = db.select({ id: t.sessions.id }).from(t.sessions).where(eq(t.sessions.runId, id));
			removed += db.delete(t.usageRaw).where(inArray(t.usageRaw.sessionId, sessions)).run().changes;
			db.update(t.turns).set({ prompt: '' }).where(and(inArray(t.turns.sessionId, sessions), sql`${t.turns.prompt} <> ''`)).run();
			db.update(t.evidence).set({ diff: '' }).where(and(eq(t.evidence.runId, id), sql`${t.evidence.diff} <> ''`)).run();
			await pause();
		}
		return removed;
	}

	private async measure(projectId: string, report: CleanupReport): Promise<ProjectUsage> {
		const { db } = this.store;
		const { removeAppliedAfterDays } = this.policy(projectId);
		const runs = db.select().from(t.runs).where(eq(t.runs.projectId, projectId)).all();
		const usage: ProjectUsage = { projectId, worktreeMb: 0, finished: [], events: 0 };
		usage.events = db.get<{ n: number }>(sql`select count(*) as n from events where run_id in (select id from runs where project_id = ${projectId})`)?.n ?? 0;
		const present = new Set(await readdir(join(this.home, 'worktrees')).catch(() => [] as string[]));
		for (const run of runs.filter((r) => present.has(r.id))) {
			const state = run.workspaceState as unknown as WorkspaceState;
			const over = TERMINAL_STATUSES.includes(run.status);
			// Everything measured was copied to the checkout, and nothing was done since.
			const applied = Boolean(run.status === 'completed' && state.applied && state.applied === state.measured?.commit);
			if (over && applied && !state.cleanedAt && removeAppliedAfterDays && Date.now() - run.updatedAt > removeAppliedAfterDays * DAY) {
				await this.engine.cleanup(run.id);
				report.removedWorktrees++;
				continue;
			}
			const mb = await diskUse(join(this.home, 'worktrees', run.id));
			usage.worktreeMb += mb;
			if (over && !state.cleanedAt) usage.finished.push({ runId: run.id, title: run.title, mb, applied, endedAt: run.updatedAt });
		}
		return usage;
	}

	/** Raw output of turns that ended while the server could not clean up. */
	private async jobFolders(): Promise<number> {
		const root = join(this.home, 'sessions');
		let removed = 0;
		for (const sessionId of await readdir(root).catch(() => [] as string[])) {
			const session = this.store.session(sessionId);
			const open = this.store.db.select({ id: t.turns.id, status: t.turns.status }).from(t.turns).where(eq(t.turns.sessionId, sessionId)).all();
			if (!session || !open.length || open.some((turn) => !TERMINAL_STATUSES.includes(turn.status))) continue;
			for (const turn of open) {
				const path = join(root, sessionId, turn.id);
				if (!(await stat(path).catch(() => null))) continue;
				await rm(path, { recursive: true, force: true });
				removed++;
			}
			if (TERMINAL_STATUSES.includes(session.status)) {
				await rm(join(root, sessionId, 'runner.sh'), { force: true });
				// Fails, and should, when anything else is in there.
				await rmdir(join(root, sessionId)).catch(() => {});
			}
		}
		return removed;
	}

	/** The log is held open by this process, so it is copied and emptied in place. */
	private rotateLog(): void {
		const path = join(this.home, 'logs', 'server.log');
		const size = (() => {
			try {
				return statSync(path).size;
			} catch {
				return 0;
			}
		})();
		if (size < MAX_LOG) return;
		// Without append mode the next line would leave a hole as large as the old log.
		const flags = Number.parseInt(readFileSync('/proc/self/fdinfo/1', 'utf8').match(/^flags:\s+(\d+)/m)?.[1] ?? '0', 8);
		if (!(flags & 0o2000)) return;
		copyFileSync(path, `${path}.new`);
		renameSync(`${path}.new`, `${path}.1`);
		truncateSync(path, 0);
	}

	/** Returns free pages to the disk, when that is worthwhile and cannot disturb an agent. */
	private compact(): void {
		const db = this.store.db.$client;
		const number = (name: string) => Number(db.pragma(name, { simple: true }));
		const pages = number('page_count');
		const free = number('freelist_count');
		const mb = (count: number) => (count * number('page_size')) / 1048576;
		const room = (this.governor.sample?.diskFreeMb ?? 0) > mb(pages) * 3;
		// VACUUM blocks this process, so very large files are left to a person.
		if (mb(free) > 5 && free > pages / 4 && mb(pages) < 1024 && room && !this.governor.runningCount) db.exec('VACUUM');
		db.pragma('optimize');
		db.pragma('wal_checkpoint(TRUNCATE)');
	}

	close(): void {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
	}
}
