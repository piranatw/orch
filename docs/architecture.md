# Architecture

One Node.js process: a modular monolith. No queue, external cache, or service besides SQLite.

```text
Browser (SvelteKit SPA)
   │  HTTP /api  ·  WebSocket /ws  (Origin, Host & Sec-Fetch-Site checks)
server/
   ├─ http/           HTTP router, API handlers, WebSocket live updates
   ├─ engine/         Workflow state machine (no UI or provider imports)
   ├─ providers/      CodexAdapter · AntigravityAdapter · ClaudeAdapter
   ├─ jobs/           Detached CLI processes that log to disk
   ├─ hosts/          LocalHost · SshHost (ssh2 + SFTP)
   ├─ resources/      Limits for agents, admission control, clean-up
   ├─ terminals/      node-pty / SSH PTY, tmux persistence
   ├─ files/ git/     Confined file access, git evidence and worktrees
   ├─ notifications/  Email notification triggers and SMTP/sendmail transport
   ├─ usage/          Token/cost normalisation and aggregation
   ├─ skills/ harness/ mcp/
   ├─ security/       Access tokens, path confinement, secret redaction
   └─ db/             SQLite, Drizzle schema, versioned migrations
shared/               Types and helpers shared across server and UI
src/                  Svelte 5 SPA (domain, stores, feature components)
```

## Key Decisions

**The server drives delegation.** Each stage is a task row written before anything runs. Agents return a JSON block (`plan`, `handoff`, `review`, `verdict`) that the engine parses, so any provider can fill any role. MCP tools let an agent additionally spawn and inspect children.

**Every agent turn is a detached job.** A static `runner.sh` reads `argv`, `cwd`, and `stdin` from files in the job directory and appends stdout to a log. The server tails the log. A restart reattaches to a live process or reads its finished output; it never starts it again. Remote hosts use the same runner over SSH, so a dropped connection does not stop the agent.

**The next step is a pure function** of `(definition, stage, round, outcomes)`. Task rows have a unique `(run, key)` pair, so repeating `advance` cannot create a duplicate job.

**Three separate identifiers.** `sessions.id` (application), `sessions.nativeSessionId` (provider conversation), and `turns.pid` / `sessions.tmuxName` (process).

**Evidence is measured.** Diffs come from git trees, commands and exit codes from provider tool events, and verification commands are run by the engine. A failed check can never be approved, whatever a reviewer says.

**Agents are guests on the computer.** Each local agent runs in its own cgroup, and starts only if limits, free memory and pressure allow it. The running task row is the reservation. See [resources.md](resources.md).

**Interruptions continue the same step.** A temporary provider error (rate limit, overload, network) is retried up to twice, after 15 and 60 seconds; a used-up plan is not. A permission request lost in a restart ends that turn and continues it so the agent can ask again. Either way the agent is told that part of the step may already be done. Time spent waiting for a permission answer does not count towards the runtime budget.

**Usage is deduplicated by key.** Provider counts are normalised to `total = input (incl. cache) + output (incl. reasoning)`; cached and reasoning are subsets. Codex totals and Claude cost/model totals are cumulative per conversation, so a baseline is stored on each turn and the turn value is the difference. Unknown stays `null`.

## Server Invariants Behind the UI

- **Canonical projects:** One project exists per `(machine, canonical folder)`.
- **Worktrees by default:** Eligible Git writing tasks use a new isolated worktree unless the user explicitly selects the shared checkout. Plain non-Git folders have no worktrees or diffs.
- **Plan gate:** Stored in `runs.workspaceState.control`. While closed, every agent runs read-only, child spawning is refused, and permissions can be denied but never allowed. Only `POST /api/runs/:id/approve` with the matching plan version opens it (or `resume-without-plan` for a mid-run plan request).
- **Permission roles:** Only the lead exposes a selectable permission mode (`Plan`, `Accept edits`, `Auto`). Planners, workers, and reviewers run in Auto within their role; a CLI without Auto support is refused rather than silently substituted.
- **Live updates & caching:** Live WebSocket updates (`server/http/live.ts`) push changed lists and new events for the actively watched task, ordered by a monotonic `seq` counter. Initial state loads in one request via `/api/snapshot` and open tasks via `/api/runs/:id/view`. Folder listings and Git status are cached in memory (`src/lib/folders.ts`) and refreshed in the background, never persisted in browser storage.
- **Drafts & models:** Task drafts persist server-side in the `taskDrafts` setting. Model lists come from each installed CLI on each machine and refresh in the background at most every 30 minutes.

## Trust Boundaries

- Loopback bind by default with `Origin`, `Host`, and `Sec-Fetch-Site` checks; no sign-in on loopback, so every local program on the host is trusted.
- When reachable from elsewhere (`AW_ALLOW_REMOTE=1` or `AW_ALLOWED_HOSTS`): access token, `HttpOnly` cookie, and a second unlock gate for terminals.
- File operations resolve via `realpath` and must stay inside configured roots; provider credential files are denied even inside a root.
- Secrets are redacted before events are stored or streamed.
- Provider permission safeguards are never bypassed; no permission-skip flag is ever passed.
