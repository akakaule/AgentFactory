# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AgentFactory is a single-user local task board that serves as the **persistent state store + UI for an external agent loop**. The board never runs an agent itself — separate headless supervisors (`dispatcher`, `reviewer`) spawn `claude -p`/`codex`/`agy` (Antigravity) sessions that talk to the board over MCP, a third supervisor (`watcher`) verifies delivery (PR merge with actual check results retained) over plain REST, and a fourth supervisor (`intake`) runs Task Intelligence assessments over HTTP. The board owns lifecycle rules, state, and review; the agents do the work.

## Commands

Requires **Node >= 26** (uses the built-in `node:sqlite`). All commands run from the repo root.

```bash
npm install
npm run build            # tsc -b across all packages + web client (Vite)
npm test                 # vitest run (whole workspace)
npm run test:watch
dagger --progress=plain call ci   # hermetic Linux Node 26 CI container (npm ci + build + test)
dagger --progress=plain call check-security   # source security scan; fails on a HIGH or CRITICAL finding
```

Local containerized CI uses [Dagger](https://dagger.io/) (`dagger.json` + `.dagger/src/index.ts`, requires Docker and `dagger` CLI — e.g. `winget install --id Dagger.Cli --version 0.21.11`). When a workspace sets `verifyCommand` to `dagger --progress=plain call ci` and enables **Publish local CI status** (`publishVerificationStatus`, migration #42), `task_git verify` proves the exact committed tree cleanly from an isolated snapshot and `watcher` publishes `agentfactory/local-ci = success` before opening the PR (needs GitHub `Commit statuses: Read and write` or Azure DevOps `Code (Status)`). `.github/workflows/ci.yml` then takes a ~5–10s verified-commit fast path on same-repo PRs (unless `.dagger/`, `dagger.json`, `dagger.toml`, or `.github/workflows/` changed) while always running full Dagger CI on unverified/fork PRs and every push to `main`.

`dagger call security` runs the pinned `github.com/context-and-oss/cicd/src/security` module (Opengrep SAST, zizmor for the workflows, Gitleaks, Trivy) over the same filtered source and returns a JSON evidence file. The verdict is that file's `passed` field: exporting it exits 0 whatever the scan found, so a caller must check `passed == true`. `check-security` (also a `dagger check`) does that and throws otherwise; the `security` job in `.github/workflows/ci.yml` exports the evidence, uploads it as an artifact and fails on `passed != true`. That job runs on every PR and push to `main` — the verified-commit fast path covers build + test only. `.gitleaks.toml` keeps Gitleaks' default rules and allowlists only the two synthetic credentials the redaction tests use (one rule, one file and the exact value each). Workflow actions are pinned to commit SHAs and checkouts set `persist-credentials: false`; keep both when adding a step.

In a task worktree, first run `npm ci --cache .npm-cache` from that worktree's root, then `npm run build` before tests. Each worktree needs its own installed workspace links: falling back to the parent checkout's `node_modules/@agentfactory/*` mixes source and compiled exports from different branches. The local ignored npm cache avoids sandbox writes to the user's global npm cache. Use npm to create workspace links; do not construct manual junctions or share the canonical checkout's `node_modules`.

Run a single package's tests / a single file / by name:

```bash
npx vitest run packages/core/test/transitions.test.ts
npx vitest run -t "releases a stranded claim"
```

Unified CLI (cross-platform setup, diagnostics, and foreground/background service management; loads `.env` and `agentfactory.json`, auto-builds missing `dist/`):

```bash
npm run init                         # guided setup (or --yes for defaults)
npm run doctor                       # preflight checks (Node, git, agent CLIs, build, DB, port, configs)
npm start                            # foreground runner (`af up`) — web + enabled supervisors in 1 terminal
npm run af -- start                  # detached background runner (state & logs under .agentfactory/)
npm run status                       # live process status, /health, and supervisor heartbeats
npm run logs -- -f                   # tail/follow per-service logs (pass a service name to filter)
npm run af -- restart --build        # rebuild dist/ and restart running services
npm run stop                         # stop background services
```

Running individual services manually (each is its own process; point them all at the same DB):

```bash
npm run web:dev:server   # Hono API + SSE on :8787 (tsx, no build)
npm run web:dev          # Vite client on :5173, proxies /api + /events to :8787
npm run mcp:dev          # stdio MCP server (tsx)
npm run dispatcher -- dispatcher.config.json   # headless worker supervisor (build first)
npm run reviewer   -- reviewer.config.json     # headless AI-review supervisor (build first)
npm run watcher    -- watcher.config.json      # PR/pipeline delivery watcher (build first; needs GITHUB_TOKEN / AZDO_PAT)
npm run intake     -- intake.config.json       # Task Intelligence intake supervisor (build first)
npm run supervisors      # dispatcher + reviewer + watcher + intake together (concurrently; build first)
npm run supervisors:dev  # all four supervisors via tsx (no build)
```

The combined `supervisors`/`supervisors:dev` scripts spawn all four supervisors as separate child processes (colour-tagged output, one Ctrl-C stops all four; a crash in one leaves the others running). The watcher still needs `GITHUB_TOKEN` / `AZDO_PAT` set in the shell that launches them, and `intake` needs its provider API key env var when configured with `jev`. The web server (:8787) is deliberately not part of the group — it has its own lifecycle.

`*:dev` scripts run TypeScript directly via `tsx` (no build step). The non-dev scripts (`web`, `mcp`, `dispatcher`, `reviewer`, `watcher`, `intake`, `supervisors`) run `dist/` and need `npm run build` first. **Long-lived processes (MCP sessions, the :8787 server) cache the build they started with** — rebuild `dist` *and* restart them after merging core/protocol changes, or new fields/tools go silently missing.

## Architecture

Eight packages (`packages/*`), npm workspaces, TypeScript project references (`tsc -b`). Strict TS with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.

C4 diagrams of this architecture live in `docs/architecture.md` (Mermaid). A change that adds, removes or renames a container, supervisor or external integration updates that file in the same PR.

- **`core`** — the only package that touches the DB. `node:sqlite` (WAL) + all lifecycle rules (including task archiving via `archiveTask`/`unarchiveTask`/`archiveDoneTasks`) + shared supervisor runtime helpers (`killProcessTree`, `installCrashGuard`). Everything else is an adapter over `createCore(db)` / `openCore(path)` (`src/index.ts`), which binds each op to a single DB handle. Business logic lives in `src/ops/*` (one file per operation), raw SQL in `src/repo/*`.
- **`mcp`** — stdio MCP server exposing board ops to agent loops (`src/tools/*`: `get_next_task`, `submit_result`, `report_progress`, etc.). Wraps core ops in the MCP protocol shape (`src/protocol.ts`).
- **`web`** — `server/` is a Hono API + SSE (`buildApp` in `server/app.ts`, routes in `server/routes/*`); `client/` is React/Vite. The client polls a cheap version string and refetches on change.
- **`dispatcher`** — polls the DB for `queued` tasks, spawns **one fresh `claude -p`/`codex`/`agy` session per task** (engine per stage: the board's agent model settings, else `stageEngines`, else Claude), releases crashed/timed-out claims back to the queue. Config: `dispatcher.config.json`.
- **`reviewer`** — polls `in_review` tasks, spawns **one fresh codex/claude/agy session per task** (`engine`, default codex) to post an advisory `ai-review/v1` verdict. Before reviewing an implementation task it also auto-generates the task's HTML change-visualization (one extra one-shot session; attached via the #16 storage, linked from the verdict; `visualization.enabled: false` opts out). Config: `reviewer.config.json`.
- **`watcher`** — polls current deliveries, including repair states, and verifies delivery on the git host (GitHub/Azure DevOps REST — no LLM, no spawn): it **opens the PR** when an approved (`delivering`) branch has none (`createPullRequests`, default on — the worker never opens one; a workspace's own `createPullRequests` (migration #34, Workspaces editor), when set, overrides it) and, on GitHub, **merges it** once its checks pass on exactly the approved head (`mergePullRequests`, default on, `mergeMethod`; the merge names that SHA so a moved branch is refused; an unknown approved head or a host refusal such as branch protection leaves it for a human); current approved PR merged ⇒ `done`; open PR CI failed / PR closed unmerged ⇒ back to `queued` with a `failure/v1` comment, spending one of 2 delivery repairs; with none left the task stays `delivering` with one `repair_exhausted` note per delivery budget generation (`delivery.repairExhausted`, derived — a newer supervisor note cannot re-open it) until the task is restarted (a human's Restart task, or an agent's one `restart_task`). Failing post-merge checks (`postMergeChecks` — only merge-commit evidence, `checksTarget: 'merge_commit'`, counts: GitHub merge-commit check runs/statuses, Azure DevOps merge-commit statuses + builds of that commit; PR-head checks and PR statuses never do; still watched on the `done` task while pending, or for `POST_MERGE_CHECK_PUBLICATION_MS` while none/unknown/passing, since another check may still publish) create one backlog follow-up task per PR (depends on the original, references the PR as a `url` link so its own approval opens a fresh PR). It also runs each Azure DevOps workspace's **work-item import** (the ado-bridge backlog loop, moved in; `workspace.adoSync` settings edited on the board, migration #27): claim matching items via WIQL (`core/src/adoSync.ts` `buildInboundWiql`), import them as `AB#<id>:` tasks through the supervisor-only `importTask` op (idempotent on the title prefix, queued as the human-configured import), and write in-review/done back to the item (`watcher/src/adoSync.ts`; `syncWorkItems` turns it off; with a workspace's `acceptanceTest` setting nothing is written at review, a done task sets `reviewState` once a pipeline has started on the merge commit — known only with `postMergeChecks` — and the item is never closed). Config: `watcher.config.json` (auth via `GITHUB_TOKEN` / `AZDO_PAT` env or the workspace PAT, or on GitHub a per-workspace `github.tokenCommands` argv that prints a short-lived token such as a GitHub App installation token — run without a shell, cached `tokenCommandTtlSeconds` (default 3000), after a board PAT and before the env vars — write scope needed to open PRs: GitHub *Pull requests: Read and write* (plus *Contents: Read and write* to merge, and *Commit statuses: Read and write* when `publishVerificationStatus` is enabled for the verified-commit CI fast path), Azure DevOps *Code (Read & write)*, plus *Work Items (Read & write)* for the work-item import).
- **`intake`** — Task Intelligence supervisor: polls active non-archived code tasks (`queued`, `backlog`, `in_progress`) in opted-in workspaces, scores readiness/complexity/risk via the configured provider (`jev` or `fixture`), and records `intake/v1` assessments (driving queue gating, skip-spec, and auto-approve eligibility). Reads live settings from the board (`intakeRuntimeSettings`), honoring local `maxPerTick` (cap), optional `settleSeconds` (floor), and `provider.sendWorkspacePolicy` (local policy-sharing gate). Config: `intake.config.json`.
- **`cli`** — unified cross-platform CLI (`af` / `agentfactory`): guided `init`, `doctor` preflight diagnostics, foreground (`up`) and detached background (`start`/`stop`/`restart`/`status`/`logs`) orchestration for the web board + supervisors, `.env` loading, and auto-build/staleness detection. Runtime state and logs live under `.agentfactory/` (gitignored). The four supervisor configs (`dispatcher.config.json`, `reviewer.config.json`, `watcher.config.json`, `intake.config.json`) and `agentfactory.json` are a machine's own files: git ignores them, `af init` writes them, and each supervisor has an example in `packages/<name>/<name>.config.example.json`. `af init` enables the watcher on a first setup and wherever `agentfactory.json` does not name it; on a stack that is set up it otherwise keeps what `agentfactory.json` says (which supervisors run, whether the board runs, each config path), and only a first setup turns the dispatcher and reviewer on because an agent CLI is found. An enabled supervisor whose config file is missing stops `up`/`start` before anything is started, and `restart` before anything is stopped when it is one of the services to restart (`restart` looks only at what runs, or at the whole stack when nothing does). A supervisor that `agentfactory.json` does not name (`LoadedManifest.discovered`; all four without the file) runs when its config file is found, and without it is left out and named by `up`/`start`/`restart` (`unconfiguredSupervisors`), on the error stream when the command starts nothing, and by `doctor` as the `left-out` warning; one that is turned off is not named. The note says what setup does with them (`LEFT_OUT_SETUP`): on a stack that is set up `af init` turns none of them on by itself except the watcher, it names them as off. The watcher itself exits with a message (`MissingConfigError`) instead of falling back to defaults. Where the watcher's file is the missing one and the watcher is on, not named or selected (`watcherConfigLost`, which ignores `--only`/`--skip` because `af init` goes by the stack), every message (`WATCHER_CONFIG_WAY_BACK`: the start, the restart, the doctor) names the way back in `docs/versioning.md` before its first word of `npm run init`, whose starter config serves every workspace; a new message that names setup goes through `setupLines` (lifecycle) or `setupHint` (doctor). `af init` reads no `.env`, while a start reads it before `agentfactory.json`; where that makes a start open another database than the one `af init` wrote into a starter config or minted a login token in, and the board runs on this machine, `af init` says so at its end (advice only: it never fails setup). `af init` writes the default file names in the checkout root and no other file: a config that `agentfactory.json` keeps at another path, and a file that two enabled supervisors both name, is listed as left alone and never written or overwritten, with `--force` or without, so no starter can land on the database, on another supervisor's file or outside the checkout. It says that a watcher starter serves every workspace as soon as the file is written, because a later step may fail. Keep the watcher example unlike the config that was once tracked at the root (it spells out every default): git must not pair the two as a rename while checkouts from before still pull past the removal (`docs/versioning.md`, Local config files).

### Agent model settings (board → supervisors)

Per-role engine/model/effort lives in one `app_kv` document, `agent_models` (`core/src/agentModels.ts`;
no migration, outside `getVersion()`). It has a global layer plus per-workspace overrides, and is edited
on the board (Agents › Models, Workspaces › Edit). `PUT /api/agent-models` is human-only. The dispatcher
and reviewer read it every tick (`GET /api/agent/agent-models` in board mode), with precedence workspace
override → board global → config file → CLI default. A board-set stage drops that stage's file
`stageArgs`. Profiles are typed fields turned into flags (`modelProfileArgs`); model ids are
charset-restricted because argv can pass through cmd.exe. Supervisors report their file defaults to
`agent_model_defaults` so the UI can show them.

Model prices (`model_prices`, `core/src/modelPrices.ts`, Agents › Prices, human-only `PUT /api/model-prices`)
are USD per 1M input/cached/output tokens. The OTLP receiver (`web/server/routes/otel.ts`) prices an event
that arrives without a cost (Codex) on ingest, for the live feed and `task_metric`; Claude's own `cost_usd`
always wins, and nothing is re-priced retroactively. Nothing stored reads as the built-in defaults.

### Antigravity engine (`agy`)

The third engine, `antigravity`, is Google Antigravity's CLI (Gemini 4 Neon/Carbon/Hydrogen). It is
**off until enabled** in Agents › Engines: a missing `engine_settings` key reads as disabled, and a
missing key from an older board reads as off in supervisors too. `agy -p` cannot take a per-session
MCP server, so supervisors drive it over the Agent Client Protocol through a runner that core ships
(`core/src/antigravityRunner.ts`, process entry `@agentfactory/core/antigravity-runner`). They spawn it
like any CLI, with a JSON config file (`<key>-attempt-N.agy.json` / `<key>-review-N.agy.json` next to
the logs) and the prompt on stdin.

- **MCP env:** the board MCP env reaches the runner by key name only; the values come from the spawn
  environment.
- **Permissions:** board tools (`mcp_agentfactory_*`) are allowed and every other prompt is denied.
  Reviews deny everything (`readOnly`).
- **Denied calls:** agy ends a turn on a denied call without answering, so the runner nudges it to
  continue, at most twice.
- **Output:** the runner prints NDJSON (`init` / `update` / `permission` / `continue` / `result` /
  `error`). That stream is the transcript (`parseTranscript(raw, 'antigravity')`), and the reviewer's
  verdict comes from the runner's `outputFile`.
- **Usage:** agy exports no OTel. Supervisors record usage from the `result` event as
  `reportedBy: antigravity:<label>` with `tokensCached`, even when OTel is configured. `addTaskMetrics`
  prices it from `model_prices` (enter Gemini rates under Agents › Prices).
- **Finding agy:** `AGENTFACTORY_AGY_BIN` → `agy` on PATH → `%LOCALAPPDATA%\agy\bin\agy.exe`. The
  installer does not add it to PATH.
- **Workers:** `antigravityPermissionMode` defaults to `permissionMode`. `auto` lets agy run and retry
  git commit/push itself. `antigravityArgs` takes `--model`/`--effort`. A model is an ACP option value
  (`gemini-4-neon`) or a full `agy models` id (`gemini-4-neon-high`). An effort agy lacks falls back to
  the nearest lower thought level.

### Lifecycle is the core invariant

**Default flow:** intent → **spec** (the `description` stage writes spec + acceptance criteria; an AI review with no `error` finding auto-advances it; warnings and notes do not stop it) → **implementation** (worker pushes before review) → human approves the implementation review → **watcher opens the PR** → PR merged ⇒ `done`. REST/MCP `create_task` default code tasks to the spec stage (pr-review tasks stay implementation-only; core's own `createTask` default is still implementation). `plan` is a **legacy** stage: it still runs and advances to implementation via `NEXT_STAGE` (`src/types.ts`), but nothing routes new tasks there. With Task Intelligence's opt-in **skip spec** setting, a queued spec-stage task is held for its intake assessment and, if rated simple, moved straight to implementation inside `recordIntakeAssessment` (`core/src/ops/intake.ts`); the worker then writes the acceptance criteria and submits them with its result (protocol v9, allowed only over the `PLACEHOLDER_ACCEPTANCE_CRITERIA`). Task Intelligence also **gates queueing**: `intakeQueueGate` (`core/src/intake.ts`) is applied in `queueWithIntakeAcknowledgment`, which handles backlog → queued and cancelled → queued for the REST route and `importTask`. With the `queueGate` setting at `block` (the default) a flagged task is refused with a 409 until its edited spec re-assesses clean; `acknowledge` keeps the old one-click override; `off` never gates. With `queueRequiresAssessment` on, an unassessed task is refused too. Backlog/cancelled rows carry the derived `queueGate`. An **agent** may queue a backlog task too (`backlog → queued` by `agent`, through MCP `update_status`; `assertAgentQueueable` in `core/src/ops/updateStatus.ts`): it owns no execution for that task, so no fence applies; it must give a reason (`note`), and it is refused unless the gate allows the task outright — an agent cannot give the `acknowledge` override. Reopening a cancelled task stays human-only. Nothing enforces which agent queues: the tool descriptions tell workers to queue only what a human asked them to start.

The task state machine is `packages/core/src/transitions.ts` — a small `TRANSITIONS` table keyed by `(from, to, by: 'human' | 'agent')`. Statuses: `backlog → queued → in_progress → in_review → delivering → done`, plus `blocked` and human-only edges (release a stranded claim, reopen a done task, force-complete/pull-back a delivering task). **Any new state edge goes here first**; ops call `assertTransition`. Agents can never delete or approve — those are human-only, with one audited exception: Task Intelligence's opt-in **auto-approve** (`autoApproveWorkspaces`, `autoApproveMaxRisk`/`autoApproveMaxComplexity`, both capped at medium; `core/src/autoApprove.ts`). When a clean AI review is published on an implementation in one of those workspaces, `addComment` approves it to `delivering` as `agent` if the review is current and bound to a submission with a pushed head, no issue or open call remains, every criterion is clear, the current implementation-stage assessment is within both ceilings and not flagged, and the origin is a git host (so a PR and CI always follow; the watcher then auto-merges as for any approval). The agent `in_review → delivering` edge is policy-only: `updateStatus` refuses it as a raw move. Approving an implementation review routes to `delivering` when the workspace origin is a recognizable git host (`src/remote.ts`); the watcher owns `delivering → done/queued` (merged-delivery reconciliation also recovers queued/in-progress/blocked/review tasks; raw agent completion is forbidden, and the MCP `update_status` tool refuses to touch delivering tasks — only the watcher's direct core access uses those edges). **`cancelled`** (migration #29) is a terminal status a human can reach from every status; an agent can reach it only through the MCP `cancel_task` tool, for work that has not begun (backlog, or queued with no claim ever recorded and no live reservation), and must give a reason. Cancelling it settles the live execution and attempt as `cancelled` (fencing the agent's late writes), the dispatcher/reviewer kill the session on their next tick without a failure note, the dispatcher then removes the task's worktree from its own clone on ticks 1, 21, 41, … (`cleanupCancelledWorktrees` → core's `removeCancelledWorktree`: aborts a merge in progress, then a plain `git worktree remove` only when the worktree is clean and its head is published on origin, else it is left and logged once per run; the branch is kept; `cleanupCancelled: false` opts out; nothing is fetched or pushed), the watcher stops tracking it (the PR is left open), and a human reopens it to `queued` (pr-review: `in_review`) or archives it — the next claim reuses the kept branch. There is no board column for it.

**Restart** (`core/src/ops/restartTask.ts`) gives a skip-listed task a fresh attempt budget without changing its status, by posting a `restart/v1` marker that supersedes the failure note. A human restarts from the board (`POST /api/tasks/:key/restart`, human-only). An agent restarts through the MCP `restart_task` tool (`POST /api/agent/tasks/:key/restart`, any service token), must give a reason, and gets **one restart per task**: when the task's latest restart marker is an agent's, the next restart has to be a human's, which re-arms the agent's one. The rule is derived from the marker's actor (no migration), and `addComment` refuses a `restart/v1` body so the marker comes only from the restart op.

**Revisions (migration #30, `src/repo/submissions.ts`):** every accepted `submit_result` records a `task_submission` row — the pushed head/base SHA the MCP submit guard resolved (`source` origin/local, `unknown` from older workers) or a doc stage's content hash. Reviews carry a `review-revision/v1 submission=#N head=…` line (the reviewer appends it; `formatReviewRevision`; it diffs the submitted `base..head`, not the branch tip, whenever both were recorded) and read `stale` (verdict `pending`, no doc-stage auto-approve) once the submission is superseded (`superseded` — also a review naming an earlier stage's submission, which core refuses to publish), the head they diffed is not the submitted one, or a later head was observed (a later *failed* observation keeps the known head, so an outage never clears a mismatch); a review of an implementation submission that recorded no head reads `unverified` (verdict `pending`; nothing can prove it, so the reviewer and `/review-task` skip it and the human approves at an unknown revision); unbound reviews read `legacy` (they render; a clean one reads verdict `pending` while its stage has a tracked submission and the task is not done, so the reviewer replaces it with a bound review and it never auto-approves or stays green across a push — unbound findings keep gating approval). Approve — and a `/status` close, which the board's drag fills from the card's `submission` (list rows carry `{ id, headSha }` for in-review tasks) — takes an expected `{ submissionId, headSha }` (a replaced submission or another head is refused; both must name it whenever a submission is tracked, and only historical tasks may omit it — tests use `expectedRevisionOf(task)`); the web routes that close a review — `/approve` and a `/status` move from `in_review` to `done`/`delivering` — refresh the branch head via `git ls-remote` first (`refreshRevision`; 15s timeout, no credential prompts; every reader takes a board-issued read ticket first — see below), core refuses a stale implementation for every caller — including a raw human `in_review → done/delivering` status move — and either close while the observation failed is audited as `unknown revision freshness`. Revision observations are ordered by **read tickets** alone: every reader of a submission's branch head — the board's git refresh in-process, the watcher through the supervisor-gated `POST /api/agent/tasks/:key/revision/read-ticket` (`issueRevisionReadTicket`) before each provider request — takes the next `task_submission.read_ticket_seq` before it reads, and an answer (success or failure) is recorded only when its ticket is above `last_recorded_ticket` (and was issued), so the reader that started last wins whatever any clock says; a late provider answer keeps its PR/checks state but not its head, and an unticketed observation (an older caller) takes the next ticket as it records. `readStartedAt` is only the observation's displayed as-of time (never later than the board's). The watcher persists the PR head (`task_delivery.head_sha` next to `approved_head_sha`; a raw drag to delivering binds the row to the current submission too, re-seeding a surviving row with an advanced fence so an in-flight poll from the previous approval is rejected) and records a failed provider poll as an observation error (`recordDeliveryCheckFailure` → unknown freshness, cleared by the next successful check; fenced like a check to the polled episode + `submissionId`, so a late failure can't hit a newer approval). `/review-task` diffs `?at=submission` (checking its identity) and appends the same revision line; a fallback live diff binds the head that diff returned. `GET /diff?at=submission` reproduces the submitted snapshot. A visualization is stamped with the submission and the head its diff depicted (the reviewer sends them as `x-agentfactory-submission-id`/`x-agentfactory-head-sha` upload headers; a replaced submission is refused; an upload without them is stamped with the current submission's head). Migration #30 also replays #29's cancelled widening for databases migrated by pre-merge AF-148 builds, which shipped the revision schema as #29.

### Needs you + agent decisions (protocol v11)

The board's **Needs you** view (`web/client/src/views/NeedsYouView.tsx`, nav badge) lists every task waiting on the human, derived client-side from task state by `needsYou()` (`client/src/needsYou.ts`) — never from `attention_occurrence` (that is notification delivery state): blocked tasks, reviews whose AI review has spoken (or never came), skip-listed/setup failures, stuck deliveries, and backlog tasks the queue gate refuses. A card leaves when its task moves on. An agent that needs a human choice blocks with `update_status { status: 'blocked', note, decision: { question, options, recommended } }`; the decision rides in the block's status_change body as a final `decision/v1 {json}` line (`core/src/decision.ts`, no migration) and surfaces as the derived `Task.block`. `POST /api/tasks/:key/answer` (`answerBlock`) records the answer as a binding `feedback` activity and re-queues (blocked → queued) in one transaction. The inline Approve on a review card appears only for a clean, current, fully met implementation review and still names the submission + head.

### DB migrations

`packages/core/src/schema.ts` holds `SCHEMA_SQL` + numbered `MIGRATION_N_SQL` constants; `src/migrate.ts` applies them in order, gated on `PRAGMA user_version`. To change the schema: **append** a new `MIGRATION_N_SQL` and a new entry in the `MIGRATIONS` array — never edit an existing migration. Seed inserts (workspace #1, system user #1) use a fixed `1970` epoch `created_at` so they stay out of `getVersion()`'s change signal.

### The version / change-signal mechanism

`getVersion()` (`src/version.ts`) returns `"<max timestamp>#<task count>"` derived from max `updated_at`/`created_at` across task/activity/workspace/task_metric. The web client and MCP `getVersion` use it for cheap change detection. If you add a mutable table whose changes should trigger UI refresh, fold it into this query. It says when the data changed; it is not the version of the software.

### Build version

The version of the software lives only in a release tag, `vX.Y.Z` (`docs/versioning.md`; the `package.json` files hold the placeholder `0.0.0`). `npm run build` removes the last stamp, compiles, and then stamps the build with what `git describe` says about the checkout, before it builds the client (`core/scripts/clearBuildStamp.mjs`, `core/src/bin/stampBuildVersion.ts` → `packages/core/dist/build-version.json`; `AGENTFACTORY_BUILD_VERSION` wins; no tag or no git ⇒ `0.0.0`, shown as "unversioned build"; never fails a build). Versions are compared as text, so the string is kept exact: the commit after a tag is always twelve digits (`0.2.0-3-g1a2b3c4d5e6f`), `-dirty` marks uncommitted changes to tracked files (a machine's own config files are ignored by git, so setting one up never counts), only a tag of the exact form `vX.Y.Z` counts, and git must find the repository at the checkout's own root. Only `npm run build` stamps: a compiled file of any package that is newer than the stamp (`tsc -b` alone) makes the build read as unversioned. Core reads the stamp once at load (`buildVersion()` in `core/src/buildVersion.ts`), so a process reports the build it started from until it is restarted. Everything that names a version uses it: the board's page foot (`GET /api/build`), `/health` as `buildVersion` (its `version` stays the change signal), the supervisor `whoami` answer, each supervisor's heartbeat (`supervisor_heartbeat.version`; the Live view marks a supervisor on another build than the board, and a running one that reports none), the MCP server's `serverInfo` and `af --version`. It only informs: compatibility stays with `AGENT_CAPABILITIES` and the worker `PROTOCOL_VERSION`, and a version difference is logged and shown, never refused. Tests inject a version (`buildApp(core, { buildVersion })`, supervisor `deps.version`, MCP `opts.version`) and never assert on the ambient one.

### Attribution & derived data

Most analytics/metrics/AI-review state is **derived from the activity log** (`src/repo/activity.ts`, `src/metrics.ts`, `src/ops/analyticsRows.ts`), not stored as denormalized columns — so it works retroactively. AI-review verdicts ride in comments parsed via the `ai-review/v1` marker convention (`src/aiReview.ts`); MCP payloads strip ai-review comments so uncurated findings never reach the implementing agent.

### Workspaces & worktrees

Tasks belong to a **workspace** (a named git repo path). A fresh DB has a single `default` workspace (`repoPath: "."`). Agents create a per-task worktree at `<repoPath>/.worktrees/<key>`. The convention for a task's branch is `feature/<key>-<kebab-title>` (`src/branch.ts`); the finish protocol pushes that branch to `origin` **before** `submit_result`, and the diff view computes against the merge-base with the default branch (`src/git.ts: branchDiff`/`resolveBaseRef`).

**Credential health:** the web server's credential monitor (`web/server/credentialMonitor.ts`, every `AF_CREDENTIAL_CHECK_MIN` minutes, default 15, `0` = off) probes each workspace's managed git credential (`resolveGitAuth`) with `git ls-remote` and no credential helper (`core/src/probeCredential.ts`; a GitHub PAT that works also yields its expiry date). Results live in the `app_kv` document `credential_health` (`core/src/credentialHealth.ts`; no migration, outside `getVersion()`). A `failing` credential raises the board banner and holds queued **implementation** claims in that workspace (`credentialHeldTaskIds` in `claimNextTask`; list rows carry `credentialHold`) until a check passes. An `unreachable` check (network, timeout) never holds work and never clears a failure. Saving or clearing a workspace PAT drops its record. `POST /api/workspaces/:name/credential-check` (human-only) probes on demand.

### Board mode: supervisors over HTTP (#46)

Each supervisor config takes **exactly one of** `db` (local SQLite, the historical mode) or `board` (the #45 agent-ops surface over authenticated HTTP) — the XOR lives in `packages/core/src/boardConfig.ts`, consumed by each package's `config.ts`. Board mode lets a supervisor run on any machine pointed at the board's URL, and ends N-writers-on-one-SQLite-file when used against localhost.

```jsonc
// dispatcher.config.json (board mode)
{
  "board": {
    "url": "http://boardhost:8787",
    "tokenEnv": "AF_DISPATCHER_TOKEN",   // or "token": "..." inline; default env: AGENTFACTORY_TOKEN
    "workerTokenEnv": "AF_WORKER_TOKEN"  // PLAIN service token injected into workers' MCP env
  },
  "repoPathOverrides": { "myworkspace": "C:\\clones\\myworkspace" }
}
```

- **Tokens** (`packages/web/server/mintToken.ts`): dispatcher + watcher need `npm run token -- --supervisor` (releaseClaim / delivery ops / PAT read are supervisor-gated); reviewer and the dispatcher's `workerToken` take a plain service token. Every supervisor `whoami`s at startup and fails fast on a wrong-capability token.
- **`repoPathOverrides`** maps a workspace to THIS machine's clone (absolute paths; asserted at startup). The dispatcher spawns workers there and forwards it to worker MCP servers as `AGENTFACTORY_REPO_PATH` (applies to the pinned workspace only); the reviewer diffs and the watcher resolves origins against it. Remote clones must use the **same HTTPS origin URL** as the board's clone — `resolveGitAuth`'s extraheader is computed board-side from the board's origin, and a mismatched origin silently falls back to ambient git credentials.
- **Worker MCP env**: the dispatcher writes all backend keys deterministically (`AGENTFACTORY_BOARD_URL`/`AGENTFACTORY_TOKEN` in board mode, `AGENTFACTORY_DB` in db mode, the unused ones as `''` — the MCP entry treats blank as unset, so inherited shell exports can't flip a worker's backend).
- **OTel**: point `otel.endpoint` at the board's `/v1/logs` so remote workers' token usage lands on the board.
- The reviewer's diff/fetch and the worker's push use the machine's **ambient git credentials** when no workspace PAT resolves — a remote machine needs its own credential for private origins.
- Board mode never runs migrations (`openCore` does; `createHttpCore` can't) — the board machine owns schema. No config is committed at the repo root; the example configs and the starter configs `af init` writes are db-mode.
- **Worker host (migration #43):** a task's `targetHost`, else its workspace's `targetHost` (Workspaces › Agents › Default worker host; the task form's Worker host), names the one machine whose dispatcher may run the task's workers — derived as `Task.workerHost`. It is strict and workers only: `claimNextTask` skips such a task for any other host (`hostHeldTaskIds`, like the credential hold), and `reserveExecution` refuses a `dispatcher:*`/`worker:*` reserve whose `host` doesn't match, spending no attempt; a supervisor that reports no host never matches. Reviews run anywhere. Hosts are the names supervisors already report (`resolveHost()`), compared case-insensitively. A queued bound task carries `hostHold: { host, ready }` — `ready` when a healthy dispatcher heartbeat on that host serves the workspace — and Needs you lists it (`host`) while not ready. The dispatcher config still wins: a host target never overrides `workspaces`/`excludeWorkspaces`, so to stop two machines racing for a workspace, let both serve it and set its default worker host. Agents cannot set a worker host (the agent create route drops it).

## Testing notes

Vitest 2.x with a **workspace file** (`vitest.workspace.ts`) — each package has its own `vitest.config.ts` so the `node:sqlite` shim (core/mcp/web) and the jsdom env (web client) apply per project. Core/mcp/web configs resolve `node:sqlite` to a virtual module re-exporting the native builtin via CJS `require` (Vite misclassifies the prefixed builtin) — production code imports `node:sqlite` directly. Tests open in-memory/temp DBs via `test/helpers.ts`.

## Conventions

- Errors: core throws typed errors (`NotFoundError`, `InvalidTransitionError`, `ValidationError`, `GitError`); the web layer maps them to HTTP via `server/errors.ts`. Map new error types there rather than throwing HTTP from ops.
- Git: untrusted refs (agent-submitted link labels) are validated against `SAFE_REF` before reaching `git` — keep that guard on any new ref-handling path.
- Follow Conventional Commits and the PR-based flow.
