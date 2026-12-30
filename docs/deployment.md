# Deployment & Remote Access

Orch is designed to run continuously on a dedicated Linux/Ubuntu machine or local workstation and be reached securely over loopback or SSH port forwarding.

## Ubuntu / Linux Prerequisites

```bash
sudo apt install -y git tmux build-essential python3
node --version   # 22 or newer
```

Install and sign in to each coding CLI (`codex`, `agy`, `claude`) under the same OS user account that runs Orch.

## Guided Launcher Setup

From your laptop (Node 22+):

```bash
npm run setup
```

Use **Another computer** with an SSH alias or `user@host`, verify the SSH host key, run diagnostics, and install into `~/orch`. Use `npm run setup -- --no-open` to print the private URL without opening a browser. Keep the launcher running while using tunnels it opens.

## Running as a `systemd` User Service

Create `~/.config/systemd/user/orch.service`:

```ini
[Service]
WorkingDirectory=%h/orch
ExecStart=/usr/bin/env npm start
# Keep running agents and tmux sessions alive when this service restarts.
KillMode=process
Restart=on-failure

[Install]
WantedBy=default.target
```

Enable and persist across logouts:

```bash
systemctl --user enable --now orch
loginctl enable-linger "$USER"
```

If `codex`, `agy`, or `claude` are not on the service's default `PATH`, set their full paths on the **Machines** page.

## Remote Management via `Makefile` / `scripts/remote.sh`

Create a gitignored `.env.remote` file (see `.env.example`) or pass `ORCH_HOST` inline:

```bash
ORCH_HOST=your-server make remote-install   # Sync source to ~/orch and build
ORCH_HOST=your-server make up               # Check host, start Orch, open background tunnel
ORCH_HOST=your-server make status           # Show host, tunnel, and API status
ORCH_HOST=your-server make down             # Stop tunnel and remote Orch server
```

Override the local port with `ORCH_LOCAL_PORT=4320` (defaults to `4318`).

Logs are written to:
- Remote server: `~/.agent-workspace/logs/server.log`
- Local background tunnel: `~/.agent-workspace/tunnel/tunnel.log`

## Direct SSH Tunnel

```bash
ssh -N -L 4317:127.0.0.1:4317 you@your-server
```

Open `http://127.0.0.1:4317`. Closing the tab, dropping the tunnel, or sleeping your laptop leaves running tasks untouched on the server.

## Phone Access over Tailscale

1. Connect your phone and the Orch server to the same Tailscale tailnet.
2. In an SSH app that supports local port forwarding, connect to the server's Tailscale address and verify its host key.
3. Forward `127.0.0.1:4318` (phone loopback only) to `127.0.0.1:4317` (server).
4. Open `http://127.0.0.1:4318` on your phone.

Never bind the tunnel listener to `0.0.0.0` or expose the unauthenticated loopback port to the network.

## Optional Email Mailer Setup

Email notifications are disabled by default and configured per owner under **Settings → Email notifications**. Before enabling delivery, configure one mailer on the server and restart Orch:

1. System `/usr/sbin/sendmail`, or
2. `ORCH_SENDMAIL=/absolute/path/to/sendmail`, or
3. `~/.agent-workspace/config/smtp.json` (under `AW_HOME` if customized) with `chmod 600`:

```json
{
  "host": "smtp.example.com",
  "port": 587,
  "from": "orch@example.com",
  "user": "orch@example.com",
  "password": "your-mail-provider-app-password"
}
```

Port `465` uses implicit TLS; other ports require STARTTLS.

## Backup & Restore

Live state lives in `~/.agent-workspace/workspace.db` (SQLite), with readable snapshots under `config/` and `harness/`. To back up, stop the server and copy `~/.agent-workspace`.
