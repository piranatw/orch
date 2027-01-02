# Development & Testing

## Local Development

Run all commands from inside the `orch/` directory:

```bash
npm install
npm run dev:server   # API + WebSocket server on 127.0.0.1:4317 (tsx watch)
npm run dev          # Vite SvelteKit dev server with HMR, proxied to :4317
```

## Type Checking & Production Build

```bash
npm run check        # svelte-kit sync + svelte-check + server tsc
npm run build        # Static SvelteKit SPA output to build/
```

## Testing Architecture

Automated tests never touch your real `~/.agent-workspace` data directory or spend subscription quota:

- **Fixture CLIs (`tests/fixtures/fake-cli.mjs`):** Replay each provider's real structured output stream (`codex`, `agy`, `claude`) so unit, integration, and E2E tests exercise the real adapters, job runner, orchestration engine, and SQLite store under an isolated temporary `AW_HOME`.
- **Loopback SSH (`tests/sshd.ts`):** Starts a temporary local `sshd` to test SSH host key verification, SFTP confinement, remote detached jobs, and remote `tmux` terminals.
- **Playwright E2E (`tests/e2e/`):** Builds the SPA, boots an isolated fixture server on `:4399`, and runs browser checks across desktop and phone viewports. Screenshots are written to `test-results-e2e/screenshots/` (gitignored).

### Running Tests

```bash
npm test             # Unit + integration suites (Vitest)
npm run test:e2e     # Browser E2E tests (first run: npx playwright install chromium-headless-shell)
npm run test:live    # Smoke test against real installed CLIs in a throwaway folder (uses quota)
```

### Test Layout

- `tests/unit/` — Pure state-machine transitions, CLI argument policies, and UI domain helpers (`chat`, `tasks`).
- `tests/integration/` — Domain-scoped integration suites (`access`, `core-local-host`, `ssh-remote`, `provider-adapters`, `skills-harness`, `orchestration-engine`, `usage-accounting`, `git-cross-machine`, `intervention`, `live`, `notifications`, `robustness`, `workspace`, `resources`, `containment`).
- `tests/e2e/` — Full-stack browser flows via Playwright.
- `tests/live/` — Optional live CLI verification script (`live-check.ts`).

## Database Migrations

SQLite schema lives in `server/db/schema.ts` with versioned Drizzle migrations in `server/db/migrations/`:

```bash
npm run db:generate  # Generate SQL migration after editing server/db/schema.ts
```

## Local Notes & Prototypes

Keep personal host notes, active handoffs, archived specs, screenshots, captures, and UI prototypes inside `docs/local/` or `prototypes/` (both are gitignored).
