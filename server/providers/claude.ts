import type { ModelInfo } from '../../shared/types.ts';
import { add, clip, isAuto, num, obj, safeValue, str, type ProviderAdapter, type ProviderEvent } from './types.ts';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MCP = 'agent_workspace';

const ALIASES = ['opus', 'sonnet', 'haiku', 'fable'];
const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

/** "claude-opus-5-6" as "Opus 5.6"; names of another shape stay as they are. */
function modelName(id: string): string {
	const found = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/);
	return found ? `${capital(found[1])} ${found[2]}${found[3] ? `.${found[3]}` : ''}${found[4] ? ' (1M)' : ''}` : id;
}

/** Models from the handshake, after the short names, which always work. */
export function parseClaudeModels(stdout: string): ModelInfo[] {
	const reported = stdout.split('\n').flatMap((line) => {
		try {
			const models = obj(obj(obj(JSON.parse(line)).response).response).models;
			return Array.isArray(models) ? models.map(obj) : [];
		} catch {
			return [];
		}
	});
	const info = (id: string, model?: Record<string, unknown>): ModelInfo => {
		const resolved = str(model?.resolvedModel);
		const levels = Array.isArray(model?.supportedEffortLevels) ? model.supportedEffortLevels.map(String) : EFFORTS;
		return {
			id,
			label: ALIASES.includes(id) ? `${capital(id)} (latest${resolved ? `: ${modelName(resolved)}` : ''})` : modelName(id),
			reasoning: model?.supportsEffort === false ? [] : levels,
			...(resolved ? { resolved } : {})
		};
	};
	const named = reported.filter((m) => str(m.value) && m.value !== 'default' && !ALIASES.includes(str(m.value)));
	return [...ALIASES.map((id) => info(id, reported.find((m) => m.value === id))), ...named.map((m) => info(str(m.value), m))];
}

function normalise(usage: Record<string, unknown>) {
	const read = num(usage.cache_read_input_tokens);
	const creation = num(usage.cache_creation_input_tokens);
	// Claude's input_tokens excludes both cache reads and cache writes.
	const input = add(num(usage.input_tokens), read, creation);
	const output = num(usage.output_tokens);
	return {
		input,
		output,
		cachedInput: read,
		cacheCreation: creation,
		reasoning: num(obj(usage.output_tokens_details).thinking_tokens),
		total: input !== null && output !== null ? input + output : null
	};
}

/** `modelUsage` accumulates over the conversation and includes subagents. */
function sumModels(modelUsage: Record<string, unknown>) {
	const rows = Object.values(modelUsage).map(obj);
	if (!rows.length) return null;
	const sum = (key: string) => add(...rows.map((r) => num(r[key])));
	return {
		input: add(sum('inputTokens'), sum('cacheReadInputTokens'), sum('cacheCreationInputTokens')),
		output: sum('outputTokens'),
		cachedInput: sum('cacheReadInputTokens'),
		cacheCreation: sum('cacheCreationInputTokens'),
		reasoning: sum('thinkingTokens')
	};
}

export const claudeAdapter: ProviderAdapter = {
	id: 'claude',
	capabilities: {
		nativeResume: true,
		structuredEvents: true,
		permissionRequests: true,
		liveInjection: false,
		mcp: 'per-session',
		reasoningSetting: true,
		usage: true,
		cost: true,
		quota: true,
		permissionModes: ['plan', 'edit'],
		notes: [
			'Instructions sent during a turn are queued for the next turn.',
			'Cost is Claude Code’s list-price estimate, not subscription spending.',
			'Allow rules in your own Claude settings still apply.'
		]
	},
	helpChecks: [
		{ args: ['--help'], flags: ['--print', '--output-format', '--resume', '--session-id', '--permission-mode', '--mcp-config', '--effort'] }
	],

	// Auto is Claude Code's own mode with its own safety checks, not a permission bypass.
	permissionModes: (help) => (/--permission-mode <mode>[^]{0,300}?"auto"/.test(help) ? ['plan', 'edit', 'auto'] : ['plan', 'edit']),

	buildTurn(r) {
		const argv = [r.binary, '-p', '--output-format', 'stream-json', '--verbose'];
		if (r.model) argv.push('--model', safeValue(r.model, 'model'));
		if (r.reasoning) argv.push('--effort', safeValue(r.reasoning, 'reasoning effort'));
		if (r.resume) argv.push('--resume', safeValue(r.resume, 'session id'));
		else argv.push('--session-id', r.newSessionId);
		if (r.access === 'edit') argv.push('--permission-mode', 'acceptEdits');
		else if (r.access === 'auto') argv.push('--permission-mode', 'auto');
		else {
			// While planning there are no shell tools at all, so nothing can write by that route.
			const off = r.access === 'plan' || r.access === 'coordinate-auto' ? 'Edit,Write,NotebookEdit,Bash,Monitor' : 'Edit,Write,NotebookEdit';
			argv.push('--permission-mode', isAuto(r.access) ? 'auto' : 'manual', `--disallowedTools=${off}`);
		}
		for (const dir of r.addDirs) argv.push(`--add-dir=${dir}`);
		const env: Record<string, string> = {};
		if (r.mcp) {
			const config = {
				mcpServers: {
					[MCP]: { type: 'http', url: r.mcp.url, headers: { Authorization: 'Bearer ${AGENT_WORKSPACE_TOKEN}' } }
				}
			};
			argv.push(`--mcp-config=${JSON.stringify(config)}`, '--permission-prompt-tool', `mcp__${MCP}__approve`, `--allowedTools=mcp__${MCP}`);
			env.AGENT_WORKSPACE_TOKEN = r.mcp.token;
			// Waiting for a person to answer a permission request must not time out.
			env.MCP_TOOL_TIMEOUT = '3600000';
		}
		return { argv, stdin: r.prompt, env };
	},

	buildInteractive(r) {
		const argv = [r.binary];
		if (r.model) argv.push('--model', safeValue(r.model, 'model'));
		if (r.reasoning) argv.push('--effort', safeValue(r.reasoning, 'reasoning effort'));
		if (r.resume) argv.push('--resume', safeValue(r.resume, 'session id'));
		else argv.push('--session-id', r.newSessionId);
		return { argv, nativeSessionId: r.resume ?? r.newSessionId };
	},

	createParser({ turnId, resumed, baseline }) {
		let lastText = '';
		let model = '';
		let lastContext: number | null = null;
		const tools = new Map<string, { name: string; command?: string; path?: string }>();
		const prefix = `claude:${turnId}:m:`;

		return {
			push(line) {
				const out: ProviderEvent[] = [];
				const type = str(line.type);
				const fromSubagent = Boolean(line.parent_tool_use_id);
				if (type === 'system' && line.subtype === 'init') {
					model = str(line.model);
					out.push({
						kind: 'session',
						nativeSessionId: str(line.session_id),
						model,
						permissionMode: str(line.permissionMode) || undefined
					});
				} else if (type === 'assistant') {
					const message = obj(line.message);
					const id = str(message.id);
					const content = Array.isArray(message.content) ? message.content.map(obj) : [];
					for (const block of content) {
						if (block.type === 'text' && str(block.text).trim()) {
							if (!fromSubagent) lastText = str(block.text);
							out.push({ kind: 'message', key: `${turnId}:${id}`, text: str(block.text) });
						} else if (block.type === 'tool_use') {
							const input = obj(block.input);
							const tool = {
								name: str(block.name),
								command: str(input.command) || undefined,
								path: str(input.file_path ?? input.notebook_path) || undefined
							};
							tools.set(str(block.id), tool);
							out.push({ kind: 'tool', key: `${turnId}:${str(block.id)}`, status: 'started', ...tool });
						}
					}
					if (message.usage) {
						const usage = normalise(obj(message.usage));
						if (!fromSubagent) lastContext = usage.input;
						// Provisional: one row per API message, replaced by the turn result.
						out.push({
							kind: 'usage',
							key: `${prefix}${id}`,
							model: str(message.model),
							usage,
							contextUsed: lastContext,
							final: false,
							raw: obj(message.usage)
						});
					}
				} else if (type === 'user') {
					const content = obj(line.message).content;
					for (const block of Array.isArray(content) ? content.map(obj) : []) {
						if (block.type !== 'tool_result') continue;
						const tool = tools.get(str(block.tool_use_id));
						if (!tool) continue;
						const output =
							typeof block.content === 'string'
								? block.content
								: (Array.isArray(block.content) ? block.content : []).map((c) => str(obj(c).text)).join('\n');
						const failed = block.is_error === true;
						const exit = output.match(/^Exit code (\d+)/);
						out.push({
							kind: 'tool',
							key: `${turnId}:${str(block.tool_use_id)}`,
							...tool,
							status: failed ? 'failed' : 'completed',
							exitCode: tool.command ? (exit ? Number(exit[1]) : failed ? 1 : 0) : null,
							output: clip(output)
						});
					}
				} else if (type === 'rate_limit_event') {
					const windows = obj(obj(line.rate_limit_info).unifiedWindows);
					out.push({
						kind: 'quota',
						windows: Object.entries(windows).map(([name, raw]) => {
							const w = obj(raw);
							const used = num(w.utilization);
							const reset = num(w.resetsAt);
							return {
								name: name.replace(/_/g, ' '),
								usedPercent: used === null ? null : Math.round(used * 1000) / 10,
								remainingPercent: null,
								resetsAt: reset === null ? null : reset * 1000
							};
						})
					});
				} else if (type === 'result') {
					const ok = line.subtype === 'success' && line.is_error !== true;
					const modelUsage = obj(line.modelUsage);
					const cumulative = sumModels(modelUsage);
					const cost = num(line.total_cost_usd);
					const comparable = !resumed || baseline !== null;
					let usage = normalise(obj(line.usage));
					if (cumulative && comparable) {
						const delta = (key: keyof typeof cumulative) => {
							const value = cumulative[key];
							return value === null ? null : Math.max(0, value - (baseline?.[key] ?? 0));
						};
						const input = delta('input');
						const output = delta('output');
						const total = input !== null && output !== null ? input + output : null;
						if (total !== null && total >= (usage.total ?? 0)) {
							usage = {
								input,
								output,
								cachedInput: delta('cachedInput'),
								cacheCreation: delta('cacheCreation'),
								reasoning: delta('reasoning'),
								total
							};
						}
					}
					const window = num(obj(modelUsage[model]).contextWindow);
					// A failed start reports all zeroes, which is not a measurement.
					if (usage.total) {
						out.push({
							kind: 'usage',
							key: `claude:${turnId}:result`,
							replaces: prefix,
							model: model || undefined,
							usage,
							costUsd: cost !== null && comparable ? Math.max(0, cost - (baseline?.costUsd ?? 0)) : null,
							contextUsed: lastContext,
							contextWindow: window,
							final: true,
							raw: { usage: line.usage, modelUsage, total_cost_usd: line.total_cost_usd }
						});
						if (cumulative) out.push({ kind: 'cumulative', snapshot: { ...cumulative, costUsd: cost } });
					}
					const errors = Array.isArray(line.errors) ? line.errors.join('; ') : '';
					const error = ok ? undefined : errors || str(line.result) || str(line.subtype);
					if (error) out.push({ kind: 'error', message: error });
					out.push({ kind: 'result', ok, text: str(line.result) || lastText, error });
				}
				return out;
			}
		};
	},

	isMissingSession: (output) => /No conversation found with session ID/i.test(output),

	async listModels(host, binary) {
		// The handshake used by Claude's own apps reports the account's models; no prompt is sent.
		const argv = [binary, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
		const input = `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`;
		let stdout = '';
		// Now and then it exits before it has answered.
		for (let attempt = 0; attempt < 3 && !stdout.includes('"resolvedModel"'); attempt++) {
			const result = await host.exec(argv, { input, timeoutMs: 20_000 });
			stdout = result.stdout;
			// An older version that does not know these options will not answer later either.
			if (result.code !== 0) break;
		}
		// Not marked as complete: other full model names are accepted too.
		return { models: parseClaudeModels(stdout), listed: false };
	}
};
