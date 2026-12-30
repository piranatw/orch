// Runs two tiny real workflows with the installed CLIs, in a throwaway folder and with its
// own data directory. It uses your subscription quota. Run: npm run test:live
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_WORKFLOWS, role } from '../server/harness/presets.ts';
import type { Provider, RoleKind, WorkflowDefinition } from '../shared/types.ts';
import { startServer, until } from '../tests/helpers.ts';

const MODELS: Record<Provider, string> = {
	codex: process.env.LIVE_CODEX_MODEL ?? '',
	antigravity: process.env.LIVE_AGY_MODEL ?? 'gemini-4-neon-low',
	claude: process.env.LIVE_CLAUDE_MODEL ?? 'haiku'
};
// Only this exact command is approved if a CLI asks; anything else is denied.
const ALLOWED_COMMAND = 'wc -c greeting.txt';

const server = await startServer();
await server.login(true);
const clis = (await server.api('POST', '/api/machines/local/detect')).data;
for (const cli of clis) console.log(`${cli.provider}: ${cli.available ? cli.version : `UNAVAILABLE ${cli.error}`}`);

const member = (id: string, kind: RoleKind, provider: Provider) => ({ ...role(id, kind, provider, id), model: MODELS[provider] });

async function scenario(label: string, orchestrator: Provider, planner: Provider | null, implementer: Provider, reviewer: Provider) {
	const repo = join(server.root, label);
	mkdirSync(repo);
	const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a]);
	git('init', '-q');
	writeFileSync(join(repo, 'README.md'), 'Scratch project for a live check.\n');
	git('add', '-A');
	git('commit', '-q', '-m', 'base');
	const project = (await server.api('POST', '/api/projects', { machineId: 'local', path: repo })).data.id;

	const definition: WorkflowDefinition = structuredClone(BUILTIN_WORKFLOWS[0].definition);
	definition.team.orchestrator = member('orchestrator', 'orchestrator', orchestrator);
	definition.team.planner = planner ? member('planner', 'planner', planner) : null;
	definition.team.workers = [member('worker-1', 'implementer', implementer)];
	definition.team.reviewer = member('reviewer', 'reviewer', reviewer);
	definition.policies.checkCommands = ['grep -qx hello greeting.txt'];
	definition.policies.maxCorrectionRounds = 1;
	definition.policies.maxRuntimeMinutes = 10;

	const prompt = `Create a file named greeting.txt containing exactly the single line: hello. Then, if you are the implementer, run \`${ALLOWED_COMMAND}\` once. Change nothing else. Keep every reply very short.`;
	const started = await server.api('POST', '/api/runs', { projectId: project, prompt, definition });
	console.log(`\n=== ${label}: ${[orchestrator, planner, implementer, reviewer].filter(Boolean).join(' / ')}`);
	if (started.status !== 200) return console.log('refused:', JSON.stringify(started.data));

	const asked: string[] = [];
	const result = await until(async () => {
		for (const request of (await server.api('GET', '/api/permissions')).data.filter((p: any) => p.status === 'pending')) {
			const allow = request.tool === 'Bash' && request.input?.command === ALLOWED_COMMAND;
			asked.push(`${request.tool} ${JSON.stringify(request.input).slice(0, 160)} → ${allow ? 'allowed' : 'denied'}`);
			await server.api('POST', `/api/permissions/${request.id}`, { allow });
		}
		const { data } = await server.api('GET', `/api/runs/${started.data.id}`);
		return ['completed', 'failed', 'interrupted'].includes(data.run.status) && data;
	}, 12 * 60_000, `${label} to finish`);

	console.log('status:', result.run.status, result.run.blocker ?? '');
	console.log('final answer:', String(result.run.finalAnswer).slice(0, 500));
	for (const session of result.sessions) {
		const u = result.usage.sessions[session.id]?.node;
		console.log(`  ${session.roleKind} ${session.provider} ${session.model || 'default'} [${session.status}] native=${session.nativeSessionId} tokens=${u?.total ?? 'unavailable'} cached=${u?.cachedInput ?? '—'} cost=${u?.costUsd ?? '—'}`);
	}
	console.log('total tokens:', result.usage.total.total, result.usage.total.partial ? '(partial)' : '');
	for (const e of result.evidence) console.log(`evidence round ${e.round}: files=${e.files} checks=${e.checks.map((c: any) => `${c.command} → ${c.exitCode}`)}`);
	console.log('permission requests:', asked.length ? asked : 'none');
	const events = (await server.api('GET', `/api/events?run=${started.data.id}`)).data;
	for (const e of events.filter((e: any) => e.type === 'error')) console.log('  error event:', String(e.payload.message).slice(0, 400));
	const worktree = Object.values(result.workspace.workers ?? {})[0] as { path?: string } | undefined;
	const file = join(worktree?.path ?? repo, 'greeting.txt');
	console.log('file:', existsSync(file) ? JSON.stringify(readFileSync(file, 'utf8')) : 'missing');
}

/** Checks that a CLI reaches the app's tools and that its permission prompt reaches the UI. */
async function tools(provider: 'claude' | 'codex') {
	const repo = join(server.root, `tools-${provider}`);
	mkdirSync(repo);
	const project = (await server.api('POST', '/api/projects', { machineId: 'local', path: repo })).data.id;
	const definition: WorkflowDefinition = structuredClone(BUILTIN_WORKFLOWS[0].definition);
	definition.team = { mode: 'solo', orchestrator: member('orchestrator', 'orchestrator', provider), planner: null, workers: [], reviewer: null, fastPath: false };
	const command = 'node -e "console.log(6*7)"';
	const prompt = `Call the list_agents tool of the agent_workspace MCP server once.${provider === 'claude' ? ` Then run the shell command ${command} once.` : ''} Reply in one short line.`;
	const started = await server.api('POST', '/api/runs', { projectId: project, prompt, definition });
	console.log(`\n=== tools: ${provider}`);
	const asked: string[] = [];
	const result = await until(async () => {
		for (const request of (await server.api('GET', '/api/permissions')).data.filter((p: any) => p.status === 'pending')) {
			const allow = request.tool === 'Bash' && request.input?.command === command;
			asked.push(`${request.tool} ${JSON.stringify(request.input).slice(0, 160)} → ${allow ? 'allowed' : 'denied'}`);
			await server.api('POST', `/api/permissions/${request.id}`, { allow });
		}
		const { data } = await server.api('GET', `/api/runs/${started.data.id}`);
		return ['completed', 'failed', 'interrupted'].includes(data.run.status) && data;
	}, 5 * 60_000, `${provider} tools`);
	const events = (await server.api('GET', `/api/events?run=${started.data.id}`)).data;
	console.log('status:', result.run.status, result.run.blocker ?? '', '| answer:', String(result.run.finalAnswer).slice(0, 300));
	console.log('app tools called:', events.filter((e: any) => e.type === 'mcp').map((e: any) => e.payload.tool));
	console.log('permission requests:', asked.length ? asked : 'none');
	for (const e of events.filter((e: any) => e.type === 'error')) console.log('  error event:', String(e.payload.message).slice(0, 600));
}

try {
	const wanted = process.argv[2];
	if (!wanted || wanted === 'first') await scenario('first', 'codex', 'antigravity', 'claude', 'antigravity');
	if (!wanted || wanted === 'swapped') await scenario('swapped', 'claude', null, 'antigravity', 'codex');
	if (!wanted || wanted === 'tools') {
		await tools('claude');
		await tools('codex');
	}
} finally {
	await server.close();
}
