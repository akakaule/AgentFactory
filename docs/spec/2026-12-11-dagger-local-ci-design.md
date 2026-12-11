# Dagger Local CI and Thin PR Validation

**Status:** built 2026-12-11.
**Builds on:** `task_verification` (migration #33, runner verification via `task_git verify`), revision-bound submissions (migration #30), workspace repository profile & diagnostics (AF-151), and watcher delivery + post-merge checks (`packages/watcher`).

## Why

Today, agents verify work with host-local commands (`npm run build && npm test` on Windows) inside task worktrees, while GitHub Actions runs the full build and test suite again on `ubuntu-latest` for every PR. That creates two problems:

1. **Late environment drift** — OS/filesystem differences (Windows case-insensitivity, stray host state, missing clean `npm ci` checks, Linux-only native/bundler behaviour) only surface *after* human review and PR creation, bouncing tasks back through `watcher` and burning a full agent retry cycle.
2. **Duplicate PR CI work** — Every approved agent PR waits for a cold cloud runner to repeat the exact build and test suite the trusted local runner already proved on the exact submitted commit.

By running a containerized **[Dagger](https://dagger.io/)** CI pipeline locally during `task_git verify` and attesting proven commits to the git host via `watcher`, agents run identical Linux container CI *before* submitting for review, and PR validation on the git host can take a fast, thin attestation path while preserving full CI for unverified/human/fork PRs, CI-file edits, and every push to `main`.

## Goals

- **First-class Dagger support in AgentFactory** — any workspace with a Dagger module (`dagger.json`) works smoothly with `task_git verify`, workspace diagnostics, MCP worker protocol, and commit-status attestation (GitHub and Azure DevOps).
- **Verified-commit fast path** — `watcher` publishes an `agentfactory/local-ci` commit status on `approvedHeadSha` *only* when a trusted server-side `task_git verify` run proved that exact commit cleanly, before opening the PR.
- **Thin PR validation without weakening `main`** — PR workflows skip redundant heavy build/test steps when a same-repo PR head carries a passing `agentfactory/local-ci` status and did not modify CI/Dagger definitions; unverified commits, fork PRs, CI-definition edits, and all `push`es to `main` still run full CI.
- **Dogfood in `AgentFactory`** — add a TypeScript Dagger module (`dagger.json` + `.dagger/`) for this repo, update `.github/workflows/ci.yml` to the thin verified-commit fast path (using the same Dagger module on fallback and `main`), and update worker skills/docs.

## Non-goals

- Requiring Dagger Cloud or an external remote cache service (works 100% locally with Docker Desktop / local Docker engine; Dagger Cloud remains optional).
- Replacing fast inner-loop TDD (`npx vitest run <file>`) — agents keep fast local unit test loops while coding and run Dagger CI as the pre-push verification gate.
- Allowing self-reported agent `verify:` comments to publish git-host statuses — only server-captured `task_verification` rows with `valid_for_revision = 1` qualify.
- Introducing a new MCP `PROTOCOL_VERSION` — all protocol guidance rides existing `setup`/`finish` string arrays with zero breaking changes.

## Architecture Overview

```mermaid
flowchart LR
  W["Worker Agent"] -->|"1. TDD + commit"| TG["MCP task_git verify"]
  TG -->|"2. dagger --progress=plain call ci"| D["Local Dagger Engine (Linux Node 26)"]
  D -->|"pass + clean worktree + exact HEAD"| DB["Board DB (task_verification valid_for_revision=1)"]
  W -->|"3. push + submit_result"| DB
  H["Human / Auto-approve"] -->|"4. approve submissionId + headSha"| DB
  WA["Watcher"] -->|"5. POST commit status agentfactory/local-ci=success"| GH["GitHub / Azure DevOps"]
  WA -->|"6. open PR"| GH
  GH -->|"7. PR workflow checks status + changed files"| FAST{"Verified same-repo commit & no CI edits?"}
  FAST -->|"yes"| THIN["Thin PR pass (~5–10s)"]
  FAST -->|"no (human / fork / CI edit / push main)"| FULL["Full Dagger CI"]
  THIN -->|"PR checks green"| WA
  WA -->|"8. merge approvedHeadSha"| GH
  GH -->|"9. push main → full CI"| PM["Watcher postMergeChecks"]
```

## Detailed Design

### 1. First-class Dagger Support in AgentFactory

#### 1.1 Workspace setting: `publishVerificationStatus` (migration #42)

Add one nullable boolean column to `workspace`:

- `publish_verification_status INTEGER CHECK (publish_verification_status IS NULL OR publish_verification_status IN (0,1))` (migration #42, `PRAGMA table_info` guarded like #34).
- Public `Workspace` field: `publishVerificationStatus: boolean | null` (`null` / `false` = off by default; `true` = watcher publishes `agentfactory/local-ci` for proven approved commits).
- Editable via `PATCH /api/workspaces/:name` (human-only) and `RepoProfileSection.tsx` ("Publish local CI status": Off / On).
- Defaulting to off preserves backwards compatibility for existing workspaces whose PATs may not yet have `Commit statuses: write` (GitHub) or `Code (Status)` (Azure DevOps).

#### 1.2 Shared Dagger helpers & status context (`packages/core/src/dagger.ts`)

Create a small pure module in `core` exported to `mcp`, `watcher`, and `web`:

- `LOCAL_CI_STATUS_CONTEXT = 'agentfactory/local-ci'` (GitHub `context`; Azure DevOps `{ genre: 'agentfactory', name: 'local-ci' }`).
- `isDaggerCommand(command: string | null | undefined): boolean` — checks whether the command's leading executable is `dagger` or `dagger.exe` (honouring quotes and path prefixes).
- `findProvenVerification(detail: Pick<TaskDetail, 'evidence'>, headSha: string | null | undefined): EvidenceItem | null` — returns the newest `evidence` entry with `source === 'runner'`, `state === 'passed'`, and `headSha` matching `headSha` (case-insensitive). Because `verificationEvidence` only marks a runner entry `passed` when bound to the current submission with `validForRevision === true`, this single check guarantees:
  1. Executed by the trusted server-side `task_git verify` broker (never an agent's self-reported `verify:` text).
  2. Exited 0 on a clean worktree (`cleanBefore === true && cleanAfter === true`).
  3. `headBefore === headAfter === approvedHeadSha` (HEAD did not move during or after verification).

#### 1.3 Runner verification ergonomics (`packages/mcp/src/verify.ts`, `packages/mcp/src/tools/taskGit.ts`)

- When `isDaggerCommand(command)` is true:
  - Inject non-interactive/clean-log env defaults into `verifyEnv` (without overriding explicit operator exports): `NO_COLOR=1`, `DAGGER_NO_NAG=1`, `DO_NOT_TRACK=1`.
  - Keep container-runtime env vars (`DOCKER_HOST`, `DOCKER_CONTEXT`, `_EXPERIMENTAL_DAGGER_RUNNER_HOST`, `PATH`, `HOME`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`) intact — `sanitizeVerifyEnv` already uses a targeted secret deny-list.
  - Add `DAGGER_CLOUD_TOKEN` (if set in env) to `verifySecrets` redaction so a Dagger Cloud token can never leak into stored `task_verification.log` while still allowing optional Dagger Cloud traces if the operator configured one.
- Note on `--progress=plain`: recommended directly in `verifyCommand` (e.g., `dagger --progress=plain call ci`) so logs are linear, readable, and fit well inside `VERIFY_LOG_MAX_BYTES` (256 KB).

#### 1.4 MCP protocol guidance (`packages/mcp/src/protocol.ts`)

No protocol version bump required. When `verify` is set and `isDaggerCommand(verify)` is true:

- In `verifyStep` (both managed-git and unmanaged-git variants), clarify that verification runs a containerized Dagger CI pipeline from the committed worktree state — workers should use fast local targeted tests during TDD, then commit cleanly and run `task_git verify` (Dagger) as the full Linux CI gate before pushing.
- Keep `protocol.setup`'s worktree install note intact so workers can still run fast targeted unit tests locally before invoking Dagger.

#### 1.5 Workspace diagnostics (`packages/core/src/diagnoseWorkspace.ts`)

Extend `DiagnosticId` with `'dagger'` (between `'verify_command'` and `'pat'`):

- **Applies when:** `isDaggerCommand(ws.verifyCommand)` OR `<repoPath>/dagger.json` exists (`probes.fileExists(pathApi.join(repoPath, 'dagger.json'))`).
- **Otherwise:** `status: 'not_applicable'`, reason: `'no dagger.json and verify command does not use dagger'`.
- **When applicable:**
  1. Check `dagger version` via `probes.exec('dagger', ['version'])`. Missing/failing → `failed` with install hint (`dagger` CLI not found on PATH).
  2. Unless `probes.env['_EXPERIMENTAL_DAGGER_RUNNER_HOST']` is set, check container engine reachability via `probes.exec('docker', ['info', '--format', '{{.ServerVersion}}'])` (falling back to `podman info` if `docker` is missing). Failing → `failed` (`docker daemon is not reachable — start Docker Desktop or configure _EXPERIMENTAL_DAGGER_RUNNER_HOST`).
  3. Check `dagger.json` presence at `<repoPath>/dagger.json`. If `verifyCommand` uses `dagger` and `dagger.json` is absent → `failed` (`verify command uses dagger, but no dagger.json exists in the repository root`).
  4. If `dagger.json` exists and `ws.verifyCommand` is unset → `ok` with helpful hint in reason (`dagger.json detected; set Verify command to e.g. \`dagger --progress=plain call ci\` to gate submissions`).
  5. Otherwise → `ok` with detail `dagger <ver> · docker <ver> · dagger.json present`.

### 2. Verified-Commit Status Attestation (`packages/watcher`)

#### 2.1 Provider API (`packages/watcher/src/providers/types.ts`, `github.ts`, `azdo.ts`)

Add an optional method to `DeliveryProviderApi`:

```ts
export interface CommitStatusInput {
  context: string;          // e.g. 'agentfactory/local-ci'
  state: 'success';
  description: string;      // <= 140 chars
  targetUrl?: string | null;
}
publishCommitStatus?(remote: RemoteRef, headSha: string, status: CommitStatusInput): Promise<void>;
```

- **GitHub (`github.ts`):**
  - `POST ${repo}/statuses/${encodeURIComponent(headSha)}` with `{ state: 'success', context, description: description.slice(0, 140), ...(targetUrl ? { target_url: targetUrl } : {}) }`.
  - Guarded with write scope `'Commit statuses: write (needed to publish local CI attestation)'`.
  - **Self-satisfaction guard (critical):** `combineChecks(runs, statuses)` filters out statuses whose `context === LOCAL_CI_STATUS_CONTEXT` when computing the aggregate `legacy` verdict! Without this, publishing `agentfactory/local-ci = success` before GitHub Actions queues its check-run would make `combineChecks([], [agentfactory/local-ci])` return `'passing'` and trigger a premature auto-merge before the PR workflow runs. `observedChecks` *keeps* `agentfactory/local-ci` so `ciMode: 'required'` can still reference it explicitly and the watcher can observe that it was already published.
- **Azure DevOps (`azdo.ts`):**
  - Split `context` on `/` into `{ genre, name }` (`{ genre: 'agentfactory', name: 'local-ci' }`).
  - `POST ${repoBase}/commits/${encodeURIComponent(headSha)}/statuses?api-version=${apiVersion}` with `{ state: 'succeeded', description: description.slice(0, 140), context: { genre, name }, ...(targetUrl ? { targetUrl } : {}) }`.
  - Guarded with write scope `'Code (Status) / Code (Read & write), needed to publish local CI attestation'`.
  - `combineAdoStatuses` similarly ignores `{ genre: 'agentfactory', name: 'local-ci' }` in `legacy` mode if ever mirrored onto PR statuses.

#### 2.2 Watcher publish sequence & idempotency (`packages/watcher/src/watcher.ts`)

In `checkTask(key)`, for a task in `status === 'delivering'`:

1. **Order of operations — publish *before* opening the PR:**
   - Because `openPullRequest` immediately triggers the git host's `pull_request` workflow, `publishLocalCiStatus` runs **before** `openPr(...)` so the commit status is already visible on `approvedHeadSha` when the PR workflow starts.
   - It also runs for an already-open PR if `pr.headSha === delivery.approvedHeadSha` and `result.observed` does not already contain a passing `agentfactory/local-ci` status (covers manually opened PRs or a transient first-tick status failure).
2. **Strict gating:**
   - Only when `profile?.publishVerificationStatus === true`.
   - Only when `delivery.approvedHeadSha` matches `FULL_SHA` and `typeof delivery.submissionId === 'number'` and `detail.submission?.id === delivery.submissionId`.
   - Only when `findProvenVerification(detail, delivery.approvedHeadSha)` returns a proven runner verification (`source === 'runner' && state === 'passed'`).
   - If `pr?.headSha` is known and differs from `delivery.approvedHeadSha`, do **not** publish.
3. **Idempotency:**
   - Track `publishedStatuses = new Set<string>()` keyed by `${detail.workspace}\0${delivery.approvedHeadSha}` so each verified SHA is posted at most once per watcher lifetime.
   - Also skip if `result.observed` already shows `{ name: LOCAL_CI_STATUS_CONTEXT, state: 'passing' }` on `approvedHeadSha`.
4. **Failure handling (fail-open to full CI):**
   - Publishing is best-effort and never blocks `openPr` or bounces the delivery.
   - On `ProviderHttpError` with 401/403, warn once (`warnOnce`) naming the required scope (`Commit statuses: write` / `Code (Status)`), do **not** evict/back off the entire delivery loop, and let the PR open and run full CI on the host.
   - On transient error (5xx / network), log a warning and retry on a subsequent poll if still needed.
5. **Status description:**
   - Concise, ≤ 140 chars: `Local CI passed (${key}): ${proven.label}` (truncated cleanly with `…`).

### 3. `AgentFactory` Repository Dagger Module & Thin CI

#### 3.1 Dagger module (`dagger.json` + `.dagger/`)

- Initialize a TypeScript Dagger module at repo root (`dagger.json` with `"source": ".dagger"`).
- `.dagger/src/index.ts` defines `@object() export class Agentfactory`:
  - Shared `Directory` default argument with `@argument({ defaultPath: ".", ignore: [...] })` excluding host/transient paths:
    - `.git`, `.worktrees`, `.claude/worktrees`, `node_modules`, `**/node_modules`, `.npm-cache`, `**/dist`, `**/*.tsbuildinfo`, `*.db`, `*.db-shm`, `*.db-wal`, `db-backup`, `logs`, `e2e`, `demo`, `tmp-*`, `.env*`, `.dagger`.
  - `base(source: Directory): Container`:
    - `dag.container().from("node:26-bookworm-slim")` (glibc Debian slim matching `ubuntu-latest` + Node >= 26 for `node:sqlite`, Vite/Rollup, Vitest).
    - Mount persistent npm cache: `.withMountedCache("/root/.npm", dag.cacheVolume("agentfactory-npm-cache"))`.
    - Copy dependency manifests first (`package.json`, `package-lock.json`, `packages/*/package.json`) and run `npm ci --no-audit --no-fund` so BuildKit caches the installed `node_modules` layer across code-only edits.
    - Overlay the rest of `source` into `/app` (`exclude: ["node_modules", "**/node_modules"]`) so workspace symlinks remain intact.
  - `@func() async build(source: Directory): Promise<Container>`: runs `npm run build` (`tsc -b && npm -w packages/web run build:client`).
  - `@func() async test(source: Directory): Promise<string>`: runs `npm test` (`vitest run`) on top of `build(source)`.
  - `@func() async ci(source: Directory): Promise<string>`: runs `build` + `test` and returns a clean summary + test output. Single command for both local agents and CI fallback: `dagger --progress=plain call ci`.
- **Clean worktree invariant:** `.dagger/.gitignore` ignores generated/ephemeral artifacts (or generated SDK files are committed cleanly as produced by `dagger init`), verified so `dagger --progress=plain call ci` never modifies or creates tracked/untracked files in a task worktree (`cleanBefore === true && cleanAfter === true`).
- **Monorepo isolation:** root `tsconfig.json` (project references to `packages/*`) and `vitest.workspace.ts` (`packages/*` + `scripts`) do not include `.dagger/`, so existing `npm run build` and `npm test` remain unaffected.

#### 3.2 Thin `.github/workflows/ci.yml`

Replace the current `.github/workflows/ci.yml` with a single-job workflow keeping the exact check-run name `build-and-test` (backwards-compatible with branch protection and `requiredChecks`):

- Triggers: `push: branches: [main]` and `pull_request:`.
- Permissions: `contents: read`, `statuses: read`, `pull-requests: read`.
- **Step 1 (`id: attest`, only when `github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository`):**
  - Uses `actions/github-script@v7` wrapped in `try/catch` (any transient API error logs a warning and sets `verified=false` so full CI runs instead of failing the job):
    1. Compares the immutable event `base.sha...head.sha` via `repos.compareCommitsWithBasehead`. If the diff is truncated (`>= 300` files) or any entry's `filename` or `previous_filename` matches `/^(\.dagger\/|dagger\.json|dagger\.toml|\.github\/workflows\/)/`, sets `verified=false`.
    2. Queries `github.rest.repos.getCombinedStatusForRef` for `context.payload.pull_request.head.sha`.
    3. Looks for `status.context === 'agentfactory/local-ci' && status.state === 'success'`.
    4. When the optional repository variable `AF_ATTESTATION_ISSUER` is set, also requires `status.creator.login` to match (case-insensitive).
    5. If all checks pass, outputs `verified=true`, `description`, and `updated_at`.
- **Step 2 (`if: steps.attest.outputs.verified == 'true'`):**
  - Writes a concise confirmation to `$GITHUB_STEP_SUMMARY` and exits 0 (no checkout, no `npm ci`, no build/test — finishes in ~5–10s).
- **Steps 3–4 (`if: steps.attest.outputs.verified != 'true'`):**
  - `actions/checkout@v4`
  - Runs full CI via `dagger/dagger-for-github@27b130bf0f79a7f6fbbbe0fbca6760dc9bb40a77 # v8.4.1` (`version: "0.21.11"`, `verb: call`, `args: ci`, `dagger-flags: "--progress=plain"`).
  - Runs on every `push` to `main`, every human/unverified PR, every fork PR, and every PR touching `.dagger/`, `dagger.json`, `dagger.toml`, or `.github/workflows/`.

#### 3.3 Agent skills, workspace setup & docs

- Update `.agents/skills/source-command-work-task/SKILL.md`, `.claude/commands/work-task.md`, and `CLAUDE.md` to document the Dagger local CI workflow (`dagger --progress=plain call ci` via `task_git verify`) and the required GitHub PAT scope (`Commit statuses: Read and write`) when `publishVerificationStatus` is enabled.
- Document local prerequisite installation for Windows (`winget install Dagger.Cli` / `choco install dagger`, with Docker Desktop running).

## Security & Failure-Mode Analysis

| Risk / Edge Case | Mitigation |
|---|---|
| Agent tries to spoof `agentfactory/local-ci` | Worker never gets host write tokens (`sanitizeVerifyEnv`); only `watcher` publishes statuses, and only for `source === 'runner'` with `valid_for_revision = 1` matching `approvedHeadSha` and the workspace's active `verifyCommand`. *(Board-mode note: `POST /api/agent/tasks/:key/verifications` currently shares the single-user service-token tier with worker MCP sessions; multi-tenant deployments should isolate broker-only verification credentials alongside Phase 3 RBAC.)* |
| Uncommitted / gitignored files or concurrent edits alter Dagger verify | When the worktree is clean, `task_git verify` checks out an immutable detached worktree at `headBefore` in a temp directory, runs Dagger there, verifies the snapshot stayed clean, and removes it in `finally`. |
| Unintended status publisher on GitHub | Configure repository variable `AF_ATTESTATION_ISSUER` (e.g. a dedicated GitHub App / bot login) so `ci.yml` rejects `agentfactory/local-ci` statuses from any other creator. |
| External fork PR tries to skip CI | Forks cannot write commit statuses on the upstream repo, and `ci.yml` restricts the fast path to `head.repo.full_name == github.repository`. |
| PR modifies `.dagger/`, `dagger.json`, `dagger.toml`, or `.github/workflows/` | `ci.yml` compares the immutable event `base..head` (including both sides of renames and truncations) and forces full CI. Because `pull_request` executes the PR's workflow file, enforce repository-level protection (e.g. CODEOWNERS + required review on `.github/workflows/`, `.dagger/`, `dagger.json`, or a GitHub Rulesets Required Workflow) so untrusted PRs cannot weaken `ci.yml` itself. |
| Workspace `verifyCommand` tightened before delivery | `watcher` binds attestation to the workspace's current `verifyCommand` (`findProvenVerification(detail, headSha, profile.verifyCommand)`), so an older run from a weaker command is never promoted. |
| Secrets leaked in commit status or diagnostics | Published commit statuses use a fixed non-secret description (`Local Dagger CI passed (<KEY>)`), never the raw shell command. `diagnoseWorkspace` reports `remote runner configured` rather than echoing `_EXPERIMENTAL_DAGGER_RUNNER_HOST`. |
| New commit pushed after verification | Commit status is bound to the exact immutable SHA; a new commit has no status and triggers full CI. Watcher also refuses to merge any head other than `approvedHeadSha`. |
| `main` moves after local verification (semantic merge skew) | Every `push` to `main` runs full Dagger CI unconditionally, and `watcher`'s `postMergeChecks` monitors the merge commit and creates a follow-up task if post-merge CI fails. |
| Self-published `agentfactory/local-ci` tricks `watcher` into merging before Actions runs | `combineChecks` / `combineAdoStatuses` / `combineAdoMergeCommitChecks` ignore `LOCAL_CI_STATUS_CONTEXT` in `legacy` mode; `ciMode: 'required'` with `requiredChecks: ['build-and-test']` explicitly waits for GitHub Actions' `build-and-test` check-run. |
| Operator's PAT lacks `Commit statuses: write` | Watcher logs a one-time warning naming the missing scope, still opens the PR, and GitHub Actions transparently falls back to full CI. |
| Docker Desktop stopped or `dagger` not installed | `diagnoseWorkspace` probes the configured Dagger executable and container runtime and flags `dagger` as `failed` with exact remediation; `task_git verify` fails fast instead of submitting unverified work. |

## Scope and Trade-offs

- **Opt-in status publishing (`publishVerificationStatus`, default off):** Safe rollout; workspaces enable it in Workspaces → Edit once their PAT has `Commit statuses: write` (GitHub) or `Code (Status)` (Azure DevOps).
- **Single-job `build-and-test` workflow:** Keeps the exact existing check name (zero branch-protection churn) and avoids multi-job runner startup overhead (~5–10s on fast path vs ~30–45s with chained jobs).
- **Dagger on GHA fallback / `main`:** Using `dagger/dagger-for-github` on fallback/`main` ensures one single source of truth (`.dagger/src/index.ts`) and continuously exercises the Dagger module in CI, trading ~20–30s of cold engine startup on `main`/unverified PRs for zero YAML duplication.
- **No remote Dagger cache required:** Local BuildKit + `dag.cacheVolume("agentfactory-npm-cache")` makes repeat agent runs fast on the workstation; operators who want shared CI cache can add `DAGGER_CLOUD_TOKEN` later with zero code changes.
