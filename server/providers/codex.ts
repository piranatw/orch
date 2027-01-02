import type { ModelInfo } from '../../shared/types.ts';
import { clip, isAuto, mayWrite, num, obj, safeValue, str, type Access, type ProviderAdapter, type ProviderEvent, type QuotaReading } from './types.ts';

const sandboxFor = (access: Access) => (mayWrite(access) ? 'workspace-write' : 'read-only');

export const codexAdapter: ProviderAdapter = {
	id: 'codex',
	capabilities: {
		nativeResume: true,
		structuredEvents: true,
		permissionRequests: false,
		liveInjection: false,
		mcp: 'per-session',
		reasoningSetting: true,
		usage: true,
		cost: false,
		quota: true,
		// Auto is unattended execution under the role's existing sandbox.
		permissionModes: ['plan', 'edit', 'auto'],
		notes: [
			'codex exec rejects approval requests; use an interactive session to approve actions.',
			'Instructions sent during a turn are queued for the next turn.',
			'Quota is read on request from codex app-server; codex exec does not report it.'
		]
	},
	helpChecks: [
		{ args: ['exec', '--help'], flags: ['--json', '--sandbox', '--skip-git-repo-check', '--model'] },
		{ args: ['exec', 'resume', '--help'], flags: ['--json', '--config'] }
	],

	buildTurn(r) {
		const argv = [r.binary, 'exec', ...(r.resume ? ['resume'] : []), '--json', '--skip-git-repo-check'];
		if (r.model) argv.push('--model', safeValue(r.model, 'model'));
		if (r.reasoning) argv.push('-c', `model_reasoning_effort="${safeValue(r.reasoning, 'reasoning effort')}"`);
		if (isAuto(r.access)) argv.push('-c', 'approval_policy="never"');
		// `exec resume` has no --sandbox flag, so the policy is restated as configuration.
		if (r.resume) argv.push('-c', `sandbox_mode="${sandboxFor(r.access)}"`);
		else {
			argv.push('--sandbox', sandboxFor(r.access));
			for (const dir of r.addDirs) argv.push('--add-dir', dir);
		}
		const env: Record<string, string> = {};
		if (r.mcp) {
			argv.push(
				'-c', `mcp_servers.agent_workspace.url="${r.mcp.url}"`,
				'-c', 'mcp_servers.agent_workspace.bearer_token_env_var="AGENT_WORKSPACE_TOKEN"',
				// Only this application's own tools are pre-approved.
				'-c', 'mcp_servers.agent_workspace.default_tools_approval_mode="approve"'
			);
			env.AGENT_WORKSPACE_TOKEN = r.mcp.token;
		}
		if (r.resume) argv.push(safeValue(r.resume, 'session id'));
		argv.push('-');
		return { argv, stdin: r.prompt, env };
	},

	buildInteractive(r) {
		const argv = [r.binary];
		if (r.resume) argv.push('resume');
		if (r.model) argv.push('--model', safeValue(r.model, 'model'));
		if (r.resume) argv.push(safeValue(r.resume, 'session id'));
		return { argv, nativeSessionId: r.resume };
	},

	createParser({ turnId, resumed, baseline }) {
		let threadId = '';
		let lastMessage = '';
		return {
			push(line) {
				const out: ProviderEvent[] = [];
				const type = str(line.type);
				if (type === 'thread.started') {
					threadId = str(line.thread_id);
					out.push({ kind: 'session', nativeSessionId: threadId });
				} else if (type.startsWith('item.')) {
					const item = obj(line.item);
					const key = `${turnId}:${str(item.id)}`;
					const done = type === 'item.completed';
					const failed = str(item.status) === 'failed' || str(item.status) === 'declined';
					const status = failed ? 'failed' : done ? 'completed' : 'started';
					if (item.type === 'agent_message' && done) {
						lastMessage = str(item.text);
						out.push({ kind: 'message', key, text: lastMessage });
					} else if (item.type === 'command_execution') {
						out.push({
							kind: 'tool',
							key,
							name: 'shell',
							status,
							command: str(item.command),
							exitCode: num(item.exit_code),
							output: clip(str(item.aggregated_output))
						});
					} else if (item.type === 'file_change') {
						const changes = Array.isArray(item.changes) ? item.changes.map(obj) : [];
						changes.forEach((change, i) =>
							out.push({ kind: 'tool', key: `${key}:${i}`, name: `file ${str(change.kind) || 'change'}`, status, path: str(change.path) })
						);
					} else if (item.type === 'mcp_tool_call') {
						out.push({ kind: 'tool', key, name: `${str(item.server)}.${str(item.tool)}`, status });
					} else if (item.type === 'web_search') {
						out.push({ kind: 'tool', key, name: 'web search', status, command: str(item.query) });
					} else if (item.type === 'error') {
						out.push({ kind: 'error', message: str(item.message) });
					}
				} else if (type === 'turn.completed') {
					const usage = obj(line.usage);
					// Counters cover the whole thread, so the turn is the difference from the baseline.
					const now = {
						input: num(usage.input_tokens),
						output: num(usage.output_tokens),
						cachedInput: num(usage.cached_input_tokens),
						cacheCreation: num(usage.cache_write_input_tokens),
						reasoning: num(usage.reasoning_output_tokens)
					};
					const comparable = !resumed || baseline !== null;
					const delta = (field: keyof typeof now) => {
						const value = now[field];
						if (value === null) return null;
						const difference = value - (baseline?.[field] ?? 0);
						return difference >= 0 ? difference : value;
					};
					const input = comparable ? delta('input') : null;
					const output = comparable ? delta('output') : null;
					out.push({
						kind: 'usage',
						key: `codex:${turnId}`,
						final: true,
						usage: {
							input,
							output,
							cachedInput: comparable ? delta('cachedInput') : null,
							cacheCreation: comparable ? delta('cacheCreation') : null,
							reasoning: comparable ? delta('reasoning') : null,
							total: input !== null && output !== null ? input + output : null
						},
						raw: usage
					});
					out.push({ kind: 'cumulative', snapshot: now });
					out.push({ kind: 'result', ok: true, text: lastMessage });
				} else if (type === 'turn.failed' || type === 'error') {
					const message = str(obj(line.error).message) || str(line.message) || 'Codex turn failed';
					out.push({ kind: 'error', message });
					if (type === 'turn.failed') out.push({ kind: 'result', ok: false, text: lastMessage, error: message });
				}
				return out;
			}
		};
	},

	isMissingSession: (output) => /no rollout found for thread id/i.test(output),

	async readQuota(host, binary) {
		// A read-only account request: no conversation is started and no prompt is sent.
		const input = [
			{ id: 'init', method: 'initialize', params: { clientInfo: { name: 'quota-reader', version: '1' } } },
			{ method: 'initialized' },
			{ id: 'quota', method: 'account/rateLimits/read' }
		];
		const result = await host.exec([binary, 'app-server'], {
			input: input.map((message) => `${JSON.stringify(message)}\n`).join(''),
			holdInputUntil: '"id":"quota"',
			timeoutMs: 30_000
		});
		return parseCodexQuota(result.stdout);
	},

	async listModels(host, binary) {
		const result = await host.exec([binary, 'debug', 'models'], { timeoutMs: 30_000 });
		try {
			const parsed = JSON.parse(result.stdout) as { models: Record<string, unknown>[] };
			const models: ModelInfo[] = parsed.models
				.filter((m) => m.visibility === 'list')
				.map((m) => ({
					id: str(m.slug),
					label: str(m.display_name),
					reasoning: Array.isArray(m.supported_reasoning_levels)
						? m.supported_reasoning_levels.map((l) => str(obj(l).effort))
						: undefined
				}));
			return { models, listed: models.length > 0 };
		} catch {
			return { models: [], listed: false };
		}
	}
};

const WINDOW_NAMES: Record<number, string> = { 300: 'five hour', 10_080: 'weekly' };

/** Reads the answer to `account/rateLimits/read` from the app-server's output. */
export function parseCodexQuota(output: string): QuotaReading[] {
	let result: Record<string, unknown> = {};
	for (const line of output.split('\n')) {
		try {
			const message = obj(JSON.parse(line));
			if (message.id === 'quota') result = obj(message.result);
		} catch {
			// Not a protocol message.
		}
	}
	// Older versions report one limit; newer ones list every metered limit.
	const byId = Object.entries(obj(result.rateLimitsByLimitId));
	const limits = byId.length ? byId : [['codex', result.rateLimits] as const];
	return limits.flatMap(([id, raw]) => {
		const limit = obj(raw);
		const prefix = id === 'codex' ? '' : `${str(limit.limitName) || id} · `;
		return (['primary', 'secondary'] as const).flatMap((slot) => {
			const window = obj(limit[slot]);
			if (!Object.keys(window).length) return [];
			const minutes = num(window.windowDurationMins);
			const reset = num(window.resetsAt);
			return {
				name: prefix + (minutes === null ? slot : (WINDOW_NAMES[minutes] ?? `${minutes} minutes`)),
				usedPercent: num(window.usedPercent),
				remainingPercent: null,
				resetsAt: reset === null ? null : reset * 1000
			};
		});
	});
}
