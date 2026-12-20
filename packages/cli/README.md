# `@agentfactory/cli`

Unified cross-platform CLI (`af` / `agentfactory`) for setting up, diagnosing, and running AgentFactory (web board + supervisors) on Linux, macOS, and Windows.

## Commands

Run via npm scripts from the repo root (works even before `npm run build`):

| Command | Shortcut | Description |
|---|---|---|
| `npm run af -- init` | `npm run init` | Interactive wizard creating `agentfactory.json`, starter `*.config.json` files (adapted to detected CLIs), `.env`, and optional initial human login token. Pass `--yes` for non-interactive defaults or `--force` to overwrite existing files. |
| `npm run af -- doctor` | `npm run doctor` | Preflight checks: Node >= 26, `node_modules`, `git`, `claude`/`codex`/`agy` CLIs, build freshness, DB access, port availability / `/health`, config validation, DB-path alignment, and required env credentials. Pass `--json` for machine-readable output. |
| `npm run af -- up` | `npm start` | Foreground runner: loads `.env`, auto-builds missing `dist/`, starts `web` and waits for `/health`, then starts enabled supervisors with colour-tagged logs. `Ctrl+C` stops all process trees cleanly. |
| `npm run af -- start` | — | Detached background runner: starts `web` + enabled supervisors in the background (idempotent — skips already-running services), writes PIDs to `.agentfactory/state.json` and logs to `.agentfactory/logs/<service>.log`. |
| `npm run af -- status` | `npm run status` | Shows every service's state (`running`, `external`, `stopped`, `crashed`), PID, uptime, mode, board `/health`, and DB supervisor heartbeats. Pass `--json` for JSON output. |
| `npm run af -- logs [service]` | `npm run logs` | Prints the last 50 lines from `.agentfactory/logs/` (use `-n <count>` and `-f` to follow live). |
| `npm run af -- restart [services...]` | — | Stops target (or currently running) services and starts them again. Pass `--build` to rebuild `dist/` in between. |
| `npm run af -- stop [services...]` | `npm run stop` | Gracefully stops all (or named) managed services and cleans up `.agentfactory/state.json`. |

## Common Flags

- `--only web,dispatcher` — run only listed services (`web`, `dispatcher`, `reviewer`, `watcher`, `intake`)
- `--skip watcher,intake` — exclude listed services
- `--dev` — run via `tsx` + Vite dev server (no build required)
- `--build` / `--no-build` — force or skip `npm run build`
- `--port <port>` — override web board port (default `8787`)
- `--db <path>` — override SQLite DB path (default `./agentfactory.db`)
- `--auth <none|token>` — override web board auth mode

## Supervisor config files

`dispatcher.config.json`, `reviewer.config.json`, `watcher.config.json` and `intake.config.json` are files of your machine: git ignores them, `init` writes them, and each has an example in `packages/<name>/<name>.config.example.json`. A first `init` enables the watcher, since the default flow ends with it opening and merging the pull request.

A supervisor never starts on settings nobody chose. When an enabled supervisor's config file is missing, `up`, `start` and `restart` name the file and start nothing, and `restart` stops nothing either. Without `agentfactory.json`, a supervisor that has no config file is left out and named in one line.

## Configuration Precedence

1. Explicit CLI flags (`--port`, `--db`, `--auth`, `--only`, `--skip`, `--dev`)
2. Shell environment variables (`PORT`, `AGENTFACTORY_DB`, `AUTH_MODE`, `GITHUB_TOKEN`, `AZDO_PAT`, …)
3. `.env` file at repo root (auto-loaded, never overrides shell env)
4. `agentfactory.json` manifest (or auto-discovery of existing `*.config.json` files when absent)
5. Built-in defaults (`port: 8787`, `db: "./agentfactory.db"`, `authMode: "none"`)
