#!/usr/bin/env node
// Antigravity can only register MCP servers globally, so this stdio server forwards to the
// Agent Workspace session that started agy, using the URL and token in its environment.
// Outside such a session it offers no tools. Register once, if you want it:
//   agy mcp add agent_workspace node /path/to/agent-workspace/scripts/agy-mcp-bridge.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const { AGENT_WORKSPACE_URL: url, AGENT_WORKSPACE_TOKEN: token } = process.env;

let upstream = null;
async function connect() {
	if (!upstream) {
		const client = new Client({ name: 'agy-bridge', version: '0.1.0' });
		await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
		upstream = client;
	}
	return upstream;
}

const server = new Server({ name: 'agent_workspace', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => (url && token ? (await connect()).listTools() : { tools: [] }));
server.setRequestHandler(CallToolRequestSchema, async (request) => (await connect()).callTool(request.params));
await server.connect(new StdioServerTransport());
