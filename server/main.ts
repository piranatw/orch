import { join } from 'node:path';
import { createApp } from './app.ts';

const { app, server, close } = createApp();
const { host, port, home } = app.config;

server.listen(port, host, () => {
	console.log(`Agent Workspace: http://${host.includes(':') ? `[${host}]` : host}:${port}`);
	if (app.config.accessToken) console.log(`Access token file: ${join(home, 'config', 'access-token')}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	// Agent jobs are detached on purpose and keep running.
	process.once(signal, () => void close().then(() => process.exit(0)));
}
