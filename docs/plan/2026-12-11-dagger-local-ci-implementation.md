# Dagger Local CI and Thin PR Validation — Implementation Plan

**Design doc:** `docs/spec/2026-12-11-dagger-local-ci-design.md`

## Context

Implement first-class Dagger local CI support across AgentFactory (`core`, `mcp`, `watcher`, `web`) and adopt it in the `AgentFactory` repository itself (`dagger.json` + `.dagger/` TypeScript module + thin `.github/workflows/ci.yml` verified-commit fast path + updated skills/docs).

Decisions locked with the user:
- **Scope:** Both AgentFactory platform support and adoption for this repository.
- **Invocation:** Dagger CLI + TypeScript Dagger Module (`dagger.json` + `.dagger/`, invoked via `dagger --progress=plain call ci`).
- **Thin PR validation:** Verified-commit fast path — `watcher` publishes `agentfactory/local-ci` commit status for proven runner verifications before opening the PR; `.github/workflows/ci.yml` takes a ~5–10s fast path for verified same-repo PR heads (unless CI/Dagger files changed) and falls back to full Dagger CI on unverified/human/fork PRs and every `push` to `main`.

## Implementation Steps

### 1. Core schema, types, validation, and Dagger helpers (`packages/core`)

- **`packages/core/src/schema.ts` & `packages/core/src/migrate.ts`**:
  - Append `MIGRATION_42_SQL`: `ALTER TABLE workspace ADD COLUMN publish_verification_status INTEGER CHECK (publish_verification_status IS NULL OR publish_verification_status IN (0,1));`.
  - Append migration #42 in `MIGRATIONS` guarded with `PRAGMA table_info('workspace')` (same pattern as #34).
- **`packages/core/src/dagger.ts`** (new, re-exported from `packages/core/src/index.ts`):
  - `LOCAL_CI_STATUS_CONTEXT = 'agentfactory/local-ci'`.
  - `isDaggerCommand(command: string | null | undefined): boolean` — parses leading executable token (matching `firstToken` rules), returns true for `dagger` or `dagger.exe` (with or without path prefix).
  - `findProvenVerification(detail: Pick<TaskDetail, 'evidence'>, headSha: string | null | undefined): EvidenceItem | null` — finds the newest `evidence` item with `source === 'runner'`, `state === 'passed'`, and matching `headSha` (case-insensitive).
- **`packages/core/src/types.ts`, `packages/core/src/validate.ts`, `packages/core/src/repo/workspaces.ts`**:
  - Add `publishVerificationStatus: boolean | null` to `Workspace` and `publishVerificationStatus?: boolean | null | undefined` to `UpdateWorkspaceInput` and `updateWorkspaceSchema`.
  - Wire `publish_verification_status` through `WorkspaceRow`, `toWorkspace`, `insertWorkspace`, and `updateWorkspaceFields`.
- **`packages/core/src/diagnoseWorkspace.ts`**:
  - Add `'dagger'` to `DiagnosticId`, `LABELS` (`'Dagger local CI'`), and the ordered `ids` list (after `'verify_command'`).
  - Applicable when `isDaggerCommand(ws.verifyCommand)` OR `repoOk && probes.fileExists(pathApi.join(repoPath, 'dagger.json'))`.
  - Probe `dagger version`, then container runtime (`docker info --format {{.ServerVersion}}`, fallback `podman info --format {{.Version.Version}}` when `docker` is missing) unless `_EXPERIMENTAL_DAGGER_RUNNER_HOST` is set, and check `<repoPath>/dagger.json`.
  - Report actionable `failed` reasons or `ok` with version details (plus a hint if `dagger.json` exists while `verifyCommand` is unset).

### 2. MCP runner verification ergonomics & protocol (`packages/mcp`)

- **`packages/mcp/src/tools/taskGit.ts`**:
  - In `action === 'verify'`: when `isDaggerCommand(command)`, add non-interactive defaults to `verifyEnv` (`NO_COLOR: '1'`, `DAGGER_NO_NAG: '1'`, `DO_NOT_TRACK: '1'`) only if unset.
  - In `verifySecrets(...)`: also redact `DAGGER_CLOUD_TOKEN` if present in `env` (without stripping it from `verifyEnv`, so optional Dagger Cloud users keep traces while logs stay secret-free).
- **`packages/mcp/src/protocol.ts`**:
  - When `verify` is set and `isDaggerCommand(verify)`, enrich `verifyStep` copy so the worker knows `task_git verify` executes the containerized Dagger CI pipeline (fast local unit tests for TDD, then commit and run `task_git verify` as the full Linux CI gate before pushing). Keep `PROTOCOL_VERSION = 12`.

### 3. Watcher commit-status attestation (`packages/watcher`)

- **`packages/watcher/src/providers/types.ts`**:
  - Add `CommitStatusInput` and optional `publishCommitStatus?(remote, headSha, status): Promise<void>` on `DeliveryProviderApi`.
- **`packages/watcher/src/providers/github.ts`**:
  - Implement `publishCommitStatus`: `POST ${repo}/statuses/${encodeURIComponent(headSha)}` with `{ state: 'success', context, description: description.slice(0, 140), ...(targetUrl ? { target_url: targetUrl } : {}) }`, guarded with `'Commit statuses: write (needed to publish local CI attestation)'`.
  - Update `combineChecks(runs, statuses)` to filter out `s.context === LOCAL_CI_STATUS_CONTEXT` so self-published local CI status never satisfies `legacy` mode on its own before Actions runs. Keep it in `observedChecks`.
- **`packages/watcher/src/providers/azdo.ts`**:
  - Implement `publishCommitStatus`: split `context` (`genre/name`), `POST ${repoBase}/commits/${encodeURIComponent(headSha)}/statuses?api-version=${apiVersion}` with `{ state: 'succeeded', description: description.slice(0, 140), context: { genre, name }, ...(targetUrl ? { targetUrl } : {}) }`.
  - Update `combineAdoStatuses` to ignore statuses matching `genre === 'agentfactory' && name === 'local-ci'` in `legacy` mode while keeping them in `observedAdoStatuses`.
- **`packages/watcher/src/watcher.ts`**:
  - Add `publishedStatuses = new Set<string>()` keyed by `${workspace}\0${headSha}`.
  - Add `private async maybePublishVerificationStatus(...)`:
    - Runs in `checkTask` for `detail.status === 'delivering'` **before** `openPr(...)` (and also for already-open PRs matching `approvedHeadSha`).
    - Requires `profile?.publishVerificationStatus === true`, valid `FULL_SHA` `delivery.approvedHeadSha`, `detail.submission?.id === delivery.submissionId`, `(!pr?.headSha || pr.headSha.toLowerCase() === delivery.approvedHeadSha.toLowerCase())`, and `findProvenVerification(detail, delivery.approvedHeadSha) !== null`.
    - Skips if already in `publishedStatuses` or already present as passing in `result.observed`.
    - On 401/403 `ProviderHttpError`: `warnOnce` with exact scope hint; never blocks `openPr` or bounces the delivery. On transient errors: log warning, leave out of `publishedStatuses` so next tick can retry.

### 4. Web UI workspace settings (`packages/web`)

- **`packages/web/client/src/types.ts` & `packages/web/client/src/api.ts`**:
  - Add `publishVerificationStatus: boolean | null` to `Workspace` and `updateWorkspace` body, and `'dagger'` to `DiagnosticId`.
- **`packages/web/client/src/components/RepoProfileSection.tsx`**:
  - Add a **Publish local CI status** select (`Off` / `On`) to `ProfileDraft`, `toProfileDraft`, `normalizeProfileDraft`, and `profilePatch` with brief helper text naming `agentfactory/local-ci` and required token scope (`Commit statuses: write`).
- **`packages/web/client/src/components/WorkspacesModal.tsx`**:
  - Update Verify command placeholder to `e.g. dagger --progress=plain call ci or npm test && npm run build`.

### 5. `AgentFactory` repository Dagger module & thin CI

- **Prerequisite (local workstation):** Install Dagger CLI (`winget install Dagger.Cli` or official Windows installer) and confirm `dagger version` + `docker info` succeed.
- **Initialize Dagger module at repo root:**
  - Run `dagger init --sdk=typescript --name=agentfactory --source=.dagger` (generates `dagger.json` and `.dagger/`).
  - Implement `.dagger/src/index.ts` with `@object() export class Agentfactory`:
    - Shared `@argument({ defaultPath: ".", ignore: [...] })` excluding `.git`, `.worktrees`, `.claude/worktrees`, `node_modules`, `**/node_modules`, `.npm-cache`, `**/dist`, `**/*.tsbuildinfo`, `*.db*`, `db-backup`, `logs`, `e2e`, `demo`, `tmp-*`, `.env*`, `.dagger`.
    - `base(source)`: `node:26-bookworm-slim` + `dag.cacheVolume("agentfactory-npm-cache")` at `/root/.npm` + manifest-first `npm ci --no-audit --no-fund` + source overlay.
    - `@func() build(source)`, `@func() test(source)`, `@func() ci(source)`.
  - Verify `dagger --progress=plain call ci` passes in a clean worktree and leaves `git status --porcelain` completely empty.
- **Update `.github/workflows/ci.yml`**:
  - Single job `build-and-test` with permissions `contents: read`, `statuses: read`, `pull-requests: read`.
  - Step `attest` (`actions/github-script@v7`): on same-repo `pull_request`, check changed files for `.dagger/`, `dagger.json`, `.github/workflows/` (if touched → force full CI); otherwise check `getCombinedStatusForRef` on `pull_request.head.sha` for `agentfactory/local-ci === 'success'`.
  - Fast path (`verified == 'true'`): write `$GITHUB_STEP_SUMMARY` confirmation and finish green (~5–10s).
  - Full path (`verified != 'true'` — `push` to `main`, human/unverified PRs, fork PRs, CI-file edits): `actions/checkout@v4` + `dagger/dagger-for-github@v8` (`verb: call`, `args: ci`, `dagger-flags: "--progress=plain"`).

### 6. Agent skills & documentation

- Update `.agents/skills/source-command-work-task/SKILL.md` and `.claude/commands/work-task.md` to mention Dagger local CI via `task_git verify`.
- Update `CLAUDE.md` (Commands + Architecture watcher/verify notes) with `dagger --progress=plain call ci`, `publishVerificationStatus`, and GitHub PAT `Commit statuses: write` scope.

## Tests (RED first)

- **`packages/core/test/dagger.test.ts`** (new):
  - `isDaggerCommand` handles `dagger call ci`, `dagger --progress=plain call ci`, quoted Windows paths (`"C:\Program Files\Dagger\dagger.exe" call ci`), non-dagger commands (`npm test`), and null/empty.
  - `findProvenVerification` matches only `source === 'runner' && state === 'passed'` on exact `headSha` (case-insensitive); ignores `reported`, `provider`, `stale`, `failed`, and mismatched SHAs.
- **`packages/core/test/migrations.test.ts` & `workspaces.test.ts`**:
  - Migration #42 adds `publish_verification_status` idempotently; `updateWorkspace` persists `true`/`false`/`null`.
- **`packages/core/test/diagnoseWorkspace.test.ts`**:
  - `dagger` check returns `not_applicable` when neither `dagger.json` nor `dagger` verifyCommand is present.
  - Returns `ok` when `dagger` + `docker` + `dagger.json` are healthy; returns `ok` with setup hint when `dagger.json` exists and `verifyCommand` is unset.
  - Returns `failed` when `dagger` is missing, when Docker daemon is unreachable (and `_EXPERIMENTAL_DAGGER_RUNNER_HOST` unset), or when `verifyCommand` uses `dagger` without `dagger.json`.
  - Skips Docker probe when `_EXPERIMENTAL_DAGGER_RUNNER_HOST` is set.
- **`packages/mcp/test/taskGit.test.ts` & `protocol.test.ts`**:
  - `task_git verify` injects `NO_COLOR`/`DAGGER_NO_NAG`/`DO_NOT_TRACK` for Dagger commands and redacts `DAGGER_CLOUD_TOKEN` from logs.
  - `buildProtocol` includes Dagger containerized CI guidance when `verifyCommand` invokes `dagger`.
- **`packages/watcher/test/github.test.ts` & `azdo.test.ts`**:
  - `publishCommitStatus` sends the exact REST payload and handles 401/403 scope errors cleanly.
  - `combineChecks` / `combineAdoStatuses` ignore `agentfactory/local-ci` in `legacy` mode (preventing premature auto-merge), while `observedChecks` / `observedAdoStatuses` retain it for `required` mode and deduplication.
- **`packages/watcher/test/watcher.test.ts`**:
  - Publishes `agentfactory/local-ci` **before** `openPullRequest` when `publishVerificationStatus` is enabled and `detail.evidence` has a proven runner run on `approvedHeadSha`.
  - Does **not** publish when setting is off, when only `reported` verification exists, when verification is stale/failed, when `headSha` mismatches `approvedHeadSha`, or when `pr.headSha` moved.
  - Publishes at most once per `(workspace, headSha)` across ticks; skips when `observed` already has passing `agentfactory/local-ci`.
  - On 403 missing scope: warns once and still opens the PR without bouncing or crashing.
- **`packages/web/test/client/`**:
  - `RepoProfileSection` renders and patches `publishVerificationStatus` cleanly; `WorkspacesModal` saves it.
  - Visual screenshot verification of the updated Workspaces modal (`RepoProfileSection` with the new field + `Diagnose` showing the `Dagger local CI` row).

## Verification

1. Full monorepo build & test locally: `npm run build && npm test`.
2. Dagger CI locally from a clean git worktree: `dagger --progress=plain call ci` passes and `git status --porcelain` remains empty before & after.
3. Workspace setup on this board: configure `agentfactory` workspace `verifyCommand = "dagger --progress=plain call ci"`, `publishVerificationStatus = true`, click **Diagnose** to confirm `Dagger local CI ✓`, and verify PAT has `Commit statuses: Read and write`.
4. Live end-to-end check:
   - Run an agent task → `task_git verify` runs Dagger → `submit_result` records `valid_for_revision = 1` → approve → `watcher` posts `agentfactory/local-ci = success` before opening PR → GitHub Actions `build-and-test` completes on the ~5–10s fast path → `watcher` merges → `push` to `main` runs full Dagger CI and `postMergeChecks` verifies it green.
   - Verify fallback: open or push a commit without `agentfactory/local-ci` (or touching `.dagger/`) and confirm `build-and-test` runs full Dagger CI.
