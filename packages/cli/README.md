# `@agentfactory/cli`

Unified cross-platform CLI (`af` / `agentfactory`) for setting up, diagnosing, and running AgentFactory (web board + supervisors) on Linux, macOS, and Windows.

## Commands

Run via npm scripts from the repo root. They go through `scripts/af.mjs`, which runs the compiled CLI, so the CLI and the core it loads come from one build. With no compiled output under `packages/` at all, the first command, whichever it is, runs `npm run build` and then does its work. If that build fails, nothing is run. With `--no-build` the command is refused.

Once any output is there the script never builds. It checks three things in this order, and refuses the command at the first that does not hold:

1. **The entry files** `packages/core/dist/index.js` and `packages/cli/dist/index.js` are there. Otherwise: `Needed to run the CLI and not found: …`
2. **The stamp** `packages/core/dist/build-version.json` is there: `npm run build` writes it when its compile is done. Otherwise: `Nothing says that the compile finished: …`
3. **The call number** in the compiled CLI is the one the script uses. Otherwise: `No call number was found in …`, or the two numbers. A build from before the CLI ran this way has none.

Each message says what to run. `stop` and `logs` are still tried after a refused check, when the command comes first, the compiled CLI is there and neither the version nor the help is asked for.

Nothing else is checked: a build is used as it is, also when the source is newer. After a pull, or a change to the CLI, run `npm run build`. When a service's own output is missing, `up`, `start` and `restart` without `--dev` build it, as the CLI has always done (`--no-build` turns that off).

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
- `--dev` — run the services via `tsx` + Vite dev server (the CLI itself still runs from `dist/`)
- `--build` / `--no-build` — force or skip `npm run build`
- `--port <port>` — override web board port (default `8787`)
- `--db <path>` — override SQLite DB path (default `./agentfactory.db`)
- `--auth <none|token>` — override web board auth mode

## Supervisor config files

`dispatcher.config.json`, `reviewer.config.json`, `watcher.config.json` and `intake.config.json` are files of your machine: git ignores them, `init` writes them, and each has an example in `packages/<name>/<name>.config.example.json`. A first `init` enables the watcher, since the default flow ends with it opening and merging the pull request.

A supervisor never starts on settings nobody chose. When `agentfactory.json` turns a supervisor on and its config file is missing, `up` and `start` name the file and start nothing. `restart` does the same, and stops nothing, when that supervisor is one of those it is about to restart. A supervisor that `agentfactory.json` does not name (every supervisor, without `agentfactory.json`) runs when its config file is found; without the file it is left out, and `up`, `start` and `restart` say so, also when they start nothing. One that `agentfactory.json` turns off is not mentioned. `restart` restarts what is running, whatever `agentfactory.json` says by then: after changing which supervisors run, use `stop` and then `start`.

On a machine that is set up, `init` keeps what `agentfactory.json` says: which supervisors run, whether the board runs and where each config file is. It turns on only a watcher that `agentfactory.json` does not name, and only a first setup turns the dispatcher and the reviewer on because an agent CLI is found. `init` does not read `.env`: where `.env` names another database than `agentfactory.json`, it says at its end that a start opens another database than the one in the configs or the login token it wrote. `init` writes the default file names in the checkout only: a config that `agentfactory.json` keeps at another path, and a file that two supervisors that are on both read, is never written or written over, with `--force` or without. `doctor` lists the supervisors a start leaves out. A watcher config that `init` writes is a starter that serves every workspace, so it does not bring back a config a machine lost: [`docs/versioning.md`](../../docs/versioning.md#local-config-files) does.

## Configuration Precedence

1. Explicit CLI flags (`--port`, `--db`, `--auth`, `--only`, `--skip`, `--dev`)
2. Shell environment variables (`PORT`, `AGENTFACTORY_DB`, `AUTH_MODE`, `GITHUB_TOKEN`, `AZDO_PAT`, …)
3. `.env` file at repo root (auto-loaded, never overrides shell env)
4. `agentfactory.json` manifest (or auto-discovery of existing `*.config.json` files when absent)
5. Built-in defaults (`port: 8787`, `db: "./agentfactory.db"`, `authMode: "none"`)
