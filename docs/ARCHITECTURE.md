# Architecture

One Node.js process: a modular monolith. No queue, cache or service besides SQLite.

```
Browser (SvelteKit SPA)
   │  HTTP /api  ·  WebSocket /ws  (origin and host checks)
server/
   ├─ http, ws        transport only
   ├─ engine/         workflow state machine (no UI or provider imports)
   ├─ providers/      CodexAdapter · AntigravityAdapter · ClaudeAdapter
   ├─ jobs/           detached CLI processes that log to disk
   ├─ hosts/          LocalHost · SshHost (ssh2 + SFTP)
   ├─ terminals/      node-pty / SSH PTY, tmux persistence
   ├─ files/ git/     confined file access, git evidence and worktrees
   ├─ usage/          normalisation and aggregation
   ├─ skills/ harness/ mcp/
   └─ db/             SQLite, Drizzle schema, versioned migrations
shared/               types used by server and UI
src/                  UI
```

## Key decisions

**The server drives delegation.** Each stage is a task row written before anything runs.
Agents return a JSON block (plan, handoff, review, verdict) that the engine parses, so any
provider can fill any role. MCP tools let an agent additionally spawn and inspect children.

**Every agent turn is a detached job.** A static `runner.sh` reads argv, cwd and stdin from
files in the job directory and appends stdout to a log. The server tails the log. A restart
reattaches to a live process or reads its finished output; it never starts it again.
Remote hosts use the same runner over SSH, so a dropped connection does not stop the agent.

**The next step is a pure function** of (definition, stage, round, outcomes). Task rows have a
unique `(run, key)` pair, so repeating `advance` cannot create a duplicate job.

**Three separate identifiers.** `sessions.id` (application), `sessions.nativeSessionId`
(provider conversation) and `turns.pid` / `sessions.tmuxName` (process).

**Evidence is measured.** Diffs come from git trees, commands and exit codes from provider
tool events, and verification commands are run by the engine. A failed check can never be
approved, whatever a reviewer says.

**Interruptions continue the same step.** A temporary provider error (rate limit, overload, network)
is retried up to twice, after 15 and 60 seconds; a used-up plan is not. A permission request lost in
a restart ends that turn and continues it so the agent can ask again. Either way the agent is told
that part of the step may already be done. Time spent waiting for a permission answer does not count
towards the runtime budget.

**Usage is deduplicated by key.** Provider counts are normalised to
`total = input (incl. cache) + output (incl. reasoning)`; cached and reasoning are subsets.
Codex totals and Claude cost/model totals are cumulative per conversation, so a baseline is
stored on each turn and the turn value is the difference. Unknown stays `null`.

## Trust boundaries

- Loopback bind with Origin, Host and `Sec-Fetch-Site` checks; no sign-in, so every local program is trusted.
- When reachable from elsewhere: access token, HttpOnly cookie and a second unlock for terminals.
- File operations are resolved with `realpath` and must stay inside configured roots;
  provider credential files are denied even inside a root.
- Secrets are redacted before events are stored or streamed.
- Provider permission safeguards are never bypassed; no "skip permissions" flag is ever passed.
