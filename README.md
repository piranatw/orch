# Orch

Orch is a self-hosted web workspace for orchestrating AI coding CLIs as a team. Give a task to an orchestrator of your choice, watch every delegated **Codex**, **Antigravity (`agy`)**, and **Claude Code** session in real time, step in whenever needed, and review verified diffs and command outputs before applying changes.

Orch runs on a single machine (your local computer or a Linux/Ubuntu server), reuses the CLIs you are already signed in to (**no model API keys required**), and is accessed safely from your browser over loopback or an SSH tunnel.

## Features

- **Multi-CLI orchestration:** Assign any installed CLI (`codex`, `agy`, `claude`) to any role (lead, planner, builder, reviewer) with zero silent provider swaps.
- **Plan gate & explicit approvals:** Run in Plan mode to keep every agent read-only until you approve the plan, and review permission requests directly in the UI.
- **Isolated Git worktrees:** Coding tasks work in isolated Git worktrees by default and never auto-commit, merge, or push.
- **Live workspace tools:** Built-in task overview (list & board), private per-agent chat, execution graph, file explorer with Monaco editor, persistent `tmux` terminals, Git diff viewer, skills manager, and token usage tracking.
- **Remote machines:** Connect to other servers or your laptop over SSH/SFTP with verified host keys.

---

## Files in chat

Type `@` in a task message to search the selected agent’s worktree or the project folder. Choose a file with a tap, Enter or Tab. Orch inserts the relative path into your message. It does not paste the file contents. Suggestions skip symlinks, common build directories and protected files.

Use the paperclip to choose up to five files from your phone or desktop, up to 20 MB each. Remove a selection with × before sending. Sending uploads the files to the recipient machine’s Orch data directory under `attachments/` and includes their paths in the agent’s message. The files stay outside the checkout. They persist on the machine, including after a failed message delivery. Provider permissions may limit which files an agent can read.

## Prerequisites

On the machine running Orch:

- **Node.js 22 or newer** (`node --version`)
- **Git**
- **`tmux`** (recommended so terminals survive server restarts)
- **Build tools** (required on Linux to compile `node-pty`):
  ```bash
  sudo apt install -y git tmux build-essential python3
  ```
- **At least one supported CLI**, installed and signed in on that machine using its own login:
  - `codex` (OpenAI Codex)
  - `agy` (Antigravity)
  - `claude` (Claude Code)

> Missing or signed-out CLIs are shown as unavailable and are never substituted automatically.

---

## Quick Start

### 1. Clone and build

```bash
git clone https://github.com/piranatw/orch.git
cd orch
npm install
npm run build
```

### 2. Choose how to start

#### Option A: Guided setup launcher (recommended)

```bash
npm run setup
```

This starts a local setup wizard in your browser (use `npm run setup -- --no-open` to print the private link instead). From the launcher you can:

- **Start on this computer** — starts the local Orch server and opens the in-app walkthrough.
- **Connect to another computer** — accepts an SSH alias or `user@host` (over Tailscale, VPN, or SSH), runs diagnostics, installs into `~/orch` with explicit confirmation, and opens a local tunnel. Keep the launcher process running while using tunnels it opens.

#### Option B: Start the server directly

```bash
AW_ROOTS="$HOME/projects" npm start
```

Open the URL printed in the terminal (default: `http://127.0.0.1:4317`).

- `AW_ROOTS` is a colon-separated list of directories that the file explorer and agents are allowed to access on initial startup (defaults to the parent directory of `orch/`). You can change allowed folders later on the **Machines** page.
- In local loopback mode there is no sign-in screen — only local programs on that machine can reach it, and cross-origin requests from other sites are rejected.

---

## How to Use Orch

Press **`Cmd + K`** (macOS) or **`Ctrl + K`** (Linux/Windows) anywhere to open the Actions palette, including Help and secondary views.

### 1. Open a project folder
Click **Open folder** in the sidebar, pick the target computer, and select (or create/clone) a directory. Reopening the same folder reuses the existing project.

### 2. Create a task
Click **New task**, describe what you want, and configure:
- **Execution mode:** Solo, Auto delegation, or a saved Workflow.
- **Lead & permissions:** Choose the lead CLI and its permission mode (`Plan`, `Accept edits`, or `Auto`).
- **Workspace location:** Git repositories default to a new isolated worktree; you can also explicitly pick the shared checkout.
- **Launch action:** **Save draft**, **Plan**, or **Run**.

### 3. Plan, monitor, and steer in Chat
- **Plan mode** keeps every agent read-only until you explicitly approve the plan. Send the lead a message to revise it before approving.
- **Overview** lets you group tasks by project or status, switch between List and Board views, and inspect each task's branch/worktree.
- **Private per-agent chat:** Open a task to talk to the lead, or switch recipients to message any worker directly.
  - Press **Enter** while an agent is busy to steer it (interrupts its current turn and continues with your message).
  - Use **Queue** to schedule a message for the next turn (can be edited or cancelled before delivery).
  - Use **Interrupt** to stop the selected agent, or **Stop task** to end the run.
  - Type **`/`** for Orch commands (`/login`, `/status`, etc.) and **`$`** for skills.
  - Model changes apply on the next turn; switching an idle agent to another provider starts a fresh CLI session while keeping past messages visible in Orch.

### 4. Review and apply changes
When a worktree run finishes with no verification issues, inspect the diff and command output, then press **Apply changes** to bring the verified changes into your checkout. Orch never commits, merges, or pushes on your behalf.

### 5. Add other machines (optional)
Open **Machines** to add remote hosts by SSH alias (`~/.ssh/config`) or address.
- Uses your existing SSH keys or SSH agent (no passwords stored) and requires one-time host key verification.
- CLIs are detected independently per machine using that machine's logins.
- To run a worker on another machine, configure its role with a clone of the repository at the same commit; changes are returned as a patch for review.
- To target a MacBook from a Linux server, enable macOS **Remote Login** and add the Mac as an SSH machine.

---

## Running on a Remote Server

### SSH tunnel from your laptop

Forward the server's loopback port to your computer:

```bash
ssh -N -L 4317:127.0.0.1:4317 you@your-server
```

Then open `http://127.0.0.1:4317`. Closing your browser, dropping the SSH tunnel, or putting your laptop to sleep will not stop running tasks on the server.

### Keep Orch running with `systemd` (Ubuntu/Linux)

Run Orch inside `tmux`, or install it as a user service so it is not tied to your SSH session:

```ini
# ~/.config/systemd/user/orch.service
[Service]
WorkingDirectory=%h/orch
ExecStart=/usr/bin/env npm start
# Keep running agents and tmux sessions alive when this service restarts.
KillMode=process
Restart=on-failure

[Install]
WantedBy=default.target
```

Enable the service and allow it to stay running after logout:

```bash
systemctl --user enable --now orch
loginctl enable-linger "$USER"
```

> Make sure `codex`, `agy`, and `claude` are on the service's `PATH`, or set their full binary paths on the **Machines** page.

### Makefile shortcuts for remote management

The included `Makefile` wraps `scripts/remote.sh` for updating a remote host and maintaining a background SSH tunnel:

```bash
ORCH_HOST=your-server make remote-install   # Sync source to ~/orch and build
ORCH_HOST=your-server make up               # Check connectivity, start server, open tunnel
ORCH_HOST=your-server make status           # Show tunnel and server status
ORCH_HOST=your-server make down             # Close tunnel and stop remote server
```

Override the local tunnel port with `ORCH_LOCAL_PORT=4320` if needed (default `4318`).

### Phone access over Tailscale

1. Connect your phone and server to the same Tailscale tailnet.
2. In a mobile SSH client that supports local port forwarding, connect to the server's Tailscale address and verify its host key.
3. Forward the phone's `127.0.0.1:4318` to the server's `127.0.0.1:4317` (bind to loopback only).
4. Open `http://127.0.0.1:4318` in your phone's browser.

> If your phone suspends the SSH app, reconnect the tunnel — tasks continue running on the server. Never expose the unauthenticated loopback port directly to the network.

---

## Optional Integrations

### Antigravity MCP agent tools

Workflow delegation works across all providers out of the box. Codex and Claude also receive per-session MCP tools to spawn and inspect child agents. Because Antigravity only supports global MCP registration, register the bridge manually if desired:

```bash
agy mcp add agent_workspace node /full/path/to/orch/scripts/agy-mcp-bridge.mjs
```

Outside sessions started by Orch, the bridge exposes no tools.

### Email notifications

Email notifications are **off by default**. Enable them in **Settings → Email notifications** with a single recipient address.

- **Eligible events:** task completion, task failure, plan approval requested, and lead/solo permission requests (worker permission prompts remain in Orch).
- **Privacy:** emails omit task prompt text and send at most once per event (best effort).

Configure a server mailer before enabling delivery, then restart Orch:
- Use `/usr/sbin/sendmail`, or
- Set `ORCH_SENDMAIL` to an absolute sendmail-compatible binary path, or
- Create `~/.agent-workspace/config/smtp.json` (under `AW_HOME` if customized) with file permissions `chmod 600`:

```json
{
  "host": "smtp.example.com",
  "port": 587,
  "from": "orch@example.com",
  "user": "orch@example.com",
  "password": "your-mail-provider-app-password"
}
```

> Port `465` uses TLS; other ports require STARTTLS. Keep `smtp.json` outside the repository and never paste credentials into agent chat.

---

## Configuration & Data

| Variable | Default | Description |
|---|---|---|
| `AW_HOME` | `~/.agent-workspace` | Data directory (SQLite DB, token, logs, worktrees, backups) |
| `AW_PORT` | `4317` | HTTP/WebSocket listen port |
| `AW_HOST` | `127.0.0.1` | Listen address |
| `AW_ROOTS` | Parent of `orch/` | Initial allowed root directories (`:` separated) |
| `AW_ALLOWED_HOSTS` | *(none)* | Additional accepted `Host` headers (enables access token) |
| `AW_ALLOW_REMOTE` | *(unset)* | Set to `1` to allow binding to a non-loopback address (enables access token) |
| `ORCH_SENDMAIL` | *(unset)* | Optional absolute path to a sendmail-compatible binary |

Live state is stored in `~/.agent-workspace/workspace.db` (SQLite), with readable config and harness snapshots under `config/` and `harness/`. To back up, stop Orch and copy `~/.agent-workspace`.

---

## Safety & Trust Model

- **Local account permissions:** Agent runs execute with the rights of your OS account, bounded by each CLI's own safeguards.
- **No permission-bypass flags:** Orch never passes bypass flags (`--dangerously-skip-permissions`, etc.) to any CLI.
- **Check Antigravity settings:** If `toolPermission` is set to `always-proceed` in `~/.gemini/antigravity-cli/settings.json`, Antigravity workers run commands without asking. Orch surfaces a warning and never modifies your CLI settings.
- **Loopback by default:** Non-loopback binding (`AW_ALLOW_REMOTE=1`) or `AW_ALLOWED_HOSTS` automatically enforces an access token (its file path is printed at startup). There is no built-in TLS — prefer an SSH tunnel.
- **File & secret confinement:** File access is restricted to configured roots via `realpath`; provider auth files are blocked and secrets are redacted from logs/events.
- **Safe skill editing:** Existing skills are used in place. Overwriting or deleting a skill requires explicit approval and writes a verified backup first.

---

## Development & Testing

```bash
npm run dev:server     # Start API server with reload on :4317
npm run dev            # Start Vite UI dev server (proxied to :4317)
npm run check          # SvelteKit sync, svelte-check, and server TypeScript check
npm test               # Unit and integration tests (Vitest)
npm run test:e2e       # Browser E2E tests (first run: npx playwright install chromium-headless-shell)
npm run test:live      # Live smoke test against real installed CLIs (uses your quota)
```

Automated unit, integration, and E2E tests use fake CLI fixtures that replay each provider's real event stream in an isolated temporary `AW_HOME` (never touching your live data). SSH tests launch a temporary loopback `sshd`.

See [docs/architecture.md](docs/architecture.md) for system design and trust boundaries, [docs/deployment.md](docs/deployment.md) for remote server setup, and [docs/development.md](docs/development.md) for testing details.

---

## Known Limitations

- **Permission prompts by provider:** Only Claude Code forwards interactive permission prompts to the web UI; Codex rejects interactive approvals in unattended mode.
- **Auto mode boundaries:** You choose the permission mode for the lead only; delegated planners, builders, and reviewers run in Auto within their role (planners and reviewers have no editing tools; Plan approval is always enforced). Claude Plan turns have no shell tools.
- **Worktrees & ignored files:** Git-ignored files (such as `node_modules` or `.env`) are not copied into new worktrees, so verification commands may need to install dependencies first.
- **Apply changes preconditions:** Requires a completed round with no verification failures, while the integration branch still points to the measured commit and your checkout remains on its original branch.
- **Remote workers:** Agents running on remote SSH hosts cannot reach the loopback MCP server.
- **Terminals & usage:** Interactive terminals do not report token usage and require `tmux` to survive server restarts. Cost and context window sizes are shown only when reported by the CLI.
- **Platform verification:** Automated tests and initial live runs have been verified on macOS; Ubuntu systemd deployment, real remote SSH hosts, and invoking the Antigravity MCP bridge directly from `agy` are not yet verified end-to-end.
