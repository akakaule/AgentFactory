# @agentfactory/dispatcher

A small Node supervisor that turns the AgentFactory queue into throughput with **no human
in the loop**. It polls the DB for queued tasks and spawns **one fresh headless Claude or Codex
session per task** — the session claims the task, works it to `submit_result`, and exits.

## Why a session per task

- **Staleness immunity.** A long-lived interactive worker freezes its MCP tool
  descriptions and protocol at connect time. A fresh `claude -p` per task is always born
  with the current MCP build — the structural cure for the unpushed-branch incident.
- **Crash containment.** A dead session costs *one attempt on one task*. The dispatcher —
  which knows the session died — releases the claim with the log tail attached, instead of
  leaving the task stranded `in_progress` until a human notices.
- **Measured metrics.** Usage is parsed from the CLI's own JSON result and recorded via
  `core.addTaskMetrics` — authoritative numbers, not agent self-estimates.

The **spawned session** claims via `get_next_task` so claim atomicity, protocol delivery,
and worker attribution share one path. N racing sessions are pinned to their intended task
key and stage, or get `{ task: null }` and exit cleanly; a worker cannot claim another stage
while using the model selected for its original task. In DB mode the dispatcher polls SQLite
directly and needs no web server; board mode polls the board over HTTP.

## Run

```sh
npm run build                              # from the monorepo root
node packages/dispatcher/dist/index.js [path/to/dispatcher.config.json]
# or, during development:
npm run dispatcher:dev -- path/to/dispatcher.config.json
```

The config path defaults to `dispatcher.config.json` in the current directory. `db` and the
`logs/` directory are resolved relative to the config file. Stop with Ctrl-C — in-flight
sessions are killed.

## Config (`dispatcher.config.json`)

| Field | Default | Meaning |
|-------|---------|---------|
| `db` | — (XOR with `board`) | Path to the agentfactory sqlite DB. |
| `board` | — (XOR with `db`) | Remote board `{ url, token \| tokenEnv, workerToken \| workerTokenEnv }`. `token` is a supervisor token; the worker token is required and must be a plain service token (`npm run token -- --label worker --service`). The dispatcher does not start without it. |
| `workspaces` | — (optional) | Workspace slugs to serve. **Omit to serve every workspace in the DB** (opt-out model) — the list is re-read each tick, so a workspace created on the board is dispatched automatically, with no config edit and no restart. When present, pins the dispatcher to exactly these slugs (opt-in back-compat). |
| `excludeWorkspaces` | `[]` | Workspace slugs to **never** serve — the opt-out escape hatch (a scratch/demo workspace). Applied whether or not `workspaces` is set. |
| `maxConcurrent` | `1` | Max concurrent sessions **per workspace**. Same-repo parallelism is opt-in — shared local resources (test DBs, ports) make 1 the safe default. |
| `pollSeconds` | `15` | Queue poll interval. A spawned worker's pre-claim execution is refreshed once per tick and reconciled as abandoned (one `failure/v1` note, attempt refunded, respawned) once unrefreshed for the 5-minute execution lease (or `2 × pollSeconds`, if longer), so dispatchers sharing a board may poll at different rates. |
| `permissionMode` | `acceptEdits` | `claude --permission-mode` for unattended sessions. `bypassPermissions` is supported but for contained environments only. |
| `claudeArgs` | `[]` | Extra args appended to **every** `claude` invocation, regardless of stage. |
| `codexArgs` | `[]` | Extra args for Codex workers only. |
| `stageEngines` | Claude for every stage | Optional `description`, `plan`, `implementation` entries, each `claude` or `codex`. |
| `stageArgs` | — (optional) | Per-stage extra args — see [Per-stage model selection](#per-stage-model-selection). |
| `maxSessionMinutes` | `60` | Wall-clock cap; past it the supervisor kills a session (counts as an attempt) once its worker is also silent for `sessionIdleMinutes`. |
| `sessionIdleMinutes` | `15` | Board-heartbeat idle window. A session past `maxSessionMinutes` is kept while its worker called `report_progress` (locally or over HTTP) within this window. The supervisor's own liveness touches never count. `0` makes `maxSessionMinutes` a hard cap. |
| `maxAttempts` | `2` | Attempts a task gets before it is skip-listed and left queued until it is restarted (by a human, or once by an agent through `restart_task`). |
| `staleClaimMinutes` | `120` | DB-scan reaper threshold. Each tick, an `in_progress` claim with no live child (a dispatcher orphan left by a restart, or an abandoned interactive `/work-task` claim) is released back to `queued` once its staleness — now − (live heartbeat, else `claimed_at`) — exceeds this. A still-alive orphaned worker keeps heartbeating and is left alone. `0` disables it; keep it ≥ `maxSessionMinutes`. |
| `cleanupCancelled` | `true` | Remove a cancelled task's worktree (`<repoPath>/.worktrees/<key>`) from this machine's clone when nothing unpublished would be lost: clean, and its head on origin. The branch is kept, locally and on origin. `false` leaves cancelled tasks' worktrees in place. |

See [`dispatcher.config.example.json`](./dispatcher.config.example.json).

### Per-stage model selection

Choose the CLI with `stageEngines`, then its model and reasoning using `stageArgs`:

```json
{
  "db": "./agentfactory.db",
  "stageEngines": { "plan": "codex", "implementation": "codex" },
  "stageArgs": {
    "plan": ["--model", "gpt-6-astra", "-c", "model_reasoning_effort=\"medium\""],
    "implementation": ["--model", "gpt-5.6-luna", "-c", "model_reasoning_effort=\"high\""]
  }
}
```

Unspecified stages use Claude. Stage args belong to the selected CLI: Codex never
receives `claudeArgs`. Unknown configuration keys now fail startup. Agent Prompts
in the UI configure instructions, not model/engine selection.

### Setting models from the board

The **Agents** modal's *Models* tab sets the engine, model and reasoning effort for each
stage on the board (stored in `app_kv` `agent_models`, `GET|PUT /api/agent-models`), and
a workspace can override any stage in *Workspaces › Edit › Agent models*. The dispatcher
reads the settings every tick. For each task it takes the workspace override, then the
board's global setting, then this config file:

- when the board sets a stage, the session runs `<engine global args> + <profile flags>`
  (`--model`/`--effort` for Claude, `-m`/`-c model_reasoning_effort=…` for Codex). The
  stage's `stageArgs` are **not** passed, because they hold the model the board now owns;
- when the board sets nothing, the session runs exactly as this file describes.

At startup the dispatcher reports what this file sets per stage
(`POST /api/agent/agent-models/defaults`), so the Models tab can show it next to a stage
the board leaves unset.

### Disabling an engine from the board

The **Agents** modal has an *Engines* row with a *Claude enabled* / *Codex enabled*
toggle each (stored board-side, `GET|PUT /api/engines`). The dispatcher re-reads it
every tick, so no config edit or restart is needed when, say, Codex runs out of
credits:

- a stage whose configured engine is disabled runs on the other engine, using only that
  engine's global args (`claudeArgs` / `codexArgs`) — its `stageArgs` are model flags
  for the configured CLI and are dropped for the fallback;
- with both engines disabled, queued tasks are left untouched (no attempt burned) until
  one is re-enabled.

Codex uses `exec --json`, a stdin prompt, and task-local MCP configuration. The
AgentFactory server's tools are pre-approved for its worker protocol, matching
Claude's existing MCP allowlist; other servers keep their own policies. Its
`acceptEdits` mapping is workspace-write with network access and no interactive
approvals; `default`/`plan` use read-only; explicit `bypassPermissions` bypasses
the sandbox. These are execution permissions, independent of pipeline stage.
Install/authenticate Codex first. On Windows the npm launcher is resolved and run
through Node directly; `AGENTFACTORY_CODEX_BIN` may select an executable.

Codex events feed live/final transcripts and measured token totals. Configured
OTel uses `/v1/logs` with `X-Task-Key` (and optional static bearer header, as the
reviewer does); stdout usage is skipped when OTel owns accounting.

Rebuild after upgrading code and restart dispatcher/MCP (and the board for remote
HTTP workers) together. JSON-only changes need a dispatcher restart. Let active
workers finish before stopping the supervisor, which terminates its children.

The following is the existing Claude-only configuration:

A task walks three pipeline stages — `description` (write the spec + acceptance
criteria), `plan` (write the implementation plan, read-only), and `implementation`
(write the code). The first two are cheap prose; the third is the expensive, careful
work. `stageArgs` lets you hand each stage a different `claude` invocation — most
usefully a different `--model`:

```json
{
  "db": "./agentfactory.db",
  "workspaces": ["agentfactory"],
  "claudeArgs": ["--model", "sonnet"],
  "stageArgs": {
    "description": ["--model", "haiku"],
    "plan":        ["--model", "haiku"],
    "implementation": ["--model", "opus"]
  }
}
```

Resolution per session is `[...claudeArgs, ...stageArgs[stage]]` — the global
`claudeArgs` first, then the stage's args. Because they come **last**, a per-stage
`--model` overrides the global one (the `claude` CLI takes the last value of a
repeated flag). Any stage you leave out of `stageArgs` simply runs with `claudeArgs`.

The example above runs the two write-up stages on Haiku, the build stage on Opus, and
anything unspecified on Sonnet. `stageArgs` is wholly optional; omit it and every
stage runs identically (the original behaviour). Only the three stage keys above are
accepted — any other key is rejected at config load.

## Permissions

Codex workers always receive a narrow build-environment allowlist, including Windows
`ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432` and application-data paths, even
when no managed Git credential is configured. Start the dispatcher from a normal
shell containing those variables: an allowlist cannot recreate missing parent values.
Rebuild and restart the dispatcher to load changes to its worker launcher.

For Windows .NET failures, distinguish NuGet `ConfigurationDefaults` / null `path1`
(missing build-environment paths) from Schannel `SEC_E_NO_CREDENTIALS` (sandbox TLS
context). `dotnet nuget list source --configfile NuGet.config` tests initialization
only. Verify HTTPS and restore separately; a build using cached packages and audit
data does not prove fresh sandbox restores work. Keep certificate validation and
NuGet audit enabled. Record host verification separately if sandbox TLS fails.

Unattended sessions only get as far as the **target repo's** allowlist permits — the
session's cwd is the workspace `repoPath`, so that repo's `.claude/settings*.json` applies.
Build/test commands must be allowlisted there or the worker will stall on a permission
prompt it cannot answer.

## What the supervisor does

- **Spawns** `claude -p <worker prompt> --output-format json --permission-mode <cfg>
  --mcp-config <inline agentfactory server>`, cwd = workspace `repoPath`, env
  `AGENTFACTORY_WORKSPACE` + `AGENTFACTORY_WORKER=<ws>#<key>-a<attempt>` (the worker label,
  recorded as `claimed_by`, makes every attempt attributable on the board).
- **Reaps** each exit: parses the JSON result for measured metrics; if the task is still
  `in_progress` under that session's label (crash, non-zero exit, or timeout kill), it
  comments the log tail, releases the claim (`in_progress → queued`), and retries — up to
  `maxAttempts`, after which the task is skip-listed with a console warning.
- **Reaps stale claims** it does *not* hold: each tick it scans `in_progress` tasks and releases
  any whose live heartbeat (else `claimed_at`) is older than `staleClaimMinutes`, posting a
  `stale` `failure/v1` note. This recovers orphans left by a supervisor restart and abandoned
  interactive `/work-task` claims — the in-memory reap above only covers a child still running.
  A dispatcher-labelled orphan keeps its attempt budget; a foreign claim just returns to the queue.
- **Cleans up cancelled tasks' worktrees** on its first tick and every 20th tick after it (ticks 1, 21, 41, …):
  for each workspace it serves whose clone exists on this machine (`repoPathOverrides` apply), it
  looks at the `AF-<n>` directories under `<repoPath>/.worktrees/`, reads each task, and acts only
  when the task is `cancelled` (archived ones too) and none of this dispatcher's sessions owns it.
  A merge in progress there is aborted (`git merge --abort`). The worktree is then removed with
  `git worktree remove` (never `--force`) only if `git status --porcelain --untracked-files=all` is
  empty and its HEAD is the last-fetched tip of `origin/<branch>` or is contained in the origin
  default branch; git-ignored files (`node_modules`) go with it. Otherwise it is left and one line
  per run names the key, path and reason (uncommitted changes / head not published). The branch is
  never deleted, nothing is fetched or pushed, and a git failure for one worktree is logged without
  stopping the pass or the tick. `cleanupCancelled: false` turns this off.
- **Logs** every session to `logs/<key>-attempt-<n>.log` (stdout + stderr); the release
  comment quotes the tail.

In-memory attempt counters reset on dispatcher restart (acceptable v1).
