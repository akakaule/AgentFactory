# @agentfactory/reviewer

A small Node supervisor that runs AgentFactory's **AI first-pass review** with **no human in
the loop**. It polls the DB for `in_review` tasks that still need a review and runs the
configured independent reviewers against the task's diff (implementation) or deliverable
(description/plan). Each receives its prompt on STDIN. The supervisor posts one combined
`ai-review/v1` verdict after every configured reviewer completes, or an `ai-review/v2`
consensus verdict when discussion is enabled.

It is the in-repo sibling of the [dispatcher](../dispatcher/README.md): the same poll → spawn →
reap shape, Core-direct (opens the same SQLite DB), no web server required. It supersedes the
ado-bridge `Run-ReviewerLoop.ps1` for in-repo use.

## Advisory only — the board does the rest

The reviewer **only posts a verdict**; it never approves, requests changes, or moves a task.
The leverage is what the board does with that verdict: a **verdict with no `error` finding on a doc stage**
(description/plan) **auto-advances** the task to its next stage, while an **`error` finding** stays
`in_review` for the human gate (the curated-findings flow is unchanged). So does an
**implementation**, unless its workspace opted in to auto-approval of clean reviews. So review is a pure function — read the task, run the engine, post the marker.

- **codex** (default) — an independent second opinion on the (typically Claude) dispatcher's
  work: `codex exec --sandbox read-only --skip-git-repo-check --output-last-message <file> -`.
- **claude** — `claude -p --output-format text --permission-mode plan --strict-mcp-config`.
  Read-only tool inspection can take multiple turns; `reviewMinutes` bounds the whole session.
  A one-turn limit would stop a review immediately after its first inspection tool call.

Both run headless from the logs directory, read the prompt
from STDIN (diffs are large/arbitrary), and produce the verdict text — codex via its captured
final message, claude via stdout. The `ai-review/v1` marker is prepended if the engine omits it.
Claude ignores ambient MCP servers and uses plan permissions for read-only inspection. CLI
error text and nonzero Claude exits are reported as execution failures before parsing a verdict.

## Consensus discussion

Set `"consensus": { "enabled": true, "totalMinutes": 30, "maxPromptChars": 500000 }`
with two or more distinct `reviewers` (at most eight). The example uses Claude Fable and
GPT-6 Astra at medium reasoning. Consensus is disabled when the setting is omitted.

Each model first reviews independently. Both then evaluate every candidate using the same
pinned commit snapshot and completed peer evidence. Split votes get one final ballot after
cross-examination; every phase has a barrier so one model's current ballot cannot influence
the other's. Confirmed findings require every participating reviewer to agree on the defect and severity.
There is no majority vote or tie-breaker, so disagreements remain visible to the human.
Duplicates merge only when every reviewer identifies the same earlier confirmed candidate.
Disagreements, uncertainty, and late unevaluated findings remain explicit disputes.

The board lists confirmed high-priority findings, shows disputes in a collapsed human-decision
section, and retains the complete discussion. Disputed reviews remain in review and never
auto-advance document stages. They are finished reviews, not failed attempts. A human can
still approve with an audited override. Legacy v1 reviews retain their existing behavior.

`totalMinutes` bounds the entire attempt; `reviewMinutes` still caps each session. A timeout,
invalid ballot, nonzero process exit, or oversized prompt cannot produce a consensus verdict.
Typically two reviewers require four sessions, or six with a final ballot; two clean discovery
results need only two. Token usage varies. Logs and live telemetry identify model and phase;
durable task token totals retain their existing aggregate format. A restart repeats an unfinished
attempt. The supervisor checks revision freshness and core validates the submission fingerprint
inside the publication transaction. No database migration is needed.

Deploy compatible core/web/reviewer builds before enabling consensus, and restart the reviewer
only when idle. Existing completed reviews are not automatically rerun. For HTTP mode the remote
board must also have v2 support; deploying only the reviewer is insufficient.

## Run the reviewer

```sh
npm run build                            # from the monorepo root
node packages/reviewer/dist/index.js [path/to/reviewer.config.json]
# or, during development:
npm run reviewer:dev -- path/to/reviewer.config.json
```

The config path defaults to `reviewer.config.json` in the current directory. `db` and the
`logs/` directory are resolved relative to the config file. Stop with Ctrl-C — in-flight
reviews are killed.

Run it **alongside** the dispatcher (the dispatcher produces `in_review` tasks; the reviewer
reviews them) and the web server, all pointed at the same DB.

## Config (`reviewer.config.json`)

| Field | Default | Meaning |
|-------|---------|---------|
| `db` | — (XOR with `board`) | Path to the agentfactory sqlite DB. |
| `board` | — (XOR with `db`) | Remote board `{ url, token \| tokenEnv }`. Reviewer: a supervisor token (`npm run token -- --label reviewer --supervisor`), or a plain one: its reviews are published, but approve nothing automatically, and it gets no quota refunds. |
| `workspaces` | — (optional) | Workspace slugs to watch. **Omit to watch every workspace in the DB** (opt-out model) — the list is re-read each tick, so a workspace created on the board is reviewed automatically, with no config edit and no restart. When present, pins the reviewer to exactly these slugs (opt-in back-compat). |
| `excludeWorkspaces` | `[]` | Workspace slugs to **never** watch — the opt-out escape hatch. Applied whether or not `workspaces` is set. |
| `engine` | `codex` | Review engine: `codex` or `claude`. |
| `model` | — (optional) | Model override (codex `-m`, claude `--model`). |
| `reviewers` | — (optional) | Ordered profiles `{ engine, model?, reasoningEffort? }`. Runs every profile independently and sequentially against the same submission, then posts one combined verdict. `reasoningEffort` (`low`, `medium`, `high`, `xhigh`, or `max`) goes to Codex as `-c model_reasoning_effort=…` and to Claude as `--effort …`. When omitted, task reviews use the top-level engine/model. Visualization and feedback evaluation still use their existing engine settings. |
| `pollSeconds` | `60` | Queue poll interval. |
| `maxConcurrent` | `1` | Max concurrent reviews **per workspace**. |
| `reviewMinutes` | `20` | Hard wall-clock cap; the supervisor kills a review that exceeds it (counts as an attempt). |
| `maxDiffChars` | `120000` | The diff is truncated to this many chars before the prompt (0 = no limit). |
| `maxAttempts` | `2` | Attempts a task gets before it is skip-listed and left for a human reviewer. Also caps visualization attempts (per submission, separate budget). |
| `visualization` | `{ "enabled": true }` | Auto-generated HTML change-visualization for in_review **implementation** tasks: one extra one-shot engine session authors the self-contained page (Mermaid diagram + file map), attached to the board before the review runs; the verdict comment links it (`Visualization: /api/tasks/<key>/visualization`). Optional `engine`/`model` override the top-level ones for the viz session only. Failures are log-only — never a `failure/v1`, never the review budget. Set `"enabled": false` to opt out. |

See [`reviewer.config.example.json`](./reviewer.config.example.json).

The example and local configuration use Claude Fable (`claude-fable-5-1`) and GPT-6 Astra
(`gpt-6-astra`, medium reasoning). Findings from both are retained and labeled with their
configured model. A clean result requires both valid outputs. A failed or malformed output
retries the whole round under `maxAttempts`; an unfinished round repeats after supervisor
restart. `reviewMinutes` applies per model session. `maxConcurrent` still limits concurrent
task rounds per workspace, with only one model active per round. Each model gets a distinct
log/output filename and telemetry worker label. Results for a changed submission or a task
that left review are discarded. Existing completed reviews are not rerun just because the
configuration changes. Restart the reviewer to load saved configuration changes.

## Which tasks it reviews

Each poll lists `in_review` tasks per workspace and keeps those that **need a review** —
`task.aiReview` is absent, or its verdict is `pending` (a newer result superseded the last
review). A task with a current `clean`/`findings` verdict is skipped, so the reviewer never
re-reviews settled work and never races itself.

## Models from the board

The **Agents** modal's *Models* tab can set the reviewer list (1–4 profiles
`{ engine, model?, effort? }`), the consensus switch, and the change-visualization and
feedback-evaluator models. A workspace can override any of these (the reviewer list as a
whole). The reviewer reads them every tick. A board setting replaces this file's
`reviewers`/`engine`/`model`/`visualization`/`consensus.enabled` for that role; consensus
timing (`totalMinutes`, `maxPromptChars`) always comes from this file or its defaults. With
nothing set on the board, the reviewer behaves exactly as configured here. It reports this
file's defaults to the board at startup so the UI can show them.

## Engine setup

- **codex**: install the Codex CLI on PATH (or set `AGENTFACTORY_CODEX_BIN` to its path). The
  review runs read-only against the diff text, so it needs no checkout of the target repo.
- **claude**: the Claude CLI on PATH (or `AGENTFACTORY_CLAUDE_BIN`).

To attribute review token usage per task, point the engine's OpenTelemetry export at the web
server's `/v1/logs` receiver with `task.key` set — see [`docs/token-telemetry.md`](../../docs/token-telemetry.md).

## What the supervisor does

- **Spawns** the engine with the per-stage review prompt on STDIN, cwd = `logs/` (neutral),
  one session per task labelled `<ws>#<key>-r<attempt>`.
- **Reaps** each exit: reads the verdict (codex output file / claude stdout), ensures the
  `ai-review/v1` marker, and publishes it from its own review run (actor `agent`). A doc-stage
  verdict with no `error` finding auto-advances; everything else stays `in_review`, except a clean
  implementation review in a workspace that opted in to auto-approval.
- **Fails visibly** (advisory): a timeout, crash, or empty verdict posts a `failure/v1` note,
  burns an attempt, and skip-lists after `maxAttempts`. Restart resets that budget in place.
- **Cleans up the full process tree** on timeout/shutdown, including Windows CLI shims. A completed
  Codex final-message artifact found at the timeout boundary is posted instead of discarded.
- **Visualizes first** (when `visualization.enabled`): an in_review implementation task without
  a current change-visualization gets one extra engine session (`<ws>#<key>-viz<attempt>`,
  logs `logs/<key>-viz-<n>.log`/`.out`) that authors the HTML page from the same diff; the
  supervisor attaches it to the board and the verdict posted on the next poll links it. A new
  submission regenerates the page. Viz failures are log-only and never touch the review budget.
- **Logs** every review to `logs/<key>-review-<n>.log` (engine stdout + stderr); codex's
  captured verdict also lands in `logs/<key>-review-<n>.out`.

In-memory attempt counters reset on reviewer restart (acceptable v1).
