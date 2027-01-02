import { posix } from 'node:path';
import { add, clip, isAuto, mayWrite, num, obj, safeValue, str, type ProviderAdapter, type ProviderEvent } from './types.ts';

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

export const antigravityAdapter: ProviderAdapter = {
	id: 'antigravity',
	capabilities: {
		nativeResume: true,
		structuredEvents: true,
		permissionRequests: false,
		liveInjection: false,
		mcp: 'global-only',
		reasoningSetting: true,
		usage: true,
		cost: false,
		quota: true,
		// Only offer Auto when this installation documents both mode and sandbox.
		permissionModes: ['plan', 'edit'],
		notes: [
			'Tool permissions follow your Antigravity settings; print mode cannot ask you.',
			'Instructions sent during a turn are queued for the next turn.',
			'agy has no per-session MCP option. MCP tools appear only after a one-time `agy mcp add` (see README).'
		]
	},
	helpChecks: [{ args: ['--help'], flags: ['--print', '--output-format', '--conversation', '--model', '--mode'] }],

	permissionModes: (help) => /--mode\b[^\n]*\bauto\b/.test(help) && /--sandbox\b/.test(help)
		? ['plan', 'edit', 'auto'] : ['plan', 'edit'],

	buildTurn(r) {
		const argv = [r.binary, `--print=${r.prompt}`, '--output-format', 'stream-json'];
		if (r.model) argv.push('--model', safeValue(r.model, 'model'));
		if (r.reasoning) argv.push('--effort', safeValue(r.reasoning, 'reasoning effort'));
		if (r.resume) argv.push('--conversation', safeValue(r.resume, 'conversation id'));
		// A coordinator must never inherit the write access of agy's Auto mode.
		argv.push('--mode', r.access === 'auto' ? 'auto' : mayWrite(r.access) ? 'accept-edits' : 'plan');
		if (isAuto(r.access)) argv.push('--sandbox');
		for (const dir of [r.cwd, ...r.addDirs]) argv.push('--add-dir', dir);
		// The bridge registered with `agy mcp add` reads these; without it they are unused.
		const env: Record<string, string> = r.mcp
			? { AGENT_WORKSPACE_URL: r.mcp.url, AGENT_WORKSPACE_TOKEN: r.mcp.token }
			: {};
		return { argv, stdin: '', env };
	},

	buildInteractive(r) {
		const argv = [r.binary];
		if (r.model) argv.push('--model', safeValue(r.model, 'model'));
		if (r.resume) argv.push('--conversation', safeValue(r.resume, 'conversation id'));
		return { argv, nativeSessionId: r.resume };
	},

	createParser({ turnId, resumed, baseline }) {
		let conversation = '';
		const text = new Map<number, string>();
		const stepTotals = { input: 0, output: 0, cachedInput: 0, reasoning: 0 };
		let lastContext: number | null = null;
		const normalise = (usage: Record<string, unknown>) => {
			const cached = num(usage.cache_read_tokens);
			return {
				// Antigravity reports cache reads separately from input tokens.
				input: add(num(usage.input_tokens), cached),
				output: num(usage.output_tokens),
				cachedInput: cached,
				reasoning: num(usage.thinking_tokens)
			};
		};
		const withTotal = (u: ReturnType<typeof normalise>) => ({
			...u,
			cacheCreation: null,
			total: u.input !== null && u.output !== null ? u.input + u.output : null
		});

		return {
			push(line) {
				const out: ProviderEvent[] = [];
				if (line.event === 'init') {
					conversation = str(line.conversation_id);
					const init = obj(line.init);
					out.push({
						kind: 'session',
						nativeSessionId: conversation,
						model: str(init.model) || undefined,
						permissionMode: str(init.permission_mode) || undefined
					});
				} else if (line.event === 'step_update') {
					const step = obj(line.step_update);
					const index = num(step.step_index) ?? 0;
					const state = str(step.state);
					const key = `${turnId}:${index}`;
					if (step.step_type === 'agent_response') {
						text.set(index, (text.get(index) ?? '') + str(step.text_delta));
						if (state === 'DONE' && text.get(index)?.trim()) {
							out.push({ kind: 'message', key, text: text.get(index)!.trim() });
						}
					} else if (step.step_type === 'tool') {
						const info = obj(step.tool_info);
						const params = obj(info.parameters);
						const output = str(info.output);
						const exit = output.match(/exited with code (\d+)/i);
						const failed = state === 'ERROR' || (exit !== null && exit[1] !== '0');
						const path = str(params.Path ?? params.TargetFile ?? params.AbsolutePath);
						out.push({
							kind: 'tool',
							key,
							name: str(step.tool_name),
							status: failed ? 'failed' : state === 'DONE' ? 'completed' : 'started',
							command: str(params.CommandLine) || undefined,
							path: path ? posix.normalize(path) : undefined,
							exitCode: exit ? Number(exit[1]) : null,
							output: output ? clip(output) : undefined
						});
					}
					if (step.usage) {
						const usage = normalise(obj(step.usage));
						stepTotals.input += usage.input ?? 0;
						stepTotals.output += usage.output ?? 0;
						stepTotals.cachedInput += usage.cachedInput ?? 0;
						stepTotals.reasoning += usage.reasoning ?? 0;
						lastContext = usage.input;
						out.push({
							kind: 'usage',
							// Step numbers continue across resumed turns, so this stays unique.
							key: `agy:${conversation}:step:${index}`,
							final: true,
							usage: withTotal(usage),
							contextUsed: lastContext,
							raw: obj(step.usage)
						});
					}
				} else if (line.event === 'result') {
					const result = obj(line.result);
					const ok = result.status === 'SUCCESS';
					const usage = normalise(obj(result.usage));
					if (ok && usage.input !== null && (!resumed || baseline)) {
						// The result counts the whole conversation; only what no step reported is added.
						const rest = (field: keyof typeof stepTotals) =>
							Math.max(0, (usage[field] ?? 0) - (baseline?.[field] ?? 0) - stepTotals[field]);
						const input = rest('input');
						const output = rest('output');
						if (input + output > 0) {
							out.push({
								kind: 'usage',
								key: `agy:${conversation}:rest:${turnId}`,
								final: true,
								usage: {
									input,
									output,
									cachedInput: rest('cachedInput'),
									cacheCreation: null,
									reasoning: rest('reasoning'),
									total: input + output
								},
								raw: obj(result.usage)
							});
						}
					}
					if (ok) out.push({ kind: 'cumulative', snapshot: usage });
					const error = str(result.error);
					if (error) out.push({ kind: 'error', message: error });
					out.push({ kind: 'result', ok, text: str(result.response).trim(), error: error || undefined });
				}
				return out;
			}
		};
	},

	isMissingSession: (output) => /conversation \\?"?[\w-]+\\?"? not found/i.test(output),

	async listModels(host, binary) {
		const result = await host.exec([binary, 'models'], { timeoutMs: 60_000 });
		const models = result.stdout
			.split('\n')
			.map((l) => l.split('\t'))
			.filter((parts) => parts.length >= 2 && /^[\w.-]+$/.test(parts[0]))
			.map(([id, label]) => ({ id, label: label.trim(), reasoning: EFFORTS }));
		return { models, listed: models.length > 0 };
	},

	async readQuota(host, binary) {
		const result = await host.exec([binary, 'usage'], { timeoutMs: 45_000 });
		return result.code === 0 ? parseAgyUsage(result.stdout) : [];
	},

	async hostNotes(host) {
		const home = await host.home();
		const raw = await host.readFile(posix.join(home, '.gemini/antigravity-cli/settings.json'), 200_000).catch(() => null);
		if (!raw) return [];
		try {
			const permission = str((JSON.parse(raw.toString()) as Record<string, unknown>).toolPermission);
			return permission === 'always-proceed'
				? ['Your Antigravity settings use toolPermission "always-proceed": it runs tools without asking.']
				: [];
		} catch {
			return [];
		}
	}
};

/** Parses `agy usage`, which lists quota groups as tab-separated lines. */
export function parseAgyUsage(output: string) {
	return output
		.split('\n')
		.map((line) => line.split('\t'))
		.filter((p) => p.length >= 3 && p[2].trim().endsWith('%'))
		.map(([group, limit, remaining, resets]) => ({
			name: `${group.trim()} · ${limit.replace(/ Remaining$/i, '').trim()}`,
			usedPercent: null,
			// Anything but a plain number is unknown, not zero.
			remainingPercent: /^\d+(\.\d+)?%$/.test(remaining.trim()) ? parseFloat(remaining) : null,
			resetsAt: resets?.trim() ? Date.parse(resets.trim()) || null : null
		}));
}
