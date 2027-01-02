export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  key                 TEXT NOT NULL UNIQUE,
  title               TEXT NOT NULL,
  spec                TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,
  status              TEXT NOT NULL
    CHECK (status IN ('backlog','queued','in_progress','in_review','done','blocked')),
  result_summary      TEXT,
  seq                 INTEGER NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('status_change','comment','result','feedback')),
  actor       TEXT NOT NULL CHECK (actor IN ('human','agent')),
  from_status TEXT,
  to_status   TEXT,
  body        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS link (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  kind    TEXT NOT NULL CHECK (kind IN ('branch','pr','worktree','log','url')),
  label   TEXT NOT NULL,
  url     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_status_seq ON task(status, seq);
CREATE INDEX IF NOT EXISTS idx_activity_task   ON activity(task_id, id);
CREATE INDEX IF NOT EXISTS idx_task_updated    ON task(updated_at);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity(created_at);
CREATE INDEX IF NOT EXISTS idx_link_task       ON link(task_id);
`;

// Migration #2 — workspaces. task.workspace_id has no REFERENCES clause: SQLite rejects
// ADD COLUMN combining REFERENCES with a non-NULL default while foreign_keys=ON, and the
// pragma is a no-op inside the migration transaction. Integrity is app-level (ops resolve
// slug -> id in-transaction; workspace deletion does not exist).
export const MIGRATION_2_SQL = `
CREATE TABLE IF NOT EXISTS workspace (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  repo_path  TEXT NOT NULL,
  created_at TEXT NOT NULL
);
ALTER TABLE task ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_task_workspace ON task(workspace_id, status, seq);
`;

// Migration #3 — claim metadata. Current-state only (history lives in activity);
// set on claim, cleared on any transition into 'queued'.
export const MIGRATION_3_SQL = `
ALTER TABLE task ADD COLUMN claimed_by TEXT;
ALTER TABLE task ADD COLUMN claimed_at TEXT;
`;

// Migration #4 — worker-reported usage. One row per report (a re-submission after
// feedback adds another); aggregate = SUM tokens/cost, latest non-null model.
// All metric fields nullable: unreported is a first-class state, never zero.
export const MIGRATION_4_SQL = `
CREATE TABLE IF NOT EXISTS task_metric (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  model       TEXT,
  tokens_in   INTEGER,
  tokens_out  INTEGER,
  cost_usd    REAL,
  reported_by TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metric_task ON task_metric(task_id);
`;

// Migration #5 — spec image attachments. Bytes live in the shared SQLite (one-file
// model); cascade with the task; mutations are backlog-only and bump task.updated_at.
export const MIGRATION_5_SQL = `
CREATE TABLE IF NOT EXISTS attachment (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  mime       TEXT NOT NULL,
  bytes      BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachment_task ON attachment(task_id);
`;

// Migration #6 — server-named feature branch. Computed at first claim
// (feature/<key>-<kebab-title>) and persisted so reclaims reuse the same name even
// after a title edit; it is also the exact ref submit_result's guardrails verify
// against origin. Nullable: tasks claimed before this feature stay NULL and skip
// the guardrails (never brick an in-flight task on deploy).
export const MIGRATION_6_SQL = `
ALTER TABLE task ADD COLUMN branch TEXT;
`;

// Migration #7 — pipeline stages. A task walks description → plan → implementation,
// cycling through the existing statuses once per stage; approving an in-review doc
// stage advances the stage and re-queues. Legacy rows backfill to 'implementation'
// (today's behavior). `plan` holds the plan stage's deliverable; the description
// stage's deliverable updates spec/acceptance_criteria in place.
export const MIGRATION_7_SQL = `
ALTER TABLE task ADD COLUMN stage TEXT NOT NULL DEFAULT 'implementation'
  CHECK (stage IN ('description','plan','implementation'));
ALTER TABLE task ADD COLUMN plan TEXT;
`;

// Migration #8 — archive. A timestamp, not a status: the task keeps status 'done', so
// transitions and metrics are untouched and nothing is moved or rewritten. NULL means
// active; default read paths filter on it, the archive view flips the filter. Nullable:
// pre-existing rows backfill to active.
export const MIGRATION_8_SQL = `
ALTER TABLE task ADD COLUMN archived_at TEXT;
CREATE INDEX IF NOT EXISTS idx_task_archived ON task(archived_at);
`;

// Migration #9 — identity foundation. `app_user` (named to dodge the SQL-reserved `user`,
// which would force quoting here and in the eventual Postgres port) holds real humans;
// `api_token` holds hashed bearer credentials (raw token shown once, never stored). The
// new `activity.actor_user_id` records WHICH human is behind a 'human' action — orthogonal
// to the binary `actor` enum (which the transition machine + auto-approve still read), so
// it is strictly additive and nullable: agent/system/legacy rows stay NULL. No REFERENCES
// on the ALTER (SQLite forbids it with foreign_keys=ON); integrity is app-level, matching
// the workspace_id convention. The seed system user (id=1) is added in migrate.ts.
export const MIGRATION_9_SQL = `
CREATE TABLE IF NOT EXISTS app_user (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  oidc_subject TEXT UNIQUE,
  is_system    INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_token (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      INTEGER REFERENCES app_user(id),
  label        TEXT NOT NULL,
  is_service   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);
ALTER TABLE activity ADD COLUMN actor_user_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_activity_actor_user ON activity(actor_user_id);
`;

// Migration #10 — live agent sessions. Current-state (not history): one row per running
// agent, started on claim, updated by heartbeats/milestones, ended on submit/exit. A partial
// unique index keeps at most one *live* row per task. Deliberately NOT read by getVersion()
// (see version.ts) so frequent heartbeats never bump the board version → no full-board refetch
// thrash; the live surfaces poll /api/agents instead. `recent` is a small capped JSON feed.
export const MIGRATION_10_SQL = `
CREATE TABLE IF NOT EXISTS agent_session (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  label        TEXT,
  workspace    TEXT NOT NULL,
  stage        TEXT NOT NULL,
  phase        TEXT,
  phase_at     TEXT,
  recent       TEXT,
  tokens_in    INTEGER,
  tokens_out   INTEGER,
  started_at   TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  ended_at     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_session_live ON agent_session(task_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_session_ended ON agent_session(ended_at);
`;

// Migration #11 — preserve the original description. The description stage rewrites
// spec/acceptance_criteria in place (ops/submitResult.ts), losing the human's original
// wording. These columns hold a one-time snapshot taken just before that first rewrite,
// so a finished task can still show what the human asked for. Nullable: implementation-only
// tasks (the common case) and legacy rows never get a description-stage rewrite, so they
// stay NULL and the UI shows no "Original description" section.
export const MIGRATION_11_SQL = `
ALTER TABLE task ADD COLUMN original_spec TEXT;
ALTER TABLE task ADD COLUMN original_acceptance_criteria TEXT;
`;

// Migration #12 — per-workspace engineering discipline. `policy` is free-text engineering
// standards injected into the worker claim payload and the reviewer prompt (a tunable,
// project-local "constitution"); `verify_command` is the command the implementation stage must
// run and pass before handoff (generalising the worker prompt's hardcoded npm test/build).
// Both nullable: existing workspaces backfill to "no policy / no command" and behave as today.
export const MIGRATION_12_SQL = `
ALTER TABLE workspace ADD COLUMN policy TEXT;
ALTER TABLE workspace ADD COLUMN verify_command TEXT;
`;

// Migration #13 — supervisor health + a small key/value store. `supervisor_heartbeat` is
// current-state (one row per supervisor, upserted by name each poll): it lets the board answer
// "is the loop alive?" without reading a console. Like agent_session it is DELIBERATELY NOT read
// by getVersion() (see version.ts) — a heartbeat every poll would bump the board version and
// thrash a full-board refetch; the health surface polls /api/supervisors instead. `app_kv` is a
// generic single-row-per-key store for small server state (the notifier's activity cursor),
// also outside getVersion().
export const MIGRATION_13_SQL = `
CREATE TABLE IF NOT EXISTS supervisor_heartbeat (
  name         TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('dispatcher','reviewer')),
  workspaces   TEXT NOT NULL DEFAULT '',
  in_flight    INTEGER NOT NULL DEFAULT 0,
  capacity     INTEGER NOT NULL DEFAULT 0,
  poll_seconds INTEGER,
  polls        INTEGER NOT NULL DEFAULT 0,
  version      TEXT,
  started_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// Migration #15 — per-task agent transcript. The dispatcher captures the running `claude -p`
// session's raw JSONL (tailing it live, then persisting the whole thing at exit) so the drawer
// can show what the agent actually *did*, not just its milestones — and so a finished/stranded/
// failed task stays reviewable after its worktree is pruned. One row per (task, attempt): while
// the session runs it holds a capped rolling `live_buf` (state 'live'); at exit `raw_gz` gets the
// gzipped full transcript and `live_buf` is cleared (state 'final'). `bytes` is the uncompressed
// size (UI badge + guardrail); `format` tags the codec for forward compatibility. Like
// agent_session (#10) and supervisor_heartbeat (#13) it is DELIBERATELY NOT read by getVersion()
// (see version.ts): live appends arrive faster than heartbeats and must never bump the board
// version / trigger a full-board refetch — the open drawer polls /api/tasks/:key/transcript instead.
export const MIGRATION_15_SQL = `
CREATE TABLE IF NOT EXISTS task_transcript (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  attempt     INTEGER NOT NULL DEFAULT 1,
  session_id  TEXT,
  engine      TEXT NOT NULL DEFAULT 'claude',
  format      TEXT NOT NULL DEFAULT 'claude-jsonl-gz',
  raw_gz      BLOB,
  live_buf    TEXT,
  bytes       INTEGER,
  state       TEXT NOT NULL DEFAULT 'live' CHECK (state IN ('live','final')),
  started_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_transcript_task_attempt ON task_transcript(task_id, attempt);
`;

// Migration #16 — the change visualization: one self-contained HTML overview per task (Mermaid
// flow + file map, the `/visualize-change` treatment), attached during review so a human gets a
// visual read of the diff next to the description. Stored gzipped like task_transcript (#15); one
// row per task (latest attach replaces). UNLIKE the transcript it IS folded into getVersion() (see
// version.ts): an attach is a once-per-review event, not a high-frequency stream, so bumping the
// board version is safe and makes the drawer's button appear live. `bytes` is the uncompressed
// HTML size (UI badge); `format` tags the codec for forward compatibility.
export const MIGRATION_16_SQL = `
CREATE TABLE IF NOT EXISTS task_visualization (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  format       TEXT NOT NULL DEFAULT 'html-gz',
  html_gz      BLOB NOT NULL,
  bytes        INTEGER NOT NULL,
  generated_at TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_visualization_task ON task_visualization(task_id);
`;

// Migration #17 — task kind: 'code' (the default — an agent-implemented feature, today's only shape)
// vs 'pr-review' (review a teammate's GitHub PR; the deliverable is the review, not code). Additive
// and defaulted so every existing row is 'code' and behaves exactly as before. The kind has no axis
// in the transition table (transitions.ts) — ops/updateStatus.ts gates the kind-specific edges
// (a 'pr-review' task is born straight into in_review and is never claimed for implementation).
export const MIGRATION_17_SQL = `
ALTER TABLE task ADD COLUMN kind TEXT NOT NULL DEFAULT 'code' CHECK (kind IN ('code','pr-review'));
`;

// Migration #18 — the 'delivering' lifecycle state + PR/CI delivery tracking. Approving an
// implementation-stage review no longer means "done": when the task's workspace has a
// recognizable GitHub/Azure-DevOps origin, approve routes to 'delivering' and the watcher
// supervisor completes it to 'done' only once the PR is merged and the pipeline is green
// (or bounces it back to 'queued' with a failure/v1 comment). Widening the status CHECK
// (and supervisor_heartbeat.kind for the new watcher) requires a table rebuild — SQLite
// cannot ALTER a CHECK — which lives in migrate.ts as a data-driven rebuild (it must not
// enumerate columns: a diverged DB may carry extras this repo's history doesn't know about).
// Only `task_delivery` is plain SQL: current-state per task (like agent_session #10), seeded
// at approve, updated by the watcher's polls. Like #10/#13 it is DELIBERATELY NOT read by
// getVersion(): a poll every minute must not thrash the board version — ops bump
// task.updated_at only when the *observed state changes* (rare), which is what refreshes the UI.
export const MIGRATION_18_SQL = `
CREATE TABLE IF NOT EXISTS task_delivery (
  task_id          INTEGER PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  provider         TEXT NOT NULL CHECK (provider IN ('github','azdo')),
  branch           TEXT NOT NULL,
  pr_url           TEXT,
  pr_id            TEXT,
  pr_state         TEXT NOT NULL DEFAULT 'unknown' CHECK (pr_state IN ('unknown','not_found','open','merged','closed')),
  checks_state     TEXT NOT NULL DEFAULT 'unknown' CHECK (checks_state IN ('unknown','none','pending','passing','failing')),
  detail           TEXT,
  checked_at       TEXT,
  state_changed_at TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
`;

// Migration #19 — per-workspace git PAT. A credential the board owns (set in the UI) for the
// workspace's git host, so rotating an expired token is an edit in the board rather than a
// hand-edit of the repo's embedded-in-origin-URL credential. Nullable: unset = fall back to the
// env vars (<BASE>_<WORKSPACE> then <BASE>) exactly as before. Write-only over the API — the
// value never leaves core (see toWorkspace, which exposes only a `hasPat` boolean). Consumed by
// the worker's git (dispatcher injects it as an http.extraheader), the submit-verify (mcp
// checkSubmission), and the watcher's REST — all via resolveGitAuth / getWorkspacePat.
export const MIGRATION_19_SQL = `
ALTER TABLE workspace ADD COLUMN pat TEXT;
`;

// Migration #20 — per-workspace agent system-prompt overrides. A JSON map { <agent-prompt-key>: text }
// layered over the global defaults (app_kv, key 'agent_prompts'); effective prompt = override ?? global
// ?? '' (see agentPrompts.ts). Nullable: existing workspaces inherit the globals and behave as today.
export const MIGRATION_20_SQL = `
ALTER TABLE workspace ADD COLUMN prompt_overrides TEXT;
`;

// Migration #21 — directed task dependencies. A row (task_id, depends_on_task_id) means the
// first task cannot be claimed until the second task is done. The graph and lifecycle rules are
// enforced by the core operation; the table itself provides endpoint integrity, uniqueness,
// self-link defense in depth, and automatic cleanup when either task is deleted.
export const MIGRATION_21_SQL = `
CREATE TABLE IF NOT EXISTS task_dependency (
  task_id            INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  depends_on_task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  created_at         TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);
CREATE INDEX IF NOT EXISTS idx_task_dependency_reverse ON task_dependency(depends_on_task_id);
`;

// Migration #23 — workspace.updated_at. The mutable workspace fields (repo_path, policy,
// verify_command, pat, prompt_overrides) left no timestamp trail, so getVersion() could not see
// workspace edits and open clients kept stale settings until an unrelated task mutation bumped
// the signal. Backfill = created_at, so the 1970-seeded default workspace stays out of the
// change signal until first edited.
export const MIGRATION_23_SQL = `
ALTER TABLE workspace ADD COLUMN updated_at TEXT;
UPDATE workspace SET updated_at = created_at;
`;

// Migration #24 — api_token.is_supervisor. The #45 agent-ops surface exposes recovery/delivery
// mutations (release-claim, delivery/*) and the workspace PAT read; a plain worker service token
// must not reach them (any worker could release another worker's claim). Supervisor tokens are
// minted explicitly (npm run token -- --supervisor). Richer role/scope modelling arrives with
// full role-based access control; this is the minimal capability bit the network boundary needs now.
export const MIGRATION_24_SQL = `
ALTER TABLE api_token ADD COLUMN is_supervisor INTEGER NOT NULL DEFAULT 0;
`;

// Migration #25 — durable retry budgets and attempt reservations. Budgets are scoped to a task
// operation (the supervisors use stage/submission-specific operation names), and generations are
// advanced only by an explicit operator restart or a new delivery episode. Reservations consume a
// slot atomically before a process is launched; the stable id makes later settlement idempotent.
export const MIGRATION_25_SQL = `
CREATE TABLE IF NOT EXISTS retry_budget (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  operation     TEXT NOT NULL,
  generation    INTEGER NOT NULL CHECK (generation > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  attempts_used INTEGER NOT NULL DEFAULT 0 CHECK (attempts_used >= 0),
  created_at    TEXT NOT NULL,
  reset_reason  TEXT,
  UNIQUE (task_id, operation, generation)
);
CREATE INDEX IF NOT EXISTS idx_retry_budget_current ON retry_budget(task_id, operation, generation DESC);
CREATE INDEX IF NOT EXISTS idx_retry_budget_task ON retry_budget(task_id, operation);
CREATE TABLE IF NOT EXISTS retry_attempt (
  id             TEXT PRIMARY KEY,
  budget_id      INTEGER NOT NULL REFERENCES retry_budget(id) ON DELETE CASCADE,
  attempt        INTEGER NOT NULL CHECK (attempt > 0),
  state          TEXT NOT NULL CHECK (state IN ('reserved','running','succeeded','failed','cancelled')),
  reserved_at    TEXT NOT NULL,
  settled_at     TEXT,
  terminal_reason TEXT,
  UNIQUE (budget_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_retry_attempt_budget ON retry_attempt(budget_id, attempt);
`;

// Migration #27 — per-workspace Azure DevOps work-item import settings (the ado-bridge backlog loop,
// moved into the watcher). A JSON AdoSyncSettings object (adoSync.ts); NULL = never configured.
export const MIGRATION_27_SQL = `
ALTER TABLE workspace ADD COLUMN ado_sync TEXT;
`;

// Migration #28 — durable execution ownership. A retry reservation describes budget accounting;
// this record describes the concrete worker/reviewer run that may mutate a task. Keeping the
// identity separate lets a replacement claim invalidate all late writes from an older process.
// (Slots #26/#27 went to main's intake widening and ADO import; see migrate.ts for the reconcile.)
export const MIGRATION_28_SQL = `
CREATE TABLE IF NOT EXISTS task_execution (
  id             TEXT PRIMARY KEY,
  task_id        INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  stage          TEXT NOT NULL CHECK (stage IN ('description','plan','implementation')),
  operation      TEXT NOT NULL,
  generation     INTEGER NOT NULL CHECK (generation > 0),
  attempt        INTEGER NOT NULL CHECK (attempt > 0),
  max_attempts   INTEGER NOT NULL CHECK (max_attempts > 0),
  owner          TEXT,
  state          TEXT NOT NULL CHECK (state IN ('reserved','running','succeeded','failed','cancelled')),
  reserved_at    TEXT NOT NULL,
  started_at     TEXT,
  heartbeat_at   TEXT,
  retry_after_at TEXT,
  terminal_reason TEXT,
  retry_id       TEXT REFERENCES retry_attempt(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_task_execution_current ON task_execution(task_id, id, state);
CREATE INDEX IF NOT EXISTS idx_task_execution_reserved ON task_execution(state, reserved_at);
`;

// Migration #30 — revision-bound submissions. Each submit_result records the revision it hands
// over: an implementation's pushed head SHA + diff base SHA (resolved at the git boundary), a doc
// stage's content hash. Reviews/visualizations/approvals then name the submission they concern;
// last_* hold the latest observation of the branch head (git at approve time, the provider's PR
// head while delivering) so a later push reads as stale instead of inheriting a green review.
// Observations are ordered by board-issued read tickets: every reader (the board's git refresh,
// the watcher's provider poll) takes the next read_ticket_seq before it reads, and an answer is
// recorded only when its ticket is above last_recorded_ticket, so the reader that started last
// wins whatever the readers' clocks say.
// The rows outlive the worktree and the branch, so the reviewed snapshot stays reproducible.
// (ALTERs for task_visualization/task_delivery run guarded in migrate.ts.)
export const MIGRATION_30_SQL = `
CREATE TABLE IF NOT EXISTS task_submission (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id                 INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  stage                   TEXT NOT NULL CHECK (stage IN ('description','plan','implementation')),
  execution_id            TEXT,
  branch                  TEXT,
  head_sha                TEXT,
  base_sha                TEXT,
  content_hash            TEXT,
  revision_source         TEXT NOT NULL CHECK (revision_source IN ('origin','local','content','unknown')),
  observed_at             TEXT NOT NULL,
  created_at              TEXT NOT NULL,
  last_head_sha           TEXT,
  last_observed_at        TEXT,
  last_observation_source TEXT CHECK (last_observation_source IS NULL OR last_observation_source IN ('submit','git','provider')),
  last_observation_error  TEXT,
  read_ticket_seq         INTEGER NOT NULL DEFAULT 0,
  last_recorded_ticket    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_task_submission_task ON task_submission(task_id, id);
`;

// Workspace repository profile (AF-151) — the delivery profile the watcher/PR handoff will honour.
// One ADD COLUMN per field, each applied only when absent (migrate.ts), so the migration is a
// no-op on a DB that already received some/all of them from a re-slotted or diverged build. Kept
// slot-independent (not MIGRATION_N_SQL): pre-merge AF-151 builds shipped it at #29.
// All three are nullable: NULL = not configured = today's behaviour (detected default branch,
// ciMode 'legacy'), which is also how every existing row reads after the upgrade.
export const WORKSPACE_PROFILE_COLUMNS: ReadonlyArray<readonly [column: string, ddl: string]> = [
  ['base_branch', 'ALTER TABLE workspace ADD COLUMN base_branch TEXT'],
  ['required_checks', 'ALTER TABLE workspace ADD COLUMN required_checks TEXT'], // JSON string[]
  ['ci_mode', "ALTER TABLE workspace ADD COLUMN ci_mode TEXT CHECK (ci_mode IS NULL OR ci_mode IN ('legacy','required','none'))"],
];

// Applied at slot #32. Earlier AF-147 builds used slots #26–#29 for this schema;
// the migration replays missing main-line changes for those databases.
export const ATTENTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS attention_occurrence (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key      TEXT NOT NULL UNIQUE,
  state_key      TEXT,
  event_type     TEXT NOT NULL CHECK (event_type IN ('in_review','failed','skip_listed','supervisor_down','queue_empty')),
  reason         TEXT NOT NULL CHECK (reason IN ('blocked','review_ready','attempts_exhausted','setup_needed','supervisor_unavailable','delivery_stalled','delivery_wait','failed','queue_empty')),
  target         TEXT NOT NULL,
  task_key       TEXT,
  text           TEXT NOT NULL,
  first_seen_at  TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  resolved_at    TEXT,
  snoozed_until  TEXT
);
CREATE INDEX IF NOT EXISTS idx_attention_open_state ON attention_occurrence(state_key, resolved_at);
CREATE INDEX IF NOT EXISTS idx_attention_task ON attention_occurrence(task_key, resolved_at);
CREATE TABLE IF NOT EXISTS notification_outbox (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  occurrence_id  INTEGER NOT NULL REFERENCES attention_occurrence(id) ON DELETE CASCADE,
  destination    TEXT NOT NULL,
  text           TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('pending','failed','succeeded','permanently_failed')),
  attempts       INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts   INTEGER NOT NULL CHECK (max_attempts > 0),
  next_attempt_at TEXT NOT NULL,
  last_error     TEXT,
  sent_at        TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (occurrence_id, destination)
);
CREATE INDEX IF NOT EXISTS idx_notification_ready ON notification_outbox(state, next_attempt_at);
`;

// Migration #33 — runner verification records. One row per verify-command run a runner captured
// for a task execution (exit status, the branch head and worktree cleanliness before/after, the
// captured log). submission_id and valid_for_revision stay NULL until the record is bound to the
// revision handed over at submit; valid_for_revision is then 1 only when the run proves that commit.
export const MIGRATION_33_SQL = `
CREATE TABLE IF NOT EXISTS task_verification (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id            INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  execution_id       TEXT NOT NULL REFERENCES task_execution(id) ON DELETE CASCADE,
  command            TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('passed','failed','errored','timed_out')),
  exit_code          INTEGER,
  head_before        TEXT,
  head_after         TEXT,
  clean_before       INTEGER CHECK (clean_before IS NULL OR clean_before IN (0,1)),
  clean_after        INTEGER CHECK (clean_after IS NULL OR clean_after IN (0,1)),
  log                TEXT NOT NULL,
  truncated          INTEGER NOT NULL CHECK (truncated IN (0,1)),
  started_at         TEXT NOT NULL,
  finished_at        TEXT NOT NULL,
  submission_id      INTEGER REFERENCES task_submission(id) ON DELETE SET NULL,
  valid_for_revision INTEGER CHECK (valid_for_revision IS NULL OR valid_for_revision IN (0,1))
);
CREATE INDEX IF NOT EXISTS idx_task_verification_execution ON task_verification(task_id, execution_id, id);
`;

// Migration #34 — per-workspace switch for the watcher opening delivery PRs (AF-187).
// NULL = follow the watcher config's createPullRequests; 0/1 = off/on for this workspace.
export const MIGRATION_34_SQL = `
ALTER TABLE workspace ADD COLUMN create_pull_requests INTEGER CHECK (create_pull_requests IS NULL OR create_pull_requests IN (0,1));
`;

// Migration #35 — task_metric.cost_estimated: 1 when the cost was filled in after the fact from the
// board's price table (estimatePastCosts) rather than reported with the usage. Guarded in migrate.ts.
export const MIGRATION_35_SQL = `
ALTER TABLE task_metric ADD COLUMN cost_estimated INTEGER NOT NULL DEFAULT 0 CHECK (cost_estimated IN (0,1));
`;

// Migration #36 — task_metric.role: which supervisor session reported the usage (dispatcher worker,
// reviewer review / visualization / PR-feedback evaluation). NULL = unattributed, which is every row
// recorded before this migration — nothing reliable to backfill from. Guarded in migrate.ts.
export const MIGRATION_36_SQL = `
ALTER TABLE task_metric ADD COLUMN role TEXT CHECK (role IS NULL OR role IN ('worker','review','visualization','feedback'));
`;

// Migration #37 — indexes for getVersion()'s MAX() reads. It runs once per second per open board
// tab; without an index led by the column SQLite reads the whole table (task_metric gains a row per
// API request — ~90 ms per call at 300k rows, ~0.2 ms with these).
export const MIGRATION_37_SQL = `
CREATE INDEX IF NOT EXISTS idx_metric_created ON task_metric(created_at);
CREATE INDEX IF NOT EXISTS idx_attention_first_seen ON attention_occurrence(first_seen_at);
CREATE INDEX IF NOT EXISTS idx_attention_resolved ON attention_occurrence(resolved_at);
CREATE INDEX IF NOT EXISTS idx_outbox_updated ON notification_outbox(updated_at);
`;

// Migration #38 — where things run. `host` is the machine a supervisor (heartbeat) or a worker
// session (claim) reports it runs on, now that supervisors can run on other machines in board
// mode. Display-only and sanitized on write (src/host.ts); NULL = not reported (every row before
// this migration, or an older supervisor/worker). Both tables stay outside getVersion(). Guarded in
// migrate.ts so a branch that reorders slots on merge stays safe.
export const MIGRATION_38_SUPERVISOR_HOST_SQL = `ALTER TABLE supervisor_heartbeat ADD COLUMN host TEXT;`;
export const MIGRATION_38_SESSION_HOST_SQL = `ALTER TABLE agent_session ADD COLUMN host TEXT;`;

// Migration #39 — indexes for batched/per-task lookups and getVersion()'s MAX(updated_at) on
// task_visualization: agent_session(task_id, started_at, id) backs stage attribution in analytics
// and tokenBreakdownFor; task_visualization(updated_at) backs getVersion()'s MAX shortcut;
// task_submission(task_id, stage, id) backs latestSubmissionFor and batched submission lookups.
export const MIGRATION_39_SQL = `
CREATE INDEX IF NOT EXISTS idx_agent_session_task ON agent_session(task_id, started_at, id);
CREATE INDEX IF NOT EXISTS idx_task_visualization_updated ON task_visualization(updated_at);
CREATE INDEX IF NOT EXISTS idx_task_submission_task_stage ON task_submission(task_id, stage, id);
`;

// Migration #40 — delegate tokens. api_token.delegate (0/1) marks a user-bound token an
// agent uses on that user's behalf; activity.actor_delegate records the delegate's label on each
// row such a token writes (NULL for everything else, including every row before this migration).
// The delegate invariant (user-bound, never service/supervisor) is enforced in createApiToken.
// Guarded in migrate.ts.
export const MIGRATION_40_TOKEN_SQL = `
ALTER TABLE api_token ADD COLUMN delegate INTEGER NOT NULL DEFAULT 0 CHECK (delegate IN (0,1));
`;
export const MIGRATION_40_ACTIVITY_SQL = `
ALTER TABLE activity ADD COLUMN actor_delegate TEXT;
`;

// Migration #41 — non-technical stakeholder summary submitted alongside implementation results
// for Azure DevOps work-item write-back (and editable before approval/closing). Guarded in migrate.ts.
export const MIGRATION_41_SQL = `
ALTER TABLE task ADD COLUMN stakeholder_summary TEXT;
`;

// Migration #42 — per-workspace switch for publishing passing runner verifications as git-host
// commit statuses (`agentfactory/local-ci`) before PR creation so PR CI can take the fast path.
// NULL / 0 = off (default); 1 = on. Guarded in migrate.ts.
export const MIGRATION_42_SQL = `
ALTER TABLE workspace ADD COLUMN publish_verification_status INTEGER CHECK (publish_verification_status IS NULL OR publish_verification_status IN (0,1));
`;

// Migration #43 — worker host: the machine whose dispatcher may run a task's workers. The task's
// own value overrides its workspace default; NULL = any host. Guarded in migrate.ts.
export const MIGRATION_43_TASK_SQL = `
ALTER TABLE task ADD COLUMN target_host TEXT;
`;
export const MIGRATION_43_WORKSPACE_SQL = `
ALTER TABLE workspace ADD COLUMN target_host TEXT;
`;

// Migration #44 — bind each live agent_session to the execution that opened it, so exit cleanup
// ends only its own session. NULL for rows created before this migration. Guarded in migrate.ts.
export const MIGRATION_44_SQL = `
ALTER TABLE agent_session ADD COLUMN execution_id TEXT;
`;

// Migration #45 — whether a failed verify run fails on the task's base commit too. base_sha,
// base_install_command and base_setup (JSON) name what a base run tests; base_outcome is NULL until known, base_log is the
// end of its output. The index serves the reuse of a known result. Guarded in migrate.ts.
export const MIGRATION_45_SQL = `
ALTER TABLE workspace ADD COLUMN base_install_command TEXT;
ALTER TABLE task_verification ADD COLUMN base_sha TEXT;
ALTER TABLE task_verification ADD COLUMN base_install_command TEXT;
ALTER TABLE task_verification ADD COLUMN base_setup TEXT;
ALTER TABLE task_verification ADD COLUMN base_outcome TEXT CHECK (base_outcome IS NULL OR base_outcome IN ('failed','passed','not_run'));
ALTER TABLE task_verification ADD COLUMN base_reason TEXT;
ALTER TABLE task_verification ADD COLUMN base_exit_code INTEGER;
ALTER TABLE task_verification ADD COLUMN base_log TEXT;
CREATE INDEX idx_task_verification_base ON task_verification(base_sha, command) WHERE base_outcome IS NOT NULL;
`;

// Migration #47 — the draft pull request the watcher opens while an implementation is in review:
// the per-workspace switch (NULL / 0 = off; guarded in migrate.ts) and one row per task that got one
// (ops/earlyPr.ts). Deliberately not read by getVersion(): nothing on the board shows it.
export const MIGRATION_47_WORKSPACE_SQL = `
ALTER TABLE workspace ADD COLUMN draft_at_review INTEGER CHECK (draft_at_review IS NULL OR draft_at_review IN (0,1));
`;
export const MIGRATION_47_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS task_early_pr (
  task_id       INTEGER PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  mark          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('opening','open','closed','left')),
  submission_id INTEGER NOT NULL,
  pr_id         TEXT,
  pr_url        TEXT,
  updated_at    TEXT NOT NULL
);
`;

// Migration #48 — effective model profile (and any quota switch) recorded with each execution.
// Guarded in migrate.ts.
export const MIGRATION_48_SQL = `
ALTER TABLE task_execution ADD COLUMN model_profile TEXT;
`;

// Migration #49 — pre-approval CI checks per submission (ops/submissionChecks.ts). Own ticket
// counter; changed_at moves only when visible state or checks change and feeds getVersion().
export const MIGRATION_49_SQL = `
CREATE TABLE IF NOT EXISTS submission_checks (
  submission_id        INTEGER PRIMARY KEY REFERENCES task_submission(id) ON DELETE CASCADE,
  commit_sha           TEXT,
  state                TEXT NOT NULL DEFAULT 'not_run' CHECK (state IN ('not_run','running','passed','failed','unreadable')),
  suites_complete      INTEGER NOT NULL DEFAULT 0 CHECK (suites_complete IN (0,1)),
  checks               TEXT NOT NULL DEFAULT '[]',
  error                TEXT,
  ticket_seq           INTEGER NOT NULL DEFAULT 0,
  last_recorded_ticket INTEGER NOT NULL DEFAULT 0,
  checked_at           TEXT,
  changed_at           TEXT
);
CREATE INDEX IF NOT EXISTS idx_submission_checks_changed ON submission_checks(changed_at);
`;

// Migration #50 — bounded quota-stop credits per budget generation (base max_attempts stays immutable).
export const MIGRATION_50_SQL = `
ALTER TABLE retry_budget ADD COLUMN quota_refunds INTEGER NOT NULL DEFAULT 0 CHECK (quota_refunds >= 0 AND quota_refunds <= 3);
`;

// Migration #51 — keep the engine and real session id of every worker run on task_execution.
export const MIGRATION_51_ENGINE_SQL = `ALTER TABLE task_execution ADD COLUMN engine TEXT;`;
export const MIGRATION_51_SESSION_ID_SQL = `ALTER TABLE task_execution ADD COLUMN session_id TEXT;`;

// Migration #52 — whether the named checks passed on the merge commit (postMerge.ts): the workspace
// switch (NULL / 0 = off) and one JSON record per merged delivery that was completed while it was on.
export const MIGRATION_52_WORKSPACE_SQL = `ALTER TABLE workspace ADD COLUMN verify_merge INTEGER CHECK (verify_merge IS NULL OR verify_merge IN (0,1));`;
export const MIGRATION_52_DELIVERY_SQL = `ALTER TABLE task_delivery ADD COLUMN post_merge TEXT;`;
