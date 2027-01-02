import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig, type Config } from './config.ts';
import { Changes } from './engine/changes.ts';
import { Engine } from './engine/engine.ts';
import { TurnRunner } from './engine/runner.ts';
import { openDatabase } from './db/index.ts';
import { Workflows } from './harness/workflows.ts';
import { Files } from './files/service.ts';
import { Machines } from './hosts/registry.ts';
import { registerCore } from './http/api-core.ts';
import { registerLibrary } from './http/api-library.ts';
import { registerResources } from './http/api-resources.ts';
import { registerRuns } from './http/api-runs.ts';
import { Router } from './http/router.ts';
import { createHttpServer } from './http/server.ts';
import { createMcpHandler } from './mcp/server.ts';
import { smtp } from './notifications/smtp.ts';
import { Notifications, sendmail, type MailTransport } from './notifications/service.ts';
import { Governor, type Sampler } from './resources/governor.ts';
import { Housekeeper } from './resources/housekeeper.ts';
import { Isolation } from './resources/isolation.ts';
import { LocalSampler } from './resources/sample.ts';
import { readSettings } from './resources/settings.ts';
import { Auth } from './security/auth.ts';
import { redact } from './security/redact.ts';
import { Skills } from './skills/service.ts';
import { Bus, Store } from './store.ts';
import { Terminals } from './terminals/service.ts';

export interface App {
	config: Config;
	store: Store;
	auth: Auth;
	machines: Machines;
	files: Files;
	terminals: Terminals;
	runner: TurnRunner;
	skills: Skills;
	workflows: Workflows;
	changes: Changes;
	engine: Engine;
	isolation: Isolation;
	governor: Governor;
	housekeeper: Housekeeper;
	mcp(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
	log(message: string): void;
}

export function createApp(config: Config = loadConfig(), options: { mail?: MailTransport | null; sampler?: Sampler } = {}) {
	const db = openDatabase(config.home);
	const store = new Store(db, new Bus());
	const isolation = new Isolation(() => readSettings(store), config.resourceGuard, config.workerSlice);
	const machines = new Machines(store, config, isolation);
	machines.ensureLocal();
	const workflows = new Workflows(store, config.home);
	workflows.seed();
	const runner = new TurnRunner(store, machines);
	const terminals = new Terminals(store, machines, process.env.AW_TMUX_SOCKET || 'agent-workspace');
	const skills = new Skills(store, machines, config.home);
	const changes = new Changes(store, machines);
	const governor = new Governor(store, machines, isolation, options.sampler ?? new LocalSampler(config.home), config.resourceGuard);
	const engine = new Engine({ store, machines, runner, skills, workflows, terminals, changes, governor });
	const housekeeper = new Housekeeper(store, governor, engine, config.home);
	const app: App = {
		config,
		store,
		auth: new Auth(config),
		machines,
		files: new Files(machines),
		terminals,
		runner,
		skills,
		workflows,
		changes,
		engine,
		isolation,
		governor,
		housekeeper,
		mcp: (req, res) => mcp(req, res),
		log: (message) => console.error(redact(message))
	};
	const mcp = createMcpHandler(app);
	const router = new Router();
	registerCore(app, router);
	registerLibrary(app, router);
	registerRuns(app, router);
	registerResources(app, router);
	const mail = options.mail === undefined ? smtp(config.home) ?? sendmail(process.env) : options.mail;
	const notifications = new Notifications(store, mail, app.log);
	notifications.register(router);
	const server = createHttpServer(app, router);
	// Work from an earlier process is picked up once we know where we listen.
	server.once('listening', () => {
		const address = server.address();
		if (address && typeof address === 'object') engine.mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
		engine.recover();
		housekeeper.start();
		void terminals.refreshAll().catch((error: Error) => app.log(error.message));
	});
	return {
		app,
		server,
		async close() {
			notifications.close();
			housekeeper.close();
			governor.shutdown();
			engine.shutdown();
			runner.shutdown();
			machines.shutdown();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
			db.$client.close();
		}
	};
}
