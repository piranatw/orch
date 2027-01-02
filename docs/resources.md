# Resource Protection

Orch is an opportunistic, low-priority workload. Whatever else runs on the same computer comes first: agents wait when there is no room, and as a last resort one is stopped and continues later.

Everything below is on by default. See and change it under **Server Resources** in the app.

## How it works

| Part | Where | What it does |
|---|---|---|
| Isolation | `server/resources/isolation.ts` | Every local agent, verification command and terminal gets its own systemd scope in `orch-workers.slice`. |
| Governor | `server/resources/governor.ts` | Decides whether and where the next agent may start, and when one has to stop. |
| Housekeeper | `server/resources/housekeeper.ts` | Every 6 hours, project by project: removes old detail and leftovers, measures worktrees, compacts the database. |

**Admission.** Before a task starts, the engine checks the limits (in total, per computer, per project), free memory, and the pressure level, and marks the task as running in the same SQLite transaction. That mark *is* the reservation, so it cannot leak and it survives a restart. Work that does not fit stays queued with the reason shown; the wait is not charged to the task's run time. A lead that only waits for agents it started does not take a place from them.

**Pressure** comes from `/proc/stat`, `/proc/meminfo`, `/proc/pressure/*`, `statfs` and the slice's cgroup files. These are read every 10 seconds while agents run or wait, when the page is open, and otherwise not at all.

| Level | Effect on this server |
|---|---|
| ok | The configured limits |
| elevated | Half as many agents |
| critical | No new agents. If memory, disk stalls or an almost full disk persist (30 s), the newest agent is stopped |

The level rises at once. It falls only after every value is 20% better than its threshold for the whole cooldown (60 s).

**A stopped agent** keeps its worktree, its provider conversation and its task. It continues in the same conversation after 60 s, then 120 s, then 240 s; after three stops the task is marked as stopped and waits for you to resume it.

**Other computers** are used only if you list them for a project (**Change limits → Rules for one project**), only while this server is busy, and only for builders and reviewers that have not started yet. The tool, model and Auto mode must be available there; for writing agents the folder must be a clone at the same commit. Running work is never moved. A worker that could not start there is retried, then returns here.

**Context** stays in SQLite. Each finished task adds a few lines to the project memory (at most 30 per section). After 90 days the step-by-step detail (tool calls, prompts, diffs) is dropped; requests, messages, answers, reports and token usage are kept.

## Installing on a shared Ubuntu server

Memory and process limits work without an administrator. Exact CPU and disk limits need one step, because Ubuntu 22.04 only delegates `memory` and `pids` to user services:

```bash
# 1. Administrator, once
sudo install -Dm644 deploy/systemd/orch-delegate.conf /etc/systemd/system/user@.service.d/orch-delegate.conf
sudo systemctl daemon-reload
# Takes effect the next time your user manager starts: after a reboot, or
#   sudo systemctl restart user@$(id -u)
# which also stops every other user service and agent you have running.

# 2. As yourself
install -Dm644 deploy/systemd/orch.service ~/.config/systemd/user/orch.service
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now orch
```

The server runs in its own service with its own small budget, so agents that exhaust theirs do not end it.

Then open **Server Resources** and, on a shared server, set **Isolation** to *Required*: nothing starts if the sandbox stops working. Check it from a shell:

```bash
systemd-cgls --user-unit orch-workers.slice     # every agent is in here
systemctl --user show orch-workers.slice -p MemoryHigh -p MemoryMax -p CPUQuotaPerSecUSec
```

Starting Orch with `nohup` or `make up` works too; only the separate budget of the server itself is missing then.

## Defaults

All agents together get 50% of the processors, 30% of the memory (slowed down above 24%), 1 GB of swap and 4096 processes. One agent gets at most 60% of that memory. 6 agents in total, 4 per computer, 3 per project. 10% of the memory always stays available. Fewer agents below 15% free disk, none below 8%.

Until the CPU controller is delegated, agents run at `nice 10` on the first 50% of the cores instead.

| Variable | Meaning |
|---|---|
| `AW_RESOURCE_GUARD=off` | Turns limits, waiting and automatic clean-up off |
| `AW_WORKER_SLICE` | Another slice name, for a second installation |

## Ways out that were checked

| Path | State |
|---|---|
| `setsid`, `nohup`, daemons | Stay in the scope, and end with the job |
| Docker and Podman sockets | Hidden from agents. Membership in the `docker` group equals administrator access |
| `systemd-run`, `systemctl --user`, D-Bus | Sockets hidden |
| Moving to another cgroup | The cgroup tree is read-only |
| `sudo` and other setuid programs | Have no effect inside the sandbox |
| Undoing the mounts | Refused by the kernel, also from a nested namespace |

## Known limitations

This protects against runaway work. It is **not a security boundary** against a hostile agent, which still runs as your user.

- **Credentials.** An agent that can read your `kubectl` configuration can start work *inside* the cluster, and one that can use your SSH keys can log in to this computer again, outside the limits. Add such folders (`~/.kube`, `~/.minikube`) to the hidden list if agents do not need them.
- **Programs that already run.** An agent that talks to a service outside its scope, such as a Bazel server you started, uses that service's resources.
- **Docker restarted.** If the Docker daemon is restarted while an agent runs, that agent may see the new socket until its turn ends.
- **Your own shells** opened in Orch have limits but no sandbox, so you can use Docker there. Interactive agents have both.
- **CPU affinity** can be changed by the agent itself. The delegated CPU limit cannot.
- **Disk weight** has no effect with the `none` I/O scheduler that NVMe disks normally use. Set a disk speed instead.
- **Disk space** is not capped per agent; that needs filesystem quotas.
- **Other computers** apply their own limits. Orch only checks their free memory and disk, and how many agents it runs there.
- Two Orch servers must not share one data folder.
- Recent decisions are kept in memory and start empty after a restart. Stops and failures are saved.

## Testing

```bash
npx vitest run tests/unit/resources.test.ts tests/integration/resources.test.ts tests/integration/containment.test.ts
```

The state of the computer is scripted in these tests, so they create no load. The containment tests use a real slice of their own and are skipped where systemd is missing.

One test really uses up memory, inside a 128 MB scope. Run it on a spare computer or VM, never next to live services:

```bash
ORCH_STRESS=1 npx vitest run tests/integration/containment.test.ts
```

## Rolling back

- **Quickly:** untick **Protect this server**, or start with `AW_RESOURCE_GUARD=off`. Running agents finish within the limits they started with.
- **The older version:** replace the code. Migration `0001` only adds indexes, so older code works with the same database.
- **systemd:** `systemctl --user disable --now orch`, remove the two installed files, then `systemctl --user daemon-reload` and `sudo systemctl daemon-reload`. The slice limits are runtime settings and are gone after a reboot, or at once with `systemctl --user revert orch-workers.slice`.
