// TEST FIXTURE, NOT A LIVE AGENT.
// Stands in for codex, agy and claude by emitting the event shapes recorded from
// codex-cli 0.177.4, agy 1.5.28 and Claude Code 2.1.358.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [provider, ...args] = process.argv.slice(2);
const dir = process.env.FIXTURE_DIR;
const readJson = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback);
const control = readJson(join(dir, 'control.json'), {});
const out = (value) => process.stdout.write(JSON.stringify(value) + '\n');

if (args[0] === 'login' || args[0] === 'auth') {
	console.log('fixture account information');
	process.exit(0);
}
if (args.includes('--version')) {
	console.log('0.0.0-fixture');
	process.exit(0);
}
if (args.includes('--help')) {
	console.log('--json --sandbox --skip-git-repo-check --model --config --print --output-format --conversation --mode (accept-edits, auto, plan) --resume --session-id --permission-mode <mode> (choices: "acceptEdits", "auto", "manual", "plan") --mcp-config --effort');
	process.exit(0);
}
if (provider === 'codex' && args[0] === 'debug') {
	console.log(JSON.stringify({ models: [{ slug: 'fixture-codex', display_name: 'Fixture Codex', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }] }));
	process.exit(0);
}
// Like codex-cli 0.180.0, this answers a little later and quits without answering once stdin ends.
if (provider === 'codex' && args[0] === 'app-server') {
	const { createInterface } = await import('node:readline');
	const window = (usedPercent, windowDurationMins, resetsAt) => ({ usedPercent, windowDurationMins, resetsAt });
	const rateLimits = { limitId: 'codex', limitName: null, primary: window(6, 300, 1798839766), secondary: window(7, 10080, 1799289031) };
	const answer = control.quota?.codex ?? { result: { rateLimits, rateLimitsByLimitId: { codex: rateLimits } } };
	if (answer === 'fail') process.exit(1);
	const input = createInterface({ input: process.stdin });
	input.on('line', (line) => {
		const { id, method } = JSON.parse(line);
		if (method === 'initialize') out({ id, result: { userAgent: 'fixture' } });
		if (method === 'account/rateLimits/read') setTimeout(() => out({ id, ...answer }), 200);
	});
	await new Promise((resolve) => input.on('close', resolve));
	process.exit(0);
}
if (provider === 'antigravity' && args[0] === 'models') {
	console.log('gemini-4-neon-medium\tGemini Neon (Medium)\nfixture-neon\tFixture Neon');
	process.exit(0);
}
if (provider === 'antigravity' && args[0] === 'usage') {
	if (control.quota?.antigravity === 'fail') process.exit(1);
	console.log(control.quota?.antigravity ?? 'Gemini Models\tWeekly Limit Remaining\t90%\t2027-01-01T00:00:00Z');
	process.exit(0);
}

if (provider === 'claude' && args.includes('--input-format')) {
	const model = (value, resolvedModel) => ({ value, resolvedModel, supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] });
	out({ type: 'control_response', response: { subtype: 'success', request_id: 'models', response: { models: control.models ?? [model('default', 'claude-opus-5-6'), model('opus', 'claude-opus-5-6'), model('claude-opus-5-5', 'claude-opus-5-5')] } } });
	process.exit(0);
}

const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const prompt = provider === 'antigravity' ? args.find((a) => a.startsWith('--print=')).slice(8) : readFileSync(0, 'utf8');
let resume = null;
if (provider === 'codex' && args[1] === 'resume') resume = args.at(-2);
if (provider === 'claude') resume = after('--resume');
if (provider === 'antigravity') resume = after('--conversation');

const stage = prompt.match(/^STAGE: (\w+)/m)?.[1] ?? 'none';
const role = prompt.match(/^ROLE: (\S+)/m)?.[1] ?? 'none';
const round = Number(prompt.match(/^ROUND: (\d+)/m)?.[1] ?? 0);
const access =
	args.includes('workspace-write') || args.includes('sandbox_mode="workspace-write"') || args.includes('acceptEdits') || args.includes('accept-edits') || (args.includes('--mode') && after('--mode') === 'auto') || (args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'auto' && !args.some((a) => a.startsWith('--disallowedTools=Edit')))
		? 'edit'
		: 'read-only';

mkdirSync(join(dir, 'state'), { recursive: true });
appendFileSync(join(dir, 'invocations.jsonl'), JSON.stringify({ provider, args, cwd: process.cwd(), prompt, stage, role, round, resume, access }) + '\n');

const id = resume ?? (provider === 'claude' ? after('--session-id') : randomUUID());
const statePath = join(dir, 'state', `${provider}-${id}.json`);
if (resume && !existsSync(statePath)) {
	if (provider === 'claude') process.stderr.write(`No conversation found with session ID: ${resume}\n`);
	if (provider === 'codex') process.stderr.write(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${resume}\n`);
	if (provider === 'antigravity') out({ event: 'result', result: { conversation_id: resume, status: 'ERROR', response: '', error: `conversation "${resume}" not found`, usage: { input_tokens: 0, output_tokens: 0 } } });
	process.exit(1);
}
const state = readJson(statePath, { input: 0, cached: 0, output: 0, reasoning: 0, cost: 0, step: 0, turns: 0 });

// One turn's tokens: total input (cache included), cached part, output, reasoning part.
const usage = control.usage?.[role] ?? control.usage?.[provider] ?? { input: 1000, cached: 400, output: 100, reasoning: 20 };

const counterPath = join(dir, 'counters.json');
// Parallel workers share the counters, so update them under a lock and replace the file whole.
const lock = `${counterPath}.lock`;
for (let attempt = 0; ; attempt++) {
	try {
		mkdirSync(lock);
		break;
	} catch (error) {
		if (attempt > 500) throw error;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
const counters = readJson(counterPath, {});
const nth = counters[stage] ?? 0;
counters[stage] = nth + 1;
writeFileSync(`${counterPath}.tmp`, JSON.stringify(counters));
renameSync(`${counterPath}.tmp`, counterPath);
rmdirSync(lock);

const tools = [];
function write(name, content) {
	const path = join(process.cwd(), name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	tools.push({ path, command: null, exit: 0, output: '' });
}
function run(command) {
	let output = '';
	let exit = 0;
	try {
		output = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
	} catch (error) {
		exit = error.status ?? 1;
		output = String(error.stdout ?? '');
	}
	tools.push({ path: null, command, exit, output });
}

const workers = [...prompt.matchAll(/^- worker id: (\S+)/gm)].map((m) => m[1]);
const block = (value) => '```json\n' + JSON.stringify(value) + '\n```';

function defaultReply() {
	const workerFile = control.write?.[role] ?? { [`${role}.txt`]: `round ${round}\n` };
	if (stage === 'intake') return block({ requirements: ['Do the task'], acceptance_criteria: ['Files exist'] });
	if (stage === 'plan') return block({ assignments: workers.map((w) => ({ worker: w, title: `Part for ${w}`, instructions: `Create ${w}.txt`, files: [`${w}.txt`] })) });
	if (stage === 'implement' || stage === 'correct') {
		if (access === 'edit') for (const [name, content] of Object.entries(workerFile)) write(name, typeof content === 'string' ? content : content[Math.min(round, content.length - 1)]);
		run('echo checked');
		return block({ status: 'ready_for_review', summary: `${role} finished round ${round}`, files_changed: Object.keys(workerFile), decisions: [], checks: [{ command: 'echo checked', exit_code: 0 }], risks: [], pending: [] });
	}
	if (stage === 'review') return block({ verdict: 'approved', summary: 'Diff matches the criteria', corrections: [] });
	if (stage === 'verify') return block({ verdict: 'verified', answer: 'All criteria are met. See the diff.', corrections: [] });
	if (stage === 'solo') {
		if (access === 'edit') write('solo.txt', `round ${round}\n`);
		return 'I created solo.txt.';
	}
	// A follow-up edits files only when a test scripts it.
	if (stage === 'message' && access === 'edit') for (const [name, content] of Object.entries(control.write?.[role] ?? {})) write(name, String(content));
	return 'Fixture reply.';
}

const scripted = control.replies?.[`${stage}:${role}`] ?? control.replies?.[stage];
let reply = scripted ? scripted[Math.min(nth, scripted.length - 1)] : null;
if (reply !== null && typeof reply !== 'string') reply = block(reply);
reply ??= defaultReply();

// Delegation through the application's MCP server, as a real agent would do it.
const mcpCalls = control.mcp?.[stage];
if (mcpCalls && nth === 0) {
	const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
	const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
	const config = args.find((a) => a.startsWith('--mcp-config='));
	const url = config
		? Object.values(JSON.parse(config.slice(13)).mcpServers)[0].url
		: args.find((a) => a.startsWith('mcp_servers.agent_workspace.url=')).split('"')[1];
	const client = new Client({ name: 'fixture', version: '0' });
	await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${process.env.AGENT_WORKSPACE_TOKEN}` } } }));
	const results = [];
	for (const call of mcpCalls) {
		const result = await client.callTool({ name: call.name, arguments: call.arguments ?? {} }, undefined, { timeout: 60_000 });
		results.push({ name: call.name, isError: !!result.isError, text: result.content?.[0]?.text });
	}
	appendFileSync(join(dir, 'mcp-results.jsonl'), JSON.stringify({ role, stage, results }) + '\n');
	await client.close();
}

const delay = control.delayMs?.[`${stage}:${role}`] ?? control.delayMs?.[stage] ?? 0;

// Emission ------------------------------------------------------------------
state.turns += 1;
state.input += usage.input;
state.cached += usage.cached;
state.output += usage.output;
state.reasoning += usage.reasoning;
state.cost += 0.01;

const save = () => writeFileSync(statePath, JSON.stringify(state));
const failure = nth === 0 && control.failOnce?.[stage];
const failed = Boolean(failure) || control.fail?.includes(stage) || control.fail?.includes(`${stage}:${role}`);

if (provider === 'codex') {
	out({ type: 'thread.started', thread_id: id });
	save();
	out({ type: 'turn.started' });
	await new Promise((r) => setTimeout(r, delay));
	tools.forEach((tool, i) => {
		if (tool.command) out({ type: 'item.completed', item: { id: `item_${i}`, type: 'command_execution', command: tool.command, aggregated_output: tool.output, exit_code: tool.exit, status: 'completed' } });
		else out({ type: 'item.completed', item: { id: `item_${i}`, type: 'file_change', changes: [{ path: tool.path, kind: 'add' }], status: 'completed' } });
	});
	if (failed) {
		out({ type: 'turn.failed', error: { message: failure || 'Fixture failure' } });
		process.exit(1);
	}
	out({ type: 'item.completed', item: { id: 'item_final', type: 'agent_message', text: reply, phase: 'final_answer' } });
	out({ type: 'turn.completed', usage: { input_tokens: state.input, cached_input_tokens: state.cached, cache_write_input_tokens: 0, output_tokens: state.output, reasoning_output_tokens: state.reasoning } });
}

if (provider === 'claude') {
	const model = after('--model') ?? 'fixture-claude';
	const api = { input_tokens: usage.input - usage.cached, cache_read_input_tokens: usage.cached, cache_creation_input_tokens: 0 };
	out({ type: 'system', subtype: 'init', session_id: id, model, permissionMode: after('--permission-mode'), cwd: process.cwd() });
	save();
	const message = `msg_${state.turns}`;
	tools.forEach((tool, i) => {
		const toolId = `toolu_${state.turns}_${i}`;
		out({ type: 'assistant', session_id: id, parent_tool_use_id: null, message: { id: message, model, content: [{ type: 'tool_use', id: toolId, name: tool.command ? 'Bash' : 'Write', input: tool.command ? { command: tool.command } : { file_path: tool.path } }], usage: { ...api, output_tokens: 3 } } });
		out({ type: 'user', session_id: id, message: { content: [{ type: 'tool_result', tool_use_id: toolId, content: tool.output, is_error: tool.exit !== 0 }] } });
	});
	out({ type: 'rate_limit_event', rate_limit_info: control.quota?.claude ?? { unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1798204200 } } } });
	out({ type: 'assistant', session_id: id, parent_tool_use_id: null, message: { id: `${message}_b`, model, content: [{ type: 'text', text: reply }], usage: { ...api, output_tokens: 3 } } });
	await new Promise((r) => setTimeout(r, delay));
	out({
		type: 'result',
		subtype: failed ? 'error_during_execution' : 'success',
		is_error: failed === true,
		session_id: id,
		result: failed ? failure || 'Fixture failure' : reply,
		total_cost_usd: state.cost,
		usage: { ...api, output_tokens: usage.output, output_tokens_details: { thinking_tokens: usage.reasoning } },
		modelUsage: { [model]: { inputTokens: state.input - state.cached, cacheReadInputTokens: state.cached, cacheCreationInputTokens: 0, outputTokens: state.output, thinkingTokens: state.reasoning, contextWindow: 200000 } }
	});
	process.exit(failed ? 1 : 0);
}

if (provider === 'antigravity') {
	const step = (extra) => out({ event: 'step_update', step_update: { conversation_id: id, step_index: state.step, state: 'DONE', ...extra } });
	const uncached = usage.input - usage.cached;
	out({ event: 'init', conversation_id: id, init: { model: after('--model') ?? 'fixture-neon', cwd: process.cwd(), permission_mode: 'request-review' } });
	step({ step_type: 'user_input' });
	state.step += 1;
	save();
	await new Promise((r) => setTimeout(r, delay));
	for (const tool of tools) {
		step({ step_type: 'tool', tool_name: tool.command ? 'run_command' : 'write_file', tool_info: { parameters: tool.command ? { CommandLine: tool.command } : { Path: tool.path }, output: tool.command ? `Command exited with code ${tool.exit}.\n\n${tool.output}` : '' } });
		state.step += 1;
	}
	if (!failed) {
		step({ step_type: 'agent_response', text_delta: reply, usage: { input_tokens: uncached, cache_read_tokens: usage.cached, output_tokens: usage.output, thinking_tokens: usage.reasoning, total_tokens: uncached + usage.output } });
		state.step += 1;
	}
	save();
	out({ event: 'result', result: { conversation_id: id, status: failed ? 'ERROR' : 'SUCCESS', response: failed ? '' : reply, error: failed ? failure || 'Fixture failure' : undefined, usage: { input_tokens: state.input - state.cached, cache_read_tokens: state.cached, output_tokens: state.output, thinking_tokens: state.reasoning } } });
	process.exit(failed ? 1 : 0);
}
