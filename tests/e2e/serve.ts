// A throwaway server with fixture CLIs for browser tests. Nothing here is live data.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, useFixtures } from '../helpers.ts';

const server = await startServer(4399);
const fixtures = await useFixtures(server);
fixtures.control({});
await server.api('POST', '/api/skills', { name: 'orch-e2e-skill', description: 'Test skill' });

const repo = join(server.root, 'demo');
mkdirSync(repo);
writeFileSync(join(repo, 'notes.txt'), 'first line\n');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args]);
git('init', '-q');
git('add', '-A');
git('commit', '-q', '-m', 'base');

// A folder without Git, to show what is not offered there.
const plain = join(server.root, 'plain');
mkdirSync(plain);

mkdirSync('test-results-e2e', { recursive: true });
writeFileSync('test-results-e2e/server.json', JSON.stringify({ repo, plain, fixtures: fixtures.dir }), { mode: 0o600 });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => void server.close().then(() => process.exit(0)));
}
