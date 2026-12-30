// MCP tools for agents. Each request is authenticated with the calling session's own
// token, and every tool is limited to that session's run and its descendants.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { eq } from 'drizzle-orm';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { TERMINAL_STATUSES } from '../../shared/types.ts';
import type { App } from '../app.ts';
import * as t from '../db/schema.ts';
import { clip } from '../providers/types.ts';
import { sha256 } from '../security/auth.ts';
import { redact } from '../security/redact.ts';
import { publicSession, type SessionRow } from '../store.ts';
import { runUsage } from '../usage/aggregate.ts';

const MAX_WAIT = 50;

const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }] });

function buildServer(app: App, caller: SessionRow) {
	const { store, engine, machines, skills } = app;
	const server = new McpServer({ name: 'agent_workspace', version: '0.1.0' });
	const runId = caller.runId!;
	const lead = caller.roleKind === 'orchestrator' || caller.roleKind === 'planner';

	const sessions = () => store.db.select().from(t.sessions).where(eq(t.sessions.runId, runId)).all();
	const inRun = (id: string) => {
		const session = store.session(id);
		if (!session || session.runId !== runId) throw new Error('No such agent in this run');
		return session;
	};
	const descendant = (id: string) => {
		const target = inRun(id);
		for (let parent = target.parentId; parent; parent = store.session(parent)?.parentId ?? null) {
			if (parent === caller.id) return target;
		}
		throw new Error('You may only control agents below you in this run');
	};
	const summary = (id: string) =>
		store.db.select().from(t.handoffs).where(eq(t.handoffs.fromSessionId, id)).all().at(-1)?.payload ?? null;

	function tool<S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (args: z.infer<z.ZodObject<S>>) => unknown) {
		server.registerTool(name, { description, inputSchema: shape }, (async (args: z.infer<z.ZodObject<S>>) => {
			try {
				store.addEvent({ runId, sessionId: caller.id, type: 'mcp', payload: { tool: name } });
				return reply(await run(args));
			} catch (error) {
				return { ...reply(redact((error as Error).message)), isError: true };
			}
		}) as never);
	}

	const agent = { agent_id: z.string() };

	tool('list_machines', 'Machines used by this run.', {}, () => {
		const ids = new Set(sessions().map((s) => s.machineId));
		return machines.list().filter((m) => ids.has(m.id)).map((m) => ({ id: m.id, name: m.name, role: m.role, status: m.status }));
	});
	tool('list_projects', 'The project this run belongs to.', {}, () =>
		store.db.select().from(t.projects).where(eq(t.projects.id, caller.projectId!)).all().map((p) => ({ id: p.id, name: p.name, machineId: p.machineId, path: p.path }))
	);
	tool('list_agents', 'Agents in this run and the worker roles you can start.', {}, () => ({
		agents: sessions().map((s) => ({ agent_id: s.id, role_id: s.roleId, role: s.roleKind, provider: s.provider, status: s.status, parent: s.parentId })),
		worker_roles: engine.get(runId).definition.team.workers.map((w) => ({ role_id: w.id, name: w.name, provider: w.provider }))
	}));

	tool(
		'spawn_agent',
		'Delegate a scoped task to a configured worker role. End your turn afterwards; you are resumed with the results.',
		{ role_id: z.string(), title: z.string().max(200), instructions: z.string().max(20_000) },
		(a) => engine.spawnAgent(caller, { roleId: a.role_id, title: a.title, instructions: a.instructions })
	);
	tool('resume_agent', 'Give one of your agents further instructions in its existing conversation.', { ...agent, instructions: z.string().max(20_000) }, (a) => {
		descendant(a.agent_id);
		return engine.sendMessage(a.agent_id, a.instructions, caller.name);
	});
	tool('stop_agent', 'Stop one of your agents.', agent, async (a) => {
		descendant(a.agent_id);
		await engine.stopSession(a.agent_id, 'terminate');
		return { stopped: a.agent_id };
	});

	tool('send_message', 'Send a message to another agent in this run.', { ...agent, message: z.string().max(10_000) }, (a) => {
		const target = inRun(a.agent_id);
		if (target.id !== caller.parentId) descendant(a.agent_id);
		return engine.sendMessage(a.agent_id, a.message, caller.name);
	});
	tool('read_agent_output', 'Recent messages from an agent.', { ...agent, limit: z.number().int().min(1).max(20).optional() }, (a) => {
		inRun(a.agent_id);
		return store
			.events({ sessionId: a.agent_id, limit: 100_000 })
			.filter((e) => e.type === 'message')
			.slice(-(a.limit ?? 5))
			.map((e) => clip(String(e.payload.text), 4000));
	});
	tool('wait_for_agent', `Wait briefly (at most ${MAX_WAIT}s) for an agent to finish.`, { ...agent, timeout_seconds: z.number().min(0).max(MAX_WAIT).optional() }, async (a) => {
		inRun(a.agent_id);
		const end = Date.now() + (a.timeout_seconds ?? 30) * 1000;
		for (;;) {
			const status = store.session(a.agent_id)!.status;
			if (TERMINAL_STATUSES.includes(status)) return { status, summary: summary(a.agent_id) };
			if (Date.now() >= end) return { status, note: 'Still working. End your turn; you will be resumed with the result.' };
			await new Promise((r) => setTimeout(r, 500));
		}
	});

	tool('get_agent_status', 'Status of an agent.', agent, (a) => publicSession(inRun(a.agent_id)));
	tool('get_agent_summary', 'The structured report of an agent.', agent, (a) => (inRun(a.agent_id), summary(a.agent_id) ?? 'No report yet'));
	tool('get_agent_usage', 'Token usage of an agent, alone and including its subtree.', agent, (a) => {
		inRun(a.agent_id);
		return runUsage(store, runId).sessions[a.agent_id] ?? 'No usage recorded';
	});
	tool('get_git_diff', 'Changes measured by the application for the latest completed round.', {}, () => {
		const evidence = app.changes.latestEvidence(runId);
		return evidence ? { files: evidence.files, diff: clip(evidence.diff, 60_000), checks: evidence.checks } : 'No measured changes yet';
	});

	tool('list_skills', 'Skills that can be assigned.', {}, () =>
		skills.list().filter((s) => s.enabled).map((s) => ({ name: s.name, description: clip(s.description, 200), id: s.id }))
	);
	tool('assign_skill', 'Assign a skill to one of your agents for its next turn.', { ...agent, skill: z.string() }, (a) => {
		if (!lead) throw new Error('Only the orchestrator or planner may assign skills');
		const target = descendant(a.agent_id);
		const skill = skills.list().find((s) => (s.id === a.skill || s.name === a.skill) && s.enabled);
		if (!skill) throw new Error('No enabled skill by that name');
		// Scoped to this one session; saved workflows are not changed.
		skills.assign(skill.id, 'role', target.id, true);
		return { assigned: skill.name };
	});
	tool('request_review', 'Ask the configured reviewer to check work now.', { notes: z.string().max(10_000) }, (a) => {
		const reviewer = engine.get(runId).definition.team.reviewer;
		if (!reviewer) throw new Error('Review is skipped in this run');
		return engine.spawnAgent(caller, { roleId: reviewer.id, title: 'Requested review', instructions: a.notes });
	});

	// Claude Code calls this through --permission-prompt-tool and waits for your answer.
	server.registerTool(
		'approve',
		{
			description: 'Permission prompt handled by the person using Agent Workspace.',
			inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() }
		},
		async (a) => {
			const allowed = await engine.requestPermission(caller, a.tool_name, a.input);
			return reply(allowed ? { behavior: 'allow', updatedInput: a.input } : { behavior: 'deny', message: 'Denied by the user' });
		}
	);

	return server;
}

export function createMcpHandler(app: App) {
	return async (req: IncomingMessage, res: ServerResponse) => {
		const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
		const caller = token && app.store.db.select().from(t.sessions).where(eq(t.sessions.mcpTokenHash, sha256(token))).get();
		if (!caller || !caller.runId) return void res.writeHead(401).end();
		if (req.method !== 'POST') return void res.writeHead(405).end();
		const server = buildServer(app, caller);
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on('close', () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(req, res);
	};
}
