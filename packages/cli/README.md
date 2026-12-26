# `@agentfactory/cli`

Unified cross-platform CLI (`af` / `agentfactory`) for setting up, diagnosing, and running AgentFactory (web board + supervisors) on Linux, macOS, and Windows.

## Commands

Run via npm scripts from the repo root. They go through `scripts/af.mjs`, which runs the compiled CLI, so the CLI and the core it loads come from one build. With no compiled output under `packages/` at all, the first command, whichever it is, runs `npm run build` and then does its work. If that build fails, nothing is run. With `--no-build` the command is refused.

Once any output is there the script never builds. It checks three things in this order, and refuses the command at the first that does not hold:

1. **The entry files** `packages/core/dist/index.js` and `packages/cli/dist/index.js` are there. Otherwise: `Needed to run the CLI and not found: …`
2. **The stamp** `packages/core/dist/build-version.json` is there: `npm run build` writes it when its compile is done. Otherwise: `Nothing says that the compile finished: …`
3. **The call number** in the compiled CLI is the one the script uses. Otherwise: `No call number was found in …`, or the two numbers. A build from before the CLI ran this way has none.

Each message says what to run. Where a check does not hold but the compiled CLI is there, two commands are still tried: `npm run stop` with no further arguments, and `npm run logs` with any.

Nothing else is checked: a build is used as it is, also when the source is newer. After a pull, or a change to the CLI, run `npm run build`. When a service's own output is missing, `up`, `start` and `restart` build it in dist mode, as the CLI has always done (`--no-build` turns that off).

| Command | Shortcut | Description |
|---|---|---|
| `npm run af -- init` | `npm run init` | Interactive wizard creating `agentfactory.json`, starter `*.config.json` files (adapted to detected CLIs), `.env`, and optional initial human login token. Pass `--yes` for non-interactive defaults or `--force` to overwrite existing files. |
| `npm run af -- doctor` | `npm run doctor` | Preflight checks: Node >= 26, `node_modules`, `git`, `claude`/`codex`/`agy` CLIs, build freshness, DB access, port availability / `/health`, config validation, DB-path alignment, and required env credentials. Pass `--json` for machine-readable output. |
| `npm run af -- up` | `npm start` | Foreground runner: loads `.env`, auto-builds missing `dist/`, starts `web` and waits for `/health`, then starts enabled supervisors with colour-tagged logs. Restarts any part that exits unexpectedly with growing waits (1s..60s, up to 10 quick restarts before giving up; resets to 1s after 60s healthy uptime). `Ctrl+C` and `stop` cancel waiting restarts and stop all process trees cleanly. |
| `npm run af -- start` | — | Supervised background runner: builds if needed, spawns one detached `af up` launcher (`.agentfactory/logs/launcher.log`) that supervises `web` + enabled supervisors and restarts any part that exits, waits up to 60s for readiness, and exits. |
| `npm run af -- status` | `npm run status` | Shows the running launcher (foreground or background) and every service's state (`running`, `restarting`, `given up`, `external`, `stopped`, `crashed`, `unverified`, `unknown`), PID, uptime, mode, restart counts, board `/health`, and DB supervisor heartbeats. Pass `--json` for JSON output. |
| `npm run af -- logs [service]` | `npm run logs` | Prints the last 50 lines from `.agentfactory/logs/` (pass `launcher` or a service name to filter; `-n <count>` and `-f` to follow live). |
| `npm run af -- restart [services...]` | — | Bare `restart` stops a background stack (including its launcher) or legacy unmanaged parts, rebuilds if `--build`, and starts a fresh background `af up`; beside a foreground `af up` it refuses instead of moving parts to the background. `restart <part>` replaces or starts one part (still beside a running launcher). |
| `npm run af -- stop [services...]` | `npm run stop` | Gracefully stops all (or named) managed services and cleans up `.agentfactory/state.json`. Whole `stop` also ends a background `af up` (by verified PID and start time), while a foreground `af up` is left to exit on its own. Named `stop`/`restart` is refused while a background launcher is still starting. |

## What runs in a checkout

- **Automatic restarts in `af up` and `af start`.** `af start` spawns one detached `af up` launcher (writing launcher output to `.agentfactory/logs/launcher.log` while each part keeps its own `<service>.log`), records it under the checkout lock, releases the lock, and waits up to 60s (excluding build time, without holding the lock) for readiness. On failure, timeout, or `Ctrl+C`, it prints the tail of `launcher.log` and under the lock cleans up only its own launch — stopping only launcher-owned parts when its recorded launcher is still current, leaving a winning second `start` or a part started meanwhile by a named `restart` untouched. Any part that exits while `af up` runs (including exit code 0 when nobody stopped it) is restarted with exponential backoff (`1s, 2s, 4s, 8s, 16s, 32s`, capped at `60s`, up to 10 quick restarts / ~5 minutes total). After 10 consecutive quick restarts fail, `af up` leaves that part down, logs one line pointing to its log file, and records `given_up` in `.agentfactory/state.json` (shown by `status` until cleared by `stop` or the next start). A part that stays up for at least `60s` resets its backoff to `1s` while keeping its total restart count. `Ctrl+C`, `stop` (which marks parts `stopping` before signalling and cancels waiting restarts), and `restart` never trigger a duplicate restart.
- **One stack per checkout.** `up` and `start` are refused while anything that `af` started in this checkout still runs, whatever parts they are asked for. They name each part, and the `af up` that holds it, with its process id and start time, and exit with 1. A bare `restart` replaces a background launcher (or upgrades legacy unmanaged parts without a launcher) and keeps the active/waiting selection, while refusing beside a foreground `af up` so it never moves foreground parts to the background. `restart <part>` replaces that part (cancelling any waiting restart first), or starts it when it does not run; beside a running `af up` it still starts the part outside the launcher for now. `af` does not know what was started another way.
- **One command at a time.** While another command holds the checkout lock, `up`, `start`, `restart` and `stop` wait up to 4 seconds for it to clear and then, if it is still held, do nothing and exit with 1 with the busy message (the detached background launcher waits up to 30 seconds for the handoff). After the wait, the command acts on what runs then, not on what ran when it was typed. `up` counts as at work until all its parts are started; `start` releases the lock once its launcher is recorded and waits up to 60 seconds for readiness without holding it. So `stop` cannot interrupt a build or the wait for the board (15 seconds at most): wait, or press `Ctrl+C` in the terminal of that command. `restart <part> --build` builds while the other parts run. `status` and `logs` always work.
- **A process is known by its id and its start time**, as the operating system reports it. An id that has passed to another process is never taken for a part and never ended. On Windows each look takes about a second and needs an account that may query WMI. Without that, `up` fails before it starts any parts. `start` fails if it needs to query WMI. Where it had already started parts, it tries to end them again and names any that still runs. Recorded parts whose process ids are in use read as `unverified`.
- **`unverified`** means that the recorded id is in use and `af` cannot tell by what: the entry holds no start time, as in a state file from an older `af`, or the start time could not be read, or the system gives none. Such a process is not ended and not replaced, and `up`, `start` and a `restart` of that part are refused. Make sure whether it is this checkout's part, end it yourself if it is, and delete `.agentfactory/state.json` once nothing of this checkout runs.
- **A state file that cannot be read**, or that is not one of this `af`, is not taken for an empty one. When `up`, `start`, `restart` or `stop` finds it so as it begins, it does nothing, does not write over the file, names it and what was found, and exits with 1. `status` says the same, shows every part as `unknown` and exits with 0; with `--json` the reason is in `stateError`. Make sure nothing of this checkout runs, then delete `.agentfactory/state.json`. A missing file means that nothing is recorded.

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

## Local Token Usage Report (`npm run usage`)

Standalone report of local Claude Code, Codex, and Antigravity session files (never opens the board, board database, or network; runs compiled `packages/cli/dist/usage.js` directly without `af.mjs`):

```bash
npm run usage -- [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--prices <file.json>] [--out <folder>]
```

- **Inputs:** `~/.claude/projects/**/*.jsonl` (including `subagents/`), `~/.codex/sessions/**/rollout-*.jsonl{,.zst}`, `~/.codex/archived_sessions/*.jsonl{,.zst}`, and `~/.gemini/antigravity-cli/conversations/*.db`. Reads counts, model, timestamps, folder, branch, and IDs only; prompt/answer text, titles, previews, step payloads, and search tables are never read or logged.
- **Antigravity format & read-only access:** Antigravity figures rest on an undocumented local SQLite/protobuf format verified against `agy 1.6.3`. `node:sqlite` is loaded only when Antigravity `.db` files exist. Quiet databases open with `?mode=ro&immutable=1` and re-check `.db`/`-wal` stability; databases with a `-wal`/`-shm` file, held open, or modified during a direct read are copied (`.db` and `-wal`, never `-shm`) to a temporary directory, checked for size/mtime stability (one retry, else `incomplete`), read there, and deleted so Antigravity's folder is never written to. With `--since`, Antigravity files whose newer `.db`/`-wal` mtime is more than a day before `--since` are skipped. A conversation with several folders is booked on the first one; if they belong to different repositories, it is marked as `inferred`. Files missing expected tables/fields or with bad protobuf, out-of-range timestamps, or token mismatches yield no numbers and are reported as `unknown_format`.
- **Outputs:** Terminal tables (per repository, per repository and branch, daily active sessions, and read/audit counts) plus three CSVs (`usage.csv`, `active-sessions.csv`, `read-counts.csv`) in `--out` (default `~/.agentfactory-usage/`). Refuses any `--out` inside a git work tree.
- **Prices (`--prices`):** JSON `{ "asOf": "YYYY-MM-DD", "models": { "<model id>": { "input": n, "cacheRead": n, "cacheWrite5m": n, "cacheWrite1h": n, "output": n } } }` in USD per 1M tokens. No built-in prices are shipped; missing models stay unpriced. Cache writes without a known lifetime use `cacheWrite5m` only when the model defines no `cacheWrite1h` rate; otherwise they stay unpriced. Figures are **list price equivalent** (not money spent). **Not covered:** fast mode and long contexts.
- **Notes:** Totals include AgentFactory board workers (do not add them to board figures). Git repositories without an `origin` remote are reported as `local:<root>` (`inferred`); other unknown folders show the first three path parts below the drive/root. Active sessions count a 10-minute window after each response as a lower bound (kind `all` combines `main` + `exec` without sub-agents using its own concurrency peak; silent agents waiting on long commands are not counted). Audit counts for `repeats dropped`, `conflicts`, `bad lines`, `not counted` (including Antigravity compaction steps, which do hold tokens without a model name — so the Antigravity total is slightly low), `without id`, `without usage` (failed/aborted Antigravity responses), `unknown format`, and `rejected` cover all files read before date filtering, while `responses` and token totals cover only the selected date range. Copied history across different sessions (for example, a forked Codex session copying an earlier session's events) is not re-attributed across sessions.
- **Known edge cases (not observed in local logs):** A Claude response written once with and once without its `requestId` would count twice (not seen in local logs). A Codex file containing duplicate `response_id` entries in `token_usage_record` could over-match legacy `token_count` events in mixed files. In Antigravity logs, per-attempt retry entries (`gen_metadata` `1.17.2`) held no extra tokens beyond `1.4`, and no response ID appeared in more than one conversation database (parent/sub-agent; still deduplicated by response ID).

## Pull Request Token Usage (`npm run usage:prs`)

Attributes `usage.csv` (from offline `npm run usage`, which now appends `repo_unknown_reason`) to GitHub pull requests and writes `usage-by-pr.csv` beside it:

```bash
npm run usage:prs -- --repos owner/name[,owner/name] [--in <folder>]
```

- **GitHub reads:** One read-only `gh api --hostname github.com --method GET --paginate --jq ... repos/<owner>/<name>/pulls?state=all&sort=created&direction=asc&per_page=100` call per named repository (no shell, no token read/stored). Any `gh`, JSON, field, duplicate PR number, older-CSV, or control-sum error aborts before writing.
- **Matching & totals:** Case-insensitive repo, exact branch, same-repo `head.repo.full_name` (forks/missing never match) into `matched by branch`, `after the merge`, `on main or detached`, `branch without pull request`, or `not clear`; `matched by branch` means recorded on that branch; work in a shared folder that stays on a merged branch shows up as `after the merge` (also shown beside the PR in `After Merge`, without adding it again). `repo_source=inferred` tokens are shown per repository. `missing_folder` rows uniquely fitting one PR across named repos appear as `probably also` (never added to any sum). Unpriced tokens stay `unpriced`, never `$0.00`; parts match `usage.csv` exactly in tokens and to the 6th decimal in price.
