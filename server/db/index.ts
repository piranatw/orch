import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { join } from 'node:path';
import { APP_ROOT } from '../config.ts';
import * as schema from './schema.ts';

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

export function openDatabase(home: string): Db {
	const sqlite = new Database(join(home, 'workspace.db'));
	sqlite.pragma('journal_mode = WAL');
	sqlite.pragma('foreign_keys = ON');
	sqlite.pragma('busy_timeout = 5000');
	// The write-ahead log shrinks again after a large write.
	sqlite.pragma('journal_size_limit = 8388608');
	const db = drizzle(sqlite, { schema }) as Db;
	migrate(db, { migrationsFolder: join(APP_ROOT, 'server/db/migrations') });
	return db;
}

export { schema };
