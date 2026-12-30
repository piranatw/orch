#!/bin/bash
# Runs Orch on another computer and keeps a tunnel to it open in the background.
# Usage: scripts/remote.sh install|start|stop|network|tunnel|tunnel-stop|status
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env.remote ]; then
	while IFS='=' read -r k v; do
		case "$k" in
			ORCH_HOST) [ -z "${ORCH_HOST:-}" ] && ORCH_HOST=${v%$'\r'} ;;
			ORCH_LOCAL_PORT) [ -z "${ORCH_LOCAL_PORT:-}" ] && ORCH_LOCAL_PORT=${v%$'\r'} ;;
			ORCH_STATE) [ -z "${ORCH_STATE:-}" ] && ORCH_STATE=${v%$'\r'} ;;
		esac
	done < .env.remote
fi

HOST=${ORCH_HOST:-}
if [ -z "$HOST" ]; then
	echo "Set ORCH_HOST (e.g. ORCH_HOST=your-server make up) or define ORCH_HOST in .env.remote" >&2
	exit 2
fi
LOCAL_PORT=${ORCH_LOCAL_PORT:-4318}
STATE=${ORCH_STATE:-$HOME/.agent-workspace/tunnel}
PID_FILE=$STATE/tunnel.pid
LOG=$STATE/tunnel.log
URL=http://127.0.0.1:$LOCAL_PORT

# Runs the script on stdin remotely, in a shell with the same PATH as your own terminal there.
remote() {
	# Filtered on this side: a remote filter would be held open by the server it starts.
	ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" 'exec bash -lic "bash -s"' 2> >(grep -v -e 'job control' -e 'terminal process group' >&2)
}
reachable() { ssh -o BatchMode=yes -o ConnectTimeout=8 "$HOST" true >/dev/null 2>&1; }
answers() { curl -sf -m 5 -o /dev/null "$URL/api/auth/me"; }
tunnel_pid() {
	local pid
	pid=$(cat "$PID_FILE" 2>/dev/null) || return 1
	# A recycled process number must not be mistaken for the tunnel.
	ps -o command= -p "$pid" 2>/dev/null | grep -q 'remote.sh tunnel-loop' && echo "$pid"
}

case "${1:-}" in
install)
	rsync -a \
		--exclude .git \
		--exclude .github \
		--exclude node_modules \
		--exclude build \
		--exclude .svelte-kit \
		--exclude 'test-results*' \
		--exclude playwright-report \
		--exclude coverage \
		--exclude prototypes \
		--exclude docs/local \
		--exclude docs/screenshots \
		--exclude docs/captures \
		--exclude '.env*' \
		./ "$HOST:orch/"
	remote <<'R'
set -e
cd ~/orch && npm install && npm run build
R
	;;
start)
	remote <<'R'
cd ~/orch 2>/dev/null && [ -f build/index.html ] || { echo "Orch is not installed there. Run: make remote-install"; exit 1; }
listener() { ss -ltnpH "sport = :4317"; }
if [ -n "$(listener)" ]; then
	pid=$(listener | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1)
	# Programs of other accounts are listed without a pid.
	if [ -n "$pid" ] && grep -qa server/main.ts "/proc/$pid/cmdline"; then echo "Orch is already running there (pid $pid)"; exit 0; fi
	echo "Port 4317 is used by another program there"; exit 1
fi
d=~/.agent-workspace; mkdir -p "$d/logs"; chmod 700 "$d"
# No access token (Product Owner decision): only this computer and the tunnel can reach the port.
AW_ROOTS="$HOME" setsid nohup node scripts/start.mjs >>"$d/logs/server.log" 2>&1 </dev/null &
pid=$!
for _ in $(seq 1 40); do
	sleep 0.5
	kill -0 "$pid" 2>/dev/null || break
	[ -n "$(listener)" ] && { echo "Started"; exit 0; }
done
echo "Orch did not start:"; tail -n 20 "$d/logs/server.log"; exit 1
R
	;;
stop)
	remote <<'R'
pid=$(ss -ltnpH "sport = :4317" | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1)
if [ -n "$pid" ] && grep -qa server/main.ts "/proc/$pid/cmdline"; then kill "$pid" && echo "Stopped"; else echo "Not running"; fi
R
	;;
network)
	if reachable; then echo "Network: $HOST is reachable"; exit 0; fi
	echo "$HOST does not answer. Turn on Tailscale on this Mac, and check that the server is on: tailscale status"
	exit 1
	;;
tunnel)
	if pid=$(tunnel_pid); then echo "Tunnel already running (pid $pid): $URL"; exit 0; fi
	if lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN >/dev/null; then echo "Port $LOCAL_PORT is in use. Choose another: ORCH_LOCAL_PORT=4320 make tunnel"; exit 1; fi
	mkdir -p "$STATE"
	nohup bash scripts/remote.sh tunnel-loop >"$LOG" 2>&1 </dev/null &
	echo $! >"$PID_FILE"
	for _ in $(seq 1 30); do lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN >/dev/null && break; sleep 0.5; done
	exec bash scripts/remote.sh status
	;;
tunnel-loop)
	child=
	delay=5
	trap '[ -n "$child" ] && kill "$child" 2>/dev/null; exit 0' TERM INT
	while :; do
		began=$SECONDS
		ssh -N -o BatchMode=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=2 \
			-L "127.0.0.1:$LOCAL_PORT:127.0.0.1:4317" "$HOST" &
		child=$!
		wait "$child" || true
		# Back off while the computer is unreachable; start over after a connection that lasted.
		[ $((SECONDS - began)) -gt 60 ] && delay=5
		echo "$(date '+%F %T') connection ended; retrying in $delay seconds"
		sleep "$delay" & child=$!
		wait "$child" || true
		delay=$((delay * 2 > 60 ? 60 : delay * 2))
	done
	;;
tunnel-stop)
	if pid=$(tunnel_pid); then kill "$pid" && echo "Tunnel stopped"; else echo "Tunnel is not running"; fi
	rm -f "$PID_FILE"
	;;
status)
	if reachable; then echo "Server: $HOST is reachable"; else echo "Server: $HOST does not answer (is Tailscale on?)"; fi
	if ! pid=$(tunnel_pid); then echo "Tunnel: not running (make tunnel)"; exit 0; fi
	if ! lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN >/dev/null; then echo "Tunnel: reconnecting (pid $pid), see $LOG"; exit 0; fi
	echo "Tunnel: connected to $HOST (pid $pid)"
	if answers; then echo "Orch:   $URL"; else echo "Orch:   not answering on $HOST (make remote-start)"; fi
	;;
*)
	sed -n '2,3p' "$0"; exit 2
	;;
esac
