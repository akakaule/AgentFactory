# AgentFactory

AgentFactory: a single-user local task board that is the persistent state store + UI for an external agent loop.

## Stack

TypeScript monorepo (npm workspaces) with eight packages:

- **`core`** — `node:sqlite` + lifecycle rules (shared business logic, archiving, supervisor runtime helpers, and DB layer)
- **`mcp`** — stdio MCP server (exposes task board operations to agent loops)
- **`web`** — Hono API + SSE + React/Vite UI (browser-based task board interface)
- **`dispatcher`** — headless worker supervisor (spawns one fresh `claude -p`/`codex`/`agy` session per queued task)
- **`reviewer`** — headless review supervisor (spawns a codex/claude/agy session per `in_review` task to post an `ai-review/v1` verdict)
- **`watcher`** — headless delivery & Azure DevOps sync supervisor (opens/merges PRs, tracks CI and post-merge checks, and imports ADO work items over REST)
- **`intake`** — headless Task Intelligence supervisor (scores task readiness, complexity, and risk before workers claim them)
- **`cli`** — cross-platform unified CLI (`af` / `npm run af`) for guided setup (`init`), preflight checks (`doctor`), and starting/stopping/monitoring the board and supervisors together

C4 architecture diagrams (system context, containers, `core` components, and one task end to end) are in [`docs/architecture.md`](docs/architecture.md).

**Requires Node >= 26.**

## Getting Started

### Install dependencies

```bash
npm install
```

### Quick start (unified CLI — Linux, macOS, and Windows)

The built-in CLI (`npm run af -- <command>`, or shortcuts like `npm run init`, `npm start`, `npm run status`) handles first-time setup, `.env` loading, building a checkout with nothing compiled in it, waiting for `/health`, and managing the board + enabled supervisors together:

```bash
# 1. Guided setup: creates agentfactory.json, starter supervisor configs, .env, and optional login token
npm run init

# 2. Verify prerequisites (Node >= 26, git, agent CLIs, build output, DB, port, configs, credentials)
npm run doctor

# 3. Run in the foreground (one terminal, colour-tagged output, Ctrl+C stops everything cleanly)
npm start

# — OR run detached in the background ("set it and forget it") —
npm run af -- start            # starts web + enabled supervisors in background
npm run status                 # shows PID, uptime, /health, and supervisor heartbeats
npm run logs -- -f             # follow combined logs (or pass a service name: npm run logs -- web -f)
npm run af -- restart --build  # rebuild dist/ after code changes and restart running services
npm run stop                   # stop all background services
```

Useful flags: `--dev` (run the services via `tsx` + Vite dev server), `--only web,dispatcher`, `--skip watcher`, `--port 8788`, `--db ./my.db`, `--auth token`. The CLI itself runs from `dist/`: run `npm run build` after a pull. See `packages/cli/README.md` for full reference.

`npm start` and `npm run af -- start` need a checkout in which nothing that `af` started still runs: otherwise they start nothing, name what runs and exit with 1. `npm run af -- restart <part>` replaces that part, or starts it when it does not run.

### Run web UI manually (dev mode)

Dev mode needs two processes: the API server and the Vite client (which proxies `/api` and `/events` to it).

```bash
# terminal 1 — Hono API + SSE on port 8787
npm run web:dev:server

# terminal 2 — Vite client on port 5173
npm run web:dev
```

The server stores its data in `agentfactory.db` (override with the `AGENTFACTORY_DB` env var — the path is resolved relative to the working directory, so point both the web server and the MCP server at the same absolute path).

### Start the board with token authentication (Windows)

```powershell
.\start-board.ps1
```

Starts the board at http://localhost:8787 with `AUTH_MODE=token`, even in an older terminal. Sign in with your existing human board token; supervisors use their own service tokens. Keep the terminal open and press Ctrl+C to stop.

The launcher builds missing output automatically. Use `.\start-board.ps1 -Build` to rebuild after code changes. It defaults to the repository's `agentfactory.db`, ignoring inherited `AGENTFACTORY_DB` values; use `-Database C:\data\agentfactory.db` for a different database. It respects `PORT`, or you can pass `-Port 8788`. If the port is occupied, it reports the owning process instead of starting another board.

### Start at logon (Windows)

```powershell
npm run build
npm run af -- install     # register HKCU\...\Run value "AgentFactory" for this checkout
npm run af -- uninstall   # remove the Run value (leaves running services alone)
```

Registers a per-user `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` entry (`AgentFactory`) that runs `af start --no-build --logon` in your interactive session at Windows logon, writing one timestamped outcome line per logon to `.agentfactory/logs/logon.log`. `af install` requires a compiled `dist/`, refuses entries that belong to another checkout or another program, updates the Node path when repeated after Node moves, and notes when `authMode` is not `token`. `npm run doctor` reports the logon entry state and any failed last logon.

### Run MCP server (dev mode)

```bash
npm run mcp:dev
```

### Run the dispatcher (unattended workers)

For a standing worker with no human in the loop, the dispatcher polls the DB for queued tasks and spawns **one fresh headless agent session per task** — the session claims via `get_next_task`, works to `submit_result`, and exits, so every attempt starts with the current MCP build and protocol. Crashed or timed-out sessions are released back to the queue with the log tail attached; token/cost metrics are parsed from the CLI's own JSON result.

Three engines can do the work: **Claude** (`claude -p`, the default for every stage), **Codex** (`codex exec`) and **Antigravity** (`agy`, off until you enable it on the board under **Agents › Engines**). Choose the engine per stage with `stageEngines` in the config, or on the board under **Agents › Models**, which wins over the config. A stage whose engine is disabled on the board falls back to another enabled engine.

```bash
npm run dispatcher -- path/to/dispatcher.config.json
```

See `packages/dispatcher/README.md` for the config reference (workspaces, concurrency, permission mode, attempt limits).

### Run the reviewer (unattended AI review)

Beside the dispatcher, the **reviewer** turns the `in_review` column into automated first-pass review with no human in the loop. It polls for tasks that still need a review and spawns **one fresh headless engine session per task** — **codex** by default (an independent second opinion on the dispatcher's Claude work), **claude**, or **antigravity** (`agy`, once enabled on the board) — feeding the diff (implementation) or deliverable (the spec, or a legacy plan) on STDIN and posting an `ai-review/v1` verdict back. The reviewer only posts the verdict; the board decides what follows, and only a verdict from the reviewer's own run can approve anything automatically. A doc-stage verdict with no `error` finding auto-advances the task, and an `error` finding stays for the human gate. An implementation review waits for a human approval by default; a workspace can opt in to [auto-approval of clean reviews](#ai-first-pass-review-advisory).

```bash
npm run reviewer -- path/to/reviewer.config.json
```

Run it alongside the dispatcher and web server, all on the same DB. See `packages/reviewer/README.md` for the config reference (engine, model, concurrency, diff cap, attempt limits).

### Run the watcher, intake, or all supervisors together

- **Watcher** (`npm run watcher -- path/to/watcher.config.json`): opens and merges PRs for approved deliveries, tracks CI/post-merge checks, and imports Azure DevOps work items. Its config is a file of your machine, like the other three: `npm run init` writes it, and `packages/watcher/watcher.config.example.json` shows the settings. Without the file the watcher does not start.
- **Intake** (`npm run intake -- path/to/intake.config.json`): scores active tasks with Task Intelligence (readiness, complexity, risk) for opted-in workspaces.
- **All four supervisors** (`npm run supervisors`, or `npm run supervisors:dev` via `tsx`): launches `dispatcher`, `reviewer`, `watcher`, and `intake` together with colour-tagged output.

### Live agent status

While agents work, the **Live** view (header toggle) and each in-progress task's drawer show what's running right now — current phase, a rolling milestone feed, and so-far token counts — fed by a `report_progress` MCP tool the worker calls as it hits each milestone. It's ephemeral current-state (gone when the session ends), distinct from the durable activity log.

The **List / Assembly line** switch at the top of the Live view shows the same agents as robots on a conveyor belt, each at its own station, with the same Note and Reassign actions. List is the default, and the browser remembers the choice.

The Live view also carries a **supervisor health strip**: a green/red dot per dispatcher/reviewer with its busy count and last-seen, so you can tell at a glance the loop is alive without reading a console. Each supervisor heartbeats every poll; one that stops beating flips red on its own. A `GET /health` endpoint (public, no auth) is the liveness probe for a watchdog.

### Failure triage

When a worker crashes, times out, is permission-denied, or exhausts its attempts — or the reviewer can't run — the supervisor posts a structured `failure/v1` note. The board surfaces it as a red **failure chip** on the card and a **failure banner** in the drawer (reason, attempt count, and a one-click log-tail expander), and the Analytics view breaks failures down by reason ("why tasks fail"). A successful retry clears it automatically.

### Notifications (unattended alerts)

For a loop you leave running, the web server can push webhook alerts so you find out in minutes, not hours. Set `AF_NOTIFY_WEBHOOKS` to one or more Slack-incoming-webhook-compatible URLs (comma-separated) and it POSTs `{ text }` on the "needs a human" events:

```bash
AF_NOTIFY_WEBHOOKS="https://hooks.slack.com/services/…" npm run web:dev:server
```

An entry that is not an absolute `http(s)` URL is dropped at startup with a warning naming its position, so the remaining destinations keep working. When no valid entry remains, the notifier stays off. Messages hold the task's key and fixed words only (no titles, workspaces, computer names, pools or error text); task links are added only when `AF_NOTIFY_BOARD_URL` or `AF_APP_URL` is set. A message goes to the configured address only: a redirect is not followed and counts as a failed attempt. Agent sessions do not inherit the `AF_NOTIFY_*` settings.

- `AF_NOTIFY_EVENTS` — which events to send (default `in_review,skip_listed,supervisor_down,blocked,setup_needed,delivery_stalled,quota`; also `failed`, `queue_empty`, `delivery_wait`).
- `AF_NOTIFY_POLL_SEC` — poll interval (default 15).
- `AF_NOTIFY_REVIEW_WAIT_SEC` — wait before escalating a review still awaiting an automated AI review (default 1800). PR-review tasks, implementation reviews once an AI review arrives, doc-stage findings or disputes, and exhausted review attempts alert immediately.
- `AF_NOTIFY_DELIVERY_WAIT_SEC` — elapsed unchanged delivery state before a stalled-delivery alert (default 3600). Failed checks alert immediately.
- `AF_NOTIFY_TIMEOUT_MS`, `AF_NOTIFY_MAX_ATTEMPTS`, `AF_NOTIFY_RETRY_BASE_SEC`, `AF_NOTIFY_RETRY_MAX_SEC` — request timeout and bounded delivery retries (defaults 10000, 12, 15, 900).
- `AF_APP_URL` — optional public board URL for task deep links (no link is sent unless set); credentials and query parameters are stripped from generated links.
- `AF_NOTIFY_BOARD_URL` — optional board base URL for task links in notifier messages; when set, it takes precedence over `AF_APP_URL`.

Attention and per-destination delivery state survive board restarts. The task drawer and supervisor strip show pending, failed, and exhausted notifications and offer **Acknowledge alert** and **Snooze 1 hour** without changing task status or retry budgets. An acknowledged persistent condition alerts again only after the source clears and recurs. A task that leaves review, blocked or delivering and re-enters it starts a new episode that alerts again, even when that happened between polls or while the board was down (the notifier drains the whole activity backlog before re-observing task state, so it alerts each episode once). The attention API (`GET /api/attention`, optionally `?task=AF-12`) is human-only: it returns open alerts with their delivery state, never resolved history or webhook URLs. Failed deliveries are logged and recorded by outbox id and webhook host only, since the URL path usually carries the secret token. Successful destinations are not resent when another destination fails. Delivery is at least once: a receiver may accept a POST just before a timeout or process crash, so an ambiguous success can be delivered again. `X-AgentFactory-Event-Id` stays stable across retries for receiver-side deduplication within a board database. Tests use only a loopback receiver and temporary SQLite databases.

The notifier reads the activity log and current task state, so it catches agent-driven transitions from any process (MCP, dispatcher) and recovers pending attention after a restart.

### Workspaces (multi-repo)

Tasks belong to **workspaces** — named git repositories where the work happens. A fresh DB has a single `default` workspace (`repoPath: "."` = the agent's working directory), so single-repo setups need zero configuration and the UI shows no workspace chrome.

To drive agents across multiple repos from one board:

1. Create a workspace in the web UI (**Workspaces** button): a slug plus the absolute repo path.
2. Create tasks in it — the task form gains a workspace picker, and the board gains a filter and badges once a second workspace exists.
3. Pin each agent's MCP server to its workspace:

```json
"env": {
  "AGENTFACTORY_DB": "c:\\Git\\AgentFactory\\agentfactory.db",
  "AGENTFACTORY_WORKSPACE": "shopfloor"
}
```

A pinned worker only ever claims its own workspace's tasks. The claimed payload carries `repoPath`, and the agent creates its per-task worktree under `<repoPath>/.worktrees/<key>`. See `packages/mcp/README.md` for details, including the unpinned "roaming" mode.

### Azure DevOps work-item import

A workspace whose `origin` is on Azure DevOps can import work items straight from its backlog. This replaces ado-bridge's `Run-AdoBridgeLoop.ps1`. Open **Workspaces → Edit**, expand **Azure DevOps work items**, tick **Import work items from Azure DevOps**, set the filters, and Save. The organization and project come from the origin. The section shows the WIQL query the watcher runs.

On every poll, the **watcher** does the following for each enabled workspace:

- **Claims** matching items: it assigns them to *Assign to* (default: the PAT's owner) and sets them to the *On claim* state.
- **Imports** each item as an `AB#<id>: <title>` task at the chosen stage (default Spec), queued for the dispatcher. The spec is the work-item link plus its description.
- **Tags** the item `agentfactory` and `AF:<key>`.
- **Writes back:**
  - implementation in review → *In review* (default `Resolved`; blank turns it off);
  - task done, meaning its PR merged → *Done* (default `Closed`), with the result summary.

  Items moved by hand are left alone.

Where a human tester accepts the work in the deployed environment, tick **A tester accepts the work after deployment** (`acceptanceTest`). The write-back then changes:

- Nothing is written while the implementation is in review. The item stays in the *On claim* state.
- Once the task is done, the item goes to the *Merged, pipeline started* state (the `reviewState` setting, default `Resolved`), with the result summary and the PR link.
- The item is never set to *Done*. The tester closes it.

With `postMergeChecks: true` in `watcher.config.json`, a merged task waits until a pipeline shows on its merge commit, or for an hour if none ever does. Without it, the item is written as soon as the watcher sees the merge.

The workspace PAT (or `AZDO_PAT_<WORKSPACE>` / `AZDO_PAT`) needs **Work Items (Read & write)** in addition to Code (Read & write). `syncWorkItems: false` in `watcher.config.json` turns the import off everywhere. The sync is intentionally a narrow backlog bridge — not a second issue tracker or bidirectional field editor — and reuses the watcher's existing ADO client and backoff loop. To validate WIQL filters safely against a live ADO project without mutating work items, run a scratch DB with a dry-mode `fetchJson` wrapper that logs PATCH requests instead of sending them.

Moving a repo off ado-bridge: stop its `Run-AdoBridgeLoop`, then copy its `ado-bridge.config.json` into the workspace settings. Tasks the bridge already imported carry the same `AB#` prefix and tags, so nothing is imported twice.

| `ado-bridge.config.json` | Workspace setting |
|---|---|
| `organization`, `project` | read from the git origin |
| `workItemType` | Work item types (a list) |
| `newStates`, `areaPath`, `iterationPath`, `requiredTag`, `orderBy` | New states, Area path, Iteration path, Required tag, Order by |
| `agentIdentity` | Assign to (blank = PAT owner) |
| `claimState`, `reviewState`, `closeState`, `markerTag`, `maxDescriptionChars` | same |
| `prCompletedState` | dropped: done already means the PR merged |
| `afBaseUrl`, `afWorkspace`, `credentialTarget` | not needed (the workspace PAT is used) |

### Stranded claims

Every claim records who took it and when (workers identify via `AGENTFACTORY_WORKER`, defaulting to the workspace pin), shown on In Progress cards. If a worker dies mid-task, open the task and hit **Release claim** — it re-queues with full history preserved, so the next claimant picks up exactly where the dead one left off.

The dispatcher never starts a second worker in a task's folder while the last one may still be alive. If it cannot prove the previous worker is gone, it waits and writes a note on the task instead of releasing a stale claim or starting a replacement. When that happens, end a hung worker, release the claim once it is gone, or save any unfinished work, cancel the task, and reopen it.

**Known limits:**

- A session reassigned in the Live view and followed by more than 50 comments before the next start is no longer seen.
- A session reassigned before its task folder exists is not seen.

In both cases, a second worker can still start.

### Reviewing changes (diff view)

When a worker submits a result with a `branch` link (the convention: `feature/<key>-<kebab-title>`), the task's detail panel shows a **Changes** section — files changed and +/− counts — and a **View diff** button that opens the full per-file, line-level diff right on the board. The diff is computed live from the workspace repo (merge-base against the default branch), so commits that landed on main after the branch point never pollute the review. Each submission also records the head commit the worker pushed: if the branch moved after that, the view says so and offers **Show submitted revision**, the exact snapshot that was handed over. Approve or request changes without leaving the board. An approval names the submission and its head commit, and the board refuses it when the branch has moved since.

### AI first-pass review (advisory)

A reviewer can examine each `in_review` task's diff (implementation) or deliverable (description/plan) and post its findings back as a comment using the **`ai-review/v1` marker convention** (marker line + summary + fenced JSON: `{ reviewer, verdict, findings }`). The board surfaces the verdict as a chip on the card (**clean** / **N findings** / **pending** after a resubmission), renders the findings as a checklist in the drawer, and **Request changes** composes the checked findings plus your own note into one attributed feedback body. Uncurated findings never reach the implementing agent — MCP payloads strip ai-review comments; only your curated feedback rides the re-claim. Approving past open findings is logged as an override, and past must-fix findings or open decisions it needs a written reason.

The board itself never runs the engine — a supervisor posts the verdict: the in-repo **`reviewer`** supervisor (`npm run reviewer`, default engine **codex** — see [Run the reviewer](#run-the-reviewer-unattended-ai-review) above). Outside this repo, `Run-ReviewerLoop.ps1` (`-Reviewer claude|codex`) in the **ado-bridge** repo (the third of its loops beside the `Run-AdoBridgeLoop.ps1` producer and the `Run-AgentFactoryLoop.ps1` worker) can post verdicts too, but those are advice: a person approves. A verdict from the reviewer with no `error` finding on a **doc stage** auto-advances the task to its next stage (warnings and notes are recorded and do not stop it); an **`error` finding** or a disputed review escalates to the human gate.

**Only the reviewer approves automatically**, at every stage. The board reads who is publishing from the run it recorded (`reviewer:<stage>`, still running) and, over the network, from the token, which must have the supervisor capability. It never reads it from the comment:

| Who publishes the review | What happens |
| --- | --- |
| the reviewer, from its run | published; may approve |
| the reviewer on a plain service token (board mode) | published; approves nothing |
| the reviewer, from a run that has not started yet, or that succeeded or failed and is still the latest | published; approves nothing |
| a person, `/review-task`, or an outside review loop | kept as advice; approves nothing |
| any other run (a worker's, another stage's, a cancelled or replaced one), or an agent that names no run while one is live | refused |

A review kept as advice that names the current submission counts as its review: the reviewer does not review that submission again, so a person decides.

A program that opens the database file directly has full access to it, so in local mode (`db`) this is a rule between AgentFactory's own programs, not a barrier against someone who can write to the file.

An **implementation** review waits for a human approval by default. Task Intelligence can approve it instead, as an opt-in per workspace: turn Task Intelligence on for the workspace (it is off by default), then pick the workspace under **Auto-approve clean implementation reviews** in the Task Intelligence settings. An implementation is auto-approved only when all of this holds:

- the AI review is clean, not disputed, and bound to the current submission, which recorded a pushed head commit;
- no must-fix finding or open decision remains, and every acceptance criterion is clear;
- the task's current Task Intelligence assessment rates risk and complexity at or under the configured ceilings (both default to `medium`, which is also the highest you can set) and did not flag the task for attention;
- the workspace `origin` is on GitHub or Azure DevOps, so the approval opens a PR and CI still gates the merge.

Anything unknown, stale or unclear leaves the review for you. An auto-approval is recorded in the activity log as the agent's, with the ratings it relied on, and then goes through the same delivery loop as a human approval.

### The PR loop (push, approve, deliver)

An implementation worker starts by creating a worktree on the task's feature branch (`feature/<key>-<kebab-title>`) **based on the latest default branch** — the server resolves the base (`origin/main`, fetched first) so work always begins from current main, not whatever the repo happened to have checked out. It finishes by pushing that branch to `origin` and removing the worktree before `submit_result` — the branch is the durable record, and nothing piles up on disk. The worker never opens a pull request.

You review on the board and approve. When the workspace `origin` is on GitHub or Azure DevOps, the **watcher** takes it from there:

1. **The approval is bound to a commit.** It records the submission and its pushed head commit (`approvedHeadSha`) and moves the task to `delivering`.
2. **The watcher opens the PR** when the approved branch has none (`createPullRequests`, default on; a workspace can override it with **Watcher opens PRs**). Set `draftPullRequests` (default off) to open PRs created after approval as drafts; those stay drafts and never merge until a person marks them ready on the host. On GitHub a workspace can switch on **Open a draft at review** (off by default): the watcher then opens a draft as soon as an implementation is handed in for review, so CI runs before you decide. The approval is still given on the board only; afterwards the watcher marks its own early draft ready once via GitHub GraphQL (only while the recorded PR is still an open draft carrying our mark at the exact approved commit — regardless of `draftPullRequests`), and `mergePullRequests` decides the merge as before. If a person converts it back to a draft, it stays a draft; if marking it ready fails, the watcher leaves a single note on the task. Cancelling the task before it is marked ready closes that draft with one line saying so and keeps the branch; a PR that a person opened or that has been marked ready is never closed.
3. **The checks gate the delivery.** By default any red check on the PR counts. A workspace can instead list its **Required checks** so that only those count, or set **CI mode** to ignore CI.
4. **On GitHub the watcher merges the PR** once the checks pass on exactly the approved commit (`mergePullRequests`, default on; `mergeMethod` picks merge, squash or rebase). Together with **Open a draft at review**, the watcher marks its own early draft ready after approval and merges it once the checks pass, without a person on GitHub in between. The merge names that commit, so GitHub refuses it if the branch moved. A PR with no checks at all, a workspace that ignores CI, or a host refusal such as branch protection leaves the merge to you. An Azure DevOps PR is never merged by the watcher: complete it on the host.
5. **A merged PR completes the task** (`done`), whoever merged it. After you reopen a task, a PR that is taken as an earlier round's, by when it was merged or by its commit, does not complete the new one: the board leaves a note on the task, and the watcher looks for this round's own PR or opens it. If the work was in that PR after all, press **Mark done**.
6. **The merge commit can be checked too** (GitHub only, off by default). Switch on **Check the merge commit** next to **Required checks** in the workspace, and the task says whether each of those checks ran and passed on exactly the merge commit:
   - *verified green*: every named check succeeded there, read at least one hour after the merge. Before that it says *green so far*.
   - *red*: a named check failed or timed out there. This is final at once and makes one follow-up task per original task and pull request.
   - *not verified*: a named check never ran there, or ended without a verdict (skipped, neutral, cancelled). Nothing failed, so there is no repair task, but nothing is proven.
   - *unknown*: no usable answer within six hours of the merge, or another commit than the approved one was merged, with the reason.

   Only a merge at exactly the approved commit is verified. After a push or **Update branch** between the approval and the merge, the result is always *unknown*: no checks are read and no follow-up task is made.

   Name the gate job that always runs; it can be green while the parts it judges were skipped. This works with every CI mode and does not depend on `postMergeChecks` in `watcher.config.json`. Only merges the watcher finds while the switch is on are checked, not one you close with **Mark done**. Upgrade the board and every watcher together before you turn it on: an older watcher reads nothing for it, so the result would end as *unknown*. The same goes for watchers that open the database file directly (`db` in the config): an old program does not know the new record and may still make a follow-up for an unrelated red check, so restart every one on the new build first.

When a check fails on the approved commit, the PR has merge conflicts, or the PR is closed without merging, the watcher sends the task back to the queue with a `failure/v1` note that carries the failing checks and, where the host exposes them, the build errors. The next worker gets the full thread and continues on the same branch, so its push updates the same PR; the fix is reviewed and approved again before delivery resumes. Each delivery gets **two** of these automatic repairs. Once they are spent the task stays in `delivering` with a `repair_exhausted` note and shows up under **Needs you**: hit **Restart task** to allow another repair, or fix and merge the PR by hand.

The manual controls are still there. A queued task with no open delivery and no live execution or reservation can be moved back to **Backlog** (drag on desktop or **Move to Backlog** in the task drawer), keeping its stage, branch, answers, attempts and history. A delivering task offers **Open PR on GitHub** / **Open PR in Azure DevOps** while it has no PR, **Mark done** (no CI, or the watcher is down) and **Re-queue** (pull it back for rework). With any other `origin`, approving closes the task straight to `done` and the PR is yours to open; if its build then fails, paste the failure as a comment on the task and hit **Reopen** (done → queued) so the next worker continues on the same branch.

The watcher reads its credential from the workspace PAT set on the board, or from `GITHUB_TOKEN` / `AZDO_PAT`. It needs write scope: on GitHub *Pull requests: Read and write* to open the PR plus *Contents: Read and write* to merge it, on Azure DevOps *Code (Read & write)*. Tip: enable *delete branch on merge* so merged feature branches clean themselves up.

### Images in specs

Paste screenshots straight into the task form (Ctrl+V) while writing a task, or while editing one that is still in backlog or queued — they're downscaled client-side (max 1568px long edge, the model's effective resolution), stored in the shared SQLite, and shown as thumbnails on the task. When an agent claims the task, the images arrive in the MCP payload as **image content blocks**, so the agent sees the actual pixels alongside the spec. Attachments are frozen once an agent claims the task (the brief doesn't change mid-flight) — until then, in backlog or queued, you can still add and remove them — and are deleted with the task.

### Analytics

The **Analytics** view in the header toggle (**Needs you · Board · List · Archive · Analytics · Live · Telemetry**) answers "how is my agent loop performing?" — tasks done, median cycle/work time, first-pass approval rate, reopen rate, AI override rate (approvals past open review findings), where time goes per stage (in practice: the human review queue, not the agents), daily throughput, review round-trip distribution, tokens by model/workspace/branch/stage, cost per result, and monthly spend. Everything timing/quality is derived from the activity log, so it works retroactively for every task ever; tokens and cost are **worker-reported** (optional `metrics` on `submit_result`, or `POST /api/tasks/<key>/metrics` from a loop wrapper with exact usage) and unreported tasks show *n/a* — never zero. Each task's drawer also gets a **Metrics** strip: stage timeline plus rounds/tokens/cost chips. Filter by workspace and 7d/30d/all.

### Token telemetry (OpenTelemetry)

Token usage is captured per task even for **interactive/streamed** sessions and **Codex** — the modes the dispatcher's stdout parse can't see. The web server hosts an **OTLP/HTTP (JSON) logs receiver at `POST /v1/logs`**; point either CLI's native OpenTelemetry export at it with the task key set, and the receiver sums tokens into the same `task_metric` rows analytics reads. The dispatcher wires this automatically when its config has an `otel` block (and then skips its stdout parse to avoid double-counting). See [`docs/token-telemetry.md`](docs/token-telemetry.md) for the Claude env vars, the Codex `config.toml`, and the limitations.

### Live telemetry feed

Beyond the durable per-task rollup, the OTLP receiver pushes every **task-attributed** token event into a small in-memory ring that the **Telemetry** view (header toggle) renders live — a table of recent events (**time · task · workspace · worker · agent · model · tokens in/cached/out · cost**) with rolling totals by agent and model. It's the real-time companion to Analytics: watch usage flow as Claude/Codex export it and see which worker/model is spending. An event that arrives without a task key is dropped: it reaches neither this feed nor the per-task rollup. The feed keeps the last ~500 events in memory; after a restart it is refilled from the newest stored telemetry rows, which no longer carry the worker or the cached-token split. The durable Metrics/Analytics numbers are untouched.

### Archiving & deleting tasks

Completed or cancelled tasks can be **archived** (individually from the task drawer or in bulk from the Done column) to keep the active board uncluttered while preserving their full history in the **Archive** view — archived tasks can be unarchived at any time.

To remove a task permanently, open it and use **Delete task** at the bottom of the drawer (it arms into a red *Confirm delete?* — second click deletes). The task and its whole activity/link history are gone for good. In-progress tasks are protected: release the claim first, then delete. Deletion is human-only — agents have no delete tool.

### Versions and releases

The version lives only in a git tag, `vX.Y.Z` on `main`. `npm run build` stamps the build with what git says about the checkout: `0.2.0` on the tagged commit, `0.2.0-3-g1a2b3c4d5e6f` three commits after it, either with `-dirty` when tracked files have uncommitted changes, and "unversioned build" where no release tag can be reached. Every process reports the build it started from, and the board shows it at the foot of every page, so a checkout that was pulled but not rebuilt, or a process that was not restarted, still shows the old version.

What a machine sets up for itself (`.env`, `agentfactory.json` and the four supervisor configs) is ignored by git and never marks a build `-dirty`. `watcher.config.json` was a tracked file once: a checkout from then takes [five lines in place of its next pull](docs/versioning.md#a-checkout-from-when-watcherconfigjson-was-tracked), or the pull removes the file. The same part of the guide says how [a machine that has already pulled](docs/versioning.md#a-machine-that-has-already-pulled) checks its watcher and gets its settings back, and why `npm run init` is not the way back.

To cut a version, tag the commit on `main` and push the tag, then pull, build and restart wherever AgentFactory runs:

```bash
git tag -a v0.2.0 -m "AgentFactory v0.2.0"
git push origin v0.2.0
```

[`docs/versioning.md`](docs/versioning.md) has the rest: what a major, minor and patch mean, where the version is shown, and how a build without git gets one.

### Run tests

```bash
npm test
```
