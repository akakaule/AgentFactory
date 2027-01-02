import { InvalidTransitionError, LOCAL_CI_STATUS_CONTEXT, adoIdFromTitle, awaitingPostMergeChecks, findProvenVerification, isDaggerCommand, isSpentPr, resolveHost, buildVersion, effectiveWorkspaceProfile, parseRemoteUrl, resolveServedWorkspaces, type RemoteRef, type Task, type DeliveryFailingCheck, type DeliverySummary, type EarlyPrWork, type RevisionReadTicket, type Status, type Workspace } from '@agentfactory/core';
import type { WatcherConfig } from './config.js';
import type { WatcherDeps } from './types.js';
import { makeGitHubProvider } from './providers/github.js';
import { makeAzdoProvider } from './providers/azdo.js';
import { ProviderHttpError, type DeliveryCheckResult, type DeliveryProviderApi, type ObservedCheck, type PrObservation } from './providers/types.js';
import { resolveCredential } from './credentials.js';
import { makeAzdoWorkItems } from './providers/azdoWorkItems.js';
import { syncInbound, syncOutbound } from './adoSync.js';
import { escapeMarkers, renderSection, syncedBody, withSection } from './prBody.js';
import { judgeChecks } from './requiredChecks.js';

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ADO_WORKITEM_URL = /\/_workitems\/edit\/(\d+)(?:[/?#]|$)/i;
const ADO_WORKITEM_LABEL = /^AB#(\d+)$/i;

/** Azure DevOps work item IDs associated with a task (from its `AB#<id>:` title prefix and/or
 *  recorded work-item URL links), deduplicated in discovery order. */
export function extractAdoWorkItemIds(detail: {
  title: string;
  links?: ReadonlyArray<{ kind: string; label: string; url: string | null }> | undefined;
}): number[] {
  const seen = new Set<number>();
  const add = (id: number | null) => {
    if (id !== null && Number.isInteger(id) && id > 0) seen.add(id);
  };
  add(adoIdFromTitle(detail.title));
  for (const link of detail.links ?? []) {
    if (link.kind !== 'url') continue;
    const byUrl = link.url ? ADO_WORKITEM_URL.exec(link.url) : null;
    if (byUrl) add(Number(byUrl[1]));
    const byLabel = ADO_WORKITEM_LABEL.exec(link.label.trim());
    if (byLabel) add(Number(byLabel[1]));
  }
  return [...seen];
}

/** Both heads known and different: a check verdict on `observed` says nothing about the approved commit. */
function isOtherHead(observed: string | null | undefined, approved: string | null | undefined): boolean {
  return !!observed && !!approved && observed.toLowerCase() !== approved.toLowerCase();
}

/** The hidden line that, together with the board's record, proves a PR is the watcher's own early draft. */
const earlyMark = (mark: string): string => `<!-- agentfactory:early-draft ${mark} -->`;

/** Ends the text of an early draft that the watcher closed; also how it recognises such a one later. */
const cancelledLine = (key: string): string => `Closed by AgentFactory: task ${key} was cancelled. The branch is kept.`;

/** Plain-word reason for an unreadable CI card — never leaks raw host bodies or URLs. */
function plainHostError(err: unknown): string {
  if (err instanceof ProviderHttpError) {
    if (err.pauseUntilMs !== null || err.status === 429) return 'GitHub rate limit reached; try again later.';
    if (err.status === 401 || err.status === 403) return 'The GitHub token does not have permission to read checks.';
    if (err.status === 404) return 'GitHub could not find the pull request or commit.';
  }
  return 'GitHub is not reachable right now.';
}

/** HTTP statuses that mean "the credential is wrong", not "back off and retry" (see provider guards). */
const AUTH_STATUSES = new Set([203, 401, 403]);
/** Cooldown after consecutive 401/403 command-token evictions to prevent tight subprocess spawn loops. */
const TOKEN_REFRESH_COOLDOWN_MS = 30_000;

/**
 * The watcher supervisor: polls every `delivering` task in its workspaces, opens the PR when the
 * approved branch has none (workspace createPullRequests, else config.createPullRequests), observes the PR + pipeline on the task's
 * git host, and finishes the close the human approval started —
 * completes the current delivery when its PR merged, including during repair; `delivering → queued`
 * (with a failure/v1 comment carrying the failing checks or merge-conflict detail) when CI
 * failed, the PR has merge conflicts, or the PR was closed unmerged. Pure DB + REST — the one
 * local-git touch is the injected origin resolver, used
 * only to self-heal tasks dragged into delivering without an approve-seeded delivery row.
 *
 * Core records observations and reconciles merges atomically, retaining the actual check results.
 * Mirrors the Dispatcher's start/stop/safeTick shape minus all spawn/session machinery.
 */
export class Watcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** Per-task error backoff (epoch ms gate + consecutive-failure level). */
  private backoffUntil = new Map<string, number>();
  private backoffLevel = new Map<string, number>();
  /** Per-scope rate-limit pause (`provider:host/org` → epoch ms) so one rate-limited org never blocks others. */
  private pausedUntil = new Map<string, number>();
  /** Tasks warned about exactly once (no branch / unrecognizable origin) until their state changes. */
  private warned = new Set<string>();
  /** repoPath → parsed origin (or null); refreshed lazily, cached for the process lifetime. */
  private remoteCache = new Map<string, RemoteRef | null>();
  /** `<org>\0<token>` → the PAT owner's account, looked up once for the ADO work-item claim. */
  private adoIdentity = new Map<string, string>();
  /** workspace → (`taskKey -> "${updatedAt}\0${closeState}"`) of closed ADO work items already synced. */
  private adoSyncedDone = new Map<string, Map<string, string>>();
  /** This tick's workspaces by name: each delivery's checks are judged under its workspace's ciMode. */
  private workspaceProfiles = new Map<string, Workspace>();
  /** `<workspace>\0<sha>` keys for which we already published `agentfactory/local-ci`. */
  private publishedStatuses = new Set<string>();

  constructor(
    private readonly config: WatcherConfig,
    private readonly deps: WatcherDeps,
  ) {}

  /** Tokens from github.tokenCommands, per workspace, reused until `expiresAt` (epoch ms). */
  private commandTokens = new Map<string, { token: string; expiresAt: number }>();
  /** Last 401/403 eviction time per workspace, plus cooldown gate against tight refresh loops. */
  private commandTokenEvictedAt = new Map<string, number>();
  private commandTokenCooldownUntil = new Map<string, number>();

  /** Rate-limit scope key for a remote: isolates providers and orgs/hosts from each other. */
  private pauseScopeFor(remote: RemoteRef): string {
    if (remote.provider === 'github') {
      let host = 'api.github.com';
      try { host = new URL(this.config.github.apiBase).host.toLowerCase(); } catch { /* keep default */ }
      return `github:${host}:${remote.owner.toLowerCase()}`;
    }
    return `azdo:${remote.organization.toLowerCase()}`;
  }

  private isScopePaused(scope: string): boolean {
    const until = this.pausedUntil.get(scope);
    if (until === undefined) return false;
    if (this.deps.now() < until) return true;
    this.pausedUntil.delete(scope);
    return false;
  }

  /** Evict a workspace's cached token-command result on 401/403; engage a brief cooldown if a
   *  freshly refreshed token immediately fails again so we never spin in a subprocess loop. */
  private evictCommandToken(workspace: string): void {
    const now = this.deps.now();
    this.commandTokens.delete(workspace);
    const prevEviction = this.commandTokenEvictedAt.get(workspace);
    this.commandTokenEvictedAt.set(workspace, now);
    if (prevEviction !== undefined && now - prevEviction < TOKEN_REFRESH_COOLDOWN_MS) {
      this.commandTokenCooldownUntil.set(workspace, now + TOKEN_REFRESH_COOLDOWN_MS);
    }
  }

  /**
   * A workspace's GitHub token from its configured token command (e.g. a GitHub App
   * installation-token script), cached for tokenCommandTtlSeconds. Null when none is configured,
   * in refresh cooldown, or the command fails — the caller then falls back to the env vars, and a
   * failure is warned once. The token itself is never logged.
   */
  private async commandToken(workspace: string): Promise<string | null> {
    const argv = this.config.github.tokenCommands[workspace];
    if (!argv || !this.deps.runCommand) return null;
    const now = this.deps.now();
    const cached = this.commandTokens.get(workspace);
    if (cached && cached.expiresAt > now) return cached.token;
    const cooldownUntil = this.commandTokenCooldownUntil.get(workspace);
    if (cooldownUntil !== undefined && now < cooldownUntil) return null;
    if (cooldownUntil !== undefined) this.commandTokenCooldownUntil.delete(workspace);
    try {
      const token = (await this.deps.runCommand(argv)).trim();
      if (!token || /\s/.test(token)) throw new Error('the command printed no single token');
      this.commandTokens.set(workspace, { token, expiresAt: now + this.config.github.tokenCommandTtlSeconds * 1000 });
      return token;
    } catch (err) {
      this.commandTokens.delete(workspace);
      this.warnOnce(`token-command:${workspace}`, `[watcher] ${workspace}: the GitHub token command failed (${(err as Error).message}) — falling back to the env vars`);
      return null;
    }
  }

  /** The base credential env var name for a provider (the shared fallback; per-workspace overrides it). */
  private baseEnvVar(provider: 'github' | 'azdo'): string {
    return provider === 'github' ? this.config.github.tokenEnv : this.config.azdo.patEnv;
  }

  /** A workspace's credential: its PAT stored on the board, else (on GitHub) its token command, else its
   *  own <BASE>_<WORKSPACE> var, else the shared base. Workspaces can live in different orgs/hosts. */
  private async credentialFor(workspace: string, provider: 'github' | 'azdo'): Promise<ReturnType<typeof resolveCredential>> {
    const token = await this.deps.core.getWorkspacePat(workspace) ?? (provider === 'github' ? await this.commandToken(workspace) : null);
    return resolveCredential(this.deps.env, this.baseEnvVar(provider), workspace, token);
  }

  /** Build a provider bound to a specific token — rebuilt per task since the token varies by workspace. */
  protected buildProvider(provider: 'github' | 'azdo', token: string | null): DeliveryProviderApi {
    return provider === 'github'
      ? makeGitHubProvider({ fetchJson: this.deps.fetchJson, token, apiBase: this.config.github.apiBase, now: this.deps.now })
      : makeAzdoProvider({ fetchJson: this.deps.fetchJson, pat: token, apiVersion: this.config.azdo.apiVersion });
  }

  start(): void {
    void this.safeTick();
    this.timer = setInterval(() => void this.safeTick(), this.config.pollSeconds * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One tick; never overlaps itself and never lets an error kill the interval. */
  async safeTick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tick();
    } catch (err) {
      this.deps.console.error('[watcher] tick failed:', err);
    } finally {
      this.ticking = false;
    }
  }

  async tick(): Promise<void> {
    const { core, console } = this.deps;
    // Served set, re-read each tick: the explicit allowlist if set, else every DB workspace,
    // minus excludeWorkspaces — so a newly-created workspace is watched with no config edit.
    const workspaces = await core.listWorkspaces();
    this.workspaceProfiles = new Map(workspaces.map((w) => [w.name, w]));
    const served = resolveServedWorkspaces(workspaces.map((w) => w.name), {
      workspaces: this.config.workspaces,
      exclude: this.config.excludeWorkspaces,
    });
    const servedSet = new Set(served);
    const mine = (t: Task): boolean => servedSet.has(t.workspace);
    // `delivery: true` pre-filters in SQL so done tasks long past their merge aren't loaded each poll
    const candidates = (await core.listTasks({ delivery: true })).filter(t => mine(t) && !t.archivedAt &&
      (t.status === 'delivering' || (t.delivery && ['queued', 'in_progress', 'blocked', 'in_review'].includes(t.status)) ||
        (t.status === 'done' && this.awaitingPostMergeChecks(t.delivery))));
    // A merge-commit record whose time is up already reads as its outcome: the board settles it here,
    // whatever pause, back-off or missing credential keeps this watcher from reading below.
    const due = candidates.filter((t) => t.delivery?.postMerge?.reason);
    for (const t of due) {
      try { await core.beginPostMergeRead(t.key); }
      catch (err) { this.warnOnce(`post-merge:${t.key}`, `[watcher] ${t.key}: could not settle the merge commit's record (${err instanceof Error ? err.message : String(err)})`); }
    }
    const tasks = candidates.filter((t) => !due.includes(t));
    try {
      await core.recordSupervisorHeartbeat({
        name: this.config.name, kind: 'watcher', workspaces: served,
        inFlight: tasks.length, capacity: 0, pollSeconds: this.config.pollSeconds,
        host: this.deps.host === undefined ? resolveHost() : this.deps.host,
        version: this.deps.version ?? buildVersion(),
      });
    } catch (err) {
      console.warn('[watcher] heartbeat failed:', err);
    }
    for (const t of tasks) {
      // Per-task isolation: checkTask handles provider/transition errors and per-scope rate-limit
      // pauses itself, and a core throw (e.g. the task was deleted between listTasks and here)
      // must not abort the remaining delivering tasks' checks for this tick.
      try {
        await this.checkTask(t.key);
      } catch (err) {
        console.error(`[watcher] ${t.key}: check failed:`, err);
      }
    }
    // a board from before the setting does not name it, and has no such list to ask for
    if (workspaces.some((w) => w.draftAtReview !== undefined)) {
      try {
        await this.earlyDrafts(servedSet);
      } catch (err) { // the list or a credential could not be read: the work-item import below still runs
        console.error('[watcher] early drafts failed:', err);
      }
    }
    if (!this.config.syncWorkItems) return;
    for (const ws of workspaces) {
      if (!servedSet.has(ws.name) || !ws.adoSync?.enabled) continue;
      await this.syncWorkItems(ws.name, ws.repoPath, ws.adoSync);
    }
  }

  /**
   * Draft PRs for implementations still in review, so CI runs before a person decides, and their
   * close after a cancel. Core says what is due. Each task has a back-off of its own (`early:<key>`),
   * so a failure here never delays the review or, later, the delivery.
   */
  private async earlyDrafts(served: ReadonlySet<string>): Promise<void> {
    const { core, console, now } = this.deps;
    for (const work of await core.listEarlyPrWork()) {
      const backoffKey = work.action === 'watch' ? `early-ci:${work.key}` : `early:${work.key}`;
      if (!served.has(work.workspace) || (this.backoffUntil.get(backoffKey) ?? 0) > now()) continue;
      if (work.action === 'open' && !(this.workspaceProfiles.get(work.workspace)?.createPullRequests ?? this.config.createPullRequests)) continue;
      const remote = this.remoteFor(this.repoFor(work));
      if (remote?.provider !== 'github' || this.isScopePaused(this.pauseScopeFor(remote))) continue;
      let cred: ReturnType<typeof resolveCredential>;
      try { cred = await this.credentialFor(work.workspace, 'github'); }
      catch (err) { console.error(`[watcher] ${work.key}: early draft credential failed:`, err); continue; }
      const provider = this.buildProvider('github', cred.token);
      if (work.action === 'watch') {
        await this.watchEarlyDraft(work, provider, remote, cred, backoffKey);
        continue;
      }
      try {
        await (work.action === 'open' ? this.openEarlyDraft(work, provider, remote)
          : work.action === 'close' ? this.closeEarlyDraft(work, provider, remote)
          : this.readyEarlyDraft(work, provider, remote));
        this.backoffUntil.delete(backoffKey);
        this.backoffLevel.delete(backoffKey);
      } catch (err) {
        const verb = work.action === 'open' ? 'opening' : work.action === 'close' ? 'closing' : 'marking ready';
        if (err instanceof InvalidTransitionError) console.log(`[watcher] ${work.key}: the early draft no longer applies (${err.message})`);
        else this.noteFailure(backoffKey, err, cred, `${verb} the early draft`, { scope: this.pauseScopeFor(remote), workspace: work.workspace });
      }
    }
  }

  /** Read CI checks on our own open draft for the exact submitted commit. Never throws out of the tick. */
  private async watchEarlyDraft(
    work: Extract<EarlyPrWork, { action: 'watch' }>, provider: DeliveryProviderApi, remote: RemoteRef,
    cred: { envVar: string; base: string }, backoffKey: string,
  ): Promise<void> {
    const { core } = this.deps;
    if (!provider.readDraftChecks) return;
    let ticket: Awaited<ReturnType<WatcherDeps['core']['issueSubmissionCheckTicket']>>;
    try { ticket = await core.issueSubmissionCheckTicket(work.key, work.submissionId); }
    catch (err) { this.deps.console.warn(`[watcher] ${work.key}: could not take a CI check ticket (${err instanceof Error ? err.message : String(err)})`); return; }
    if (!ticket) return;
    try {
      const res = await provider.readDraftChecks(remote, work.prId, earlyMark(work.mark), work.headSha);
      this.backoffUntil.delete(backoffKey);
      this.backoffLevel.delete(backoffKey);
      if (!res.owned) { await core.recordEarlyPr(work.key, { mark: work.mark, state: 'left' }); return; }
      if (res.headMismatch) {
        await core.recordSubmissionChecks(work.key, { submissionId: work.submissionId, commitSha: res.headSha, state: 'not_run', suitesComplete: false, checks: [], ticket: ticket.ticket });
        return;
      }
      const state = res.checks.some((c) => c.outcome === 'failed') ? 'failed'
        : !res.suitesComplete || res.checks.some((c) => c.outcome === 'running') ? 'running'
        : res.checks.some((c) => c.outcome === 'success') ? 'passed' : 'not_run';
      await core.recordSubmissionChecks(work.key, { submissionId: work.submissionId, commitSha: res.headSha, state, suitesComplete: res.suitesComplete, checks: res.checks, ticket: ticket.ticket });
    } catch (err) {
      // Omit `workspace`: a missing checks:read scope on check-suites must not evict a working command token.
      this.noteFailure(backoffKey, err, cred, 'reading early-draft CI checks', { scope: this.pauseScopeFor(remote) });
      try {
        await core.recordSubmissionChecks(work.key, {
          submissionId: work.submissionId, commitSha: work.headSha, state: 'unreadable',
          suitesComplete: false, checks: [], error: plainHostError(err), ticket: ticket.ticket,
        });
      } catch { /* best-effort card recording */ }
    }
  }

  private async openEarlyDraft(work: Extract<EarlyPrWork, { action: 'open' }>, provider: DeliveryProviderApi, remote: RemoteRef): Promise<void> {
    const { core, console } = this.deps;
    const { key } = work;
    const detail = await core.getTask(key);
    const { mark, branch, spentPrs } = await core.reserveEarlyPr(key, work.submissionId);
    const found = (await provider.check(remote, branch, null, { postMergeChecks: false, spentPrs })).pr;
    const earlier = found?.state === 'closed' && found.body?.includes(cancelledLine(key)); // ours, from before the task was reopened
    if (found && !earlier && !(found.state === 'open' && found.body?.includes(earlyMark(mark)))) {
      await core.recordEarlyPr(key, { mark, state: 'left' });
      console.log(`[watcher] ${key}: the branch already has PR ${found.id} — opening no early draft`);
      return;
    }
    const base = effectiveWorkspaceProfile(this.workspaceProfiles.get(work.workspace)!, null).baseBranch.value;
    // the summary stands only in the section, which the delivery refreshes: a later hand-in may say something else
    const text = `Opened as a draft by AgentFactory when ${key} was handed in for review; the decision is made on the board.\n${earlyMark(mark)}`;
    const pr = (earlier ? null : found) ?? await provider.openPullRequest(remote, {
      branch, base, draft: true, title: `${key}: ${detail.title}`, body: withSection(text, renderSection(detail) ?? ''),
    });
    if (!pr) return; // the host knows one already: the next tick's search finds it
    await core.recordEarlyPr(key, { mark, state: 'open', prId: pr.id, prUrl: pr.url });
    console.log(`[watcher] ${key}: early draft PR ${pr.id} (${pr.url})`);
  }

  /** Close the draft of a cancelled task: only the recorded PR, with our mark, still open and still a draft. */
  private async closeEarlyDraft(work: Extract<EarlyPrWork, { action: 'close' }>, provider: DeliveryProviderApi, remote: RemoteRef): Promise<void> {
    const { core, console } = this.deps;
    const { key, mark, prId } = work; // no prId: the answer to the opening was lost, so search the branch
    const pr = (await provider.check(remote, work.branch, work.prUrl, { postMergeChecks: false, spentPrs: work.spentPrs })).pr;
    if ((await core.getTask(key)).status !== 'cancelled') return; // reopened meanwhile: it keeps its draft
    const before = !pr || (pr.state === 'closed' && pr.body?.includes(cancelledLine(key))); // closed, but the answer was lost
    const closed = before || ((prId === null || pr.id === prId) && await provider.closeDraft!(remote, pr.id, earlyMark(mark), cancelledLine(key)));
    await core.recordEarlyPr(key, { mark, state: closed ? 'closed' : 'left' });
    console.log(`[watcher] ${key}: cancelled — ${closed ? 'its early draft is closed' : `PR ${pr!.id} is not the watcher's own open draft, left as it is`}`);
  }

  /** Read GitHub first, claim on the board in one transaction, then send GraphQL at most once. */
  private async readyEarlyDraft(work: Extract<EarlyPrWork, { action: 'ready' }>, provider: DeliveryProviderApi, remote: RemoteRef): Promise<void> {
    const { core, console } = this.deps;
    if (!provider.checkReadyDraft || !provider.markDraftReady) return;
    const seen = await provider.checkReadyDraft(remote, work.prId, earlyMark(work.mark), work.approvedHeadSha);
    if (seen.status !== 'ready') {
      if (seen.status === 'left') await core.recordEarlyPr(work.key, { mark: work.mark, state: 'left' });
      const k = `ready-mismatch:${work.key}:${work.approvedHeadSha}`;
      if (seen.status === 'left' || !this.warned.has(k)) { if (seen.status === 'mismatch') this.warned.add(k); console.log(`[watcher] ${work.key}: left early draft PR ${work.prId} as it is (${seen.reason})`); }
      return;
    }
    await core.recordEarlyPr(work.key, { mark: work.mark, state: 'left', readyHead: work.approvedHeadSha });
    const out = await provider.markDraftReady(remote, seen.nodeId);
    if (out.ok) { console.log(`[watcher] ${work.key}: set early draft PR ${work.prId} ready for review`); return; }
    const note = `It is not confirmed that early draft PR ${work.prId} was set ready: check it on GitHub and mark it ready there if needed (${out.reason}).`;
    try { await core.recordEarlyPr(work.key, { mark: work.mark, state: 'left', note }); }
    catch (err) { console.warn(`[watcher] ${work.key}: could not record ready-failure note (${err instanceof Error ? err.message : String(err)})`); }
    console.log(`[watcher] ${work.key}: ${note}`);
  }

  /** One workspace's Azure DevOps work-item import + write-back (see adoSync.ts). Never throws. */
  private async syncWorkItems(workspace: string, repoPath: string, settings: NonNullable<Workspace['adoSync']>): Promise<void> {
    const { core, now } = this.deps;
    const key = `ado-sync:${workspace}`;
    if ((this.backoffUntil.get(key) ?? 0) > now()) return;
    const remote = this.remoteFor(this.repoFor({ workspace, repoPath }));
    if (remote?.provider !== 'azdo') {
      this.warnOnce(key, `[watcher] ${workspace}: the work-item import is enabled but the origin is not on Azure DevOps — skipping it`);
      return;
    }
    const scope = this.pauseScopeFor(remote);
    if (this.isScopePaused(scope)) return;
    const cred = resolveCredential(this.deps.env, this.config.azdo.patEnv, workspace, await core.getWorkspacePat(workspace));
    const api = makeAzdoWorkItems({ fetchJson: this.deps.fetchJson, pat: cred.token, apiVersion: this.config.azdo.apiVersion });
    const project = { organization: remote.organization, project: remote.project };
    try {
      let assignee = settings.assignTo;
      if (!assignee) {
        const idKey = `${remote.organization}\0${cred.token ?? ''}`;
        assignee = this.adoIdentity.get(idKey) ?? (await api.whoAmI(project)) ?? '';
        if (!assignee) throw new Error('could not tell who owns the PAT — set "Assign to" in the workspace settings');
        this.adoIdentity.set(idKey, assignee);
      }
      let syncedDone = this.adoSyncedDone.get(workspace);
      if (!syncedDone) { syncedDone = new Map(); this.adoSyncedDone.set(workspace, syncedDone); }
      const ctx = { core, api, workspace, project, settings, assignee, syncedDone, postMergeChecks: this.config.postMergeChecks, now, log: (m: string) => this.deps.console.log(`[watcher] ${workspace}: ${m}`) };
      await syncInbound(ctx);
      await syncOutbound(ctx);
      this.backoffLevel.delete(key);
    } catch (err) {
      this.noteFailure(key, err, cred, 'work-item sync', { scope, workspace });
    }
  }

  /** The machine-local clone for a task's workspace (#46 remote watch) — the board-central
   *  repoPath otherwise. `git remote get-url` must run against a repo on THIS machine. */
  private repoFor(detail: { workspace: string; repoPath: string }): string {
    return this.config.repoPathOverrides?.[detail.workspace] ?? detail.repoPath;
  }

  private remoteFor(repoPath: string): RemoteRef | null {
    if (!this.remoteCache.has(repoPath)) {
      this.remoteCache.set(repoPath, parseRemoteUrl(this.deps.resolveOrigin(repoPath) ?? ''));
    }
    return this.remoteCache.get(repoPath) ?? null;
  }

  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.deps.console.warn(msg);
  }

  /**
   * A completed delivery whose merged PR's post-merge checks have no verdict yet — pending, or not
   * published within core's publication window (followed up on red).
   */
  private awaitingPostMergeChecks(delivery: Task['delivery'] | undefined): boolean {
    // a merge-commit record alone says whether its delivery is still watched, whatever the global switch
    if (delivery?.postMerge) return delivery.postMerge.settledAt === null;
    return this.config.postMergeChecks && !!delivery && awaitingPostMergeChecks(delivery, this.deps.now());
  }

  private async checkTask(key: string): Promise<void> {
    const { core, console, now } = this.deps;
    if ((this.backoffUntil.get(key) ?? 0) > now()) return;

    const detail = await core.getTask(key);
    if (detail.archivedAt) return;
    if (!['delivering', 'queued', 'in_progress', 'blocked', 'in_review'].includes(detail.status) &&
        !(detail.status === 'done' && this.awaitingPostMergeChecks(detail.delivery))) return;
    let delivery = detail.delivery;

    // Self-heal a raw in_review → delivering drag: approve seeds the delivery row, a drag
    // bypasses it. Needs a branch and a recognizable origin; otherwise the task sits visibly
    // in Delivering with no chip and the human's Mark-done/Re-queue buttons stay the way out.
    if (!delivery) {
      if (detail.status !== 'delivering') return;
      const remote = this.remoteFor(this.repoFor(detail));
      if (!detail.branch || !remote) {
        this.warnOnce(key, `[watcher] ${key} is delivering but has ${detail.branch ? 'no recognizable origin' : 'no branch'} — a human must Mark done or Re-queue`);
        return;
      }
      const prUrl = [...detail.links].reverse().find((l) => l.kind === 'pr')?.url ?? null;
      delivery = await core.beginDelivery(key, { provider: remote.provider, branch: detail.branch, prUrl });
      console.log(`[watcher] ${key}: seeded delivery row (${remote.provider}, ${detail.branch})`);
    }

    const remote = this.remoteFor(this.repoFor(detail));
    if (!remote || remote.provider !== delivery.provider) {
      this.warnOnce(key, `[watcher] ${key}: workspace origin no longer matches its delivery provider (${delivery.provider}) — a human must Mark done or Re-queue`);
      return;
    }
    const scope = this.pauseScopeFor(remote);
    if (this.isScopePaused(scope)) return;

    const latestLinkUrl = [...detail.links].reverse().find((l) => l.kind === 'pr')?.url ?? null;
    const prUrl = delivery.prUrl ?? (latestLinkUrl && !isSpentPr(delivery.spentPrs, { url: latestLinkUrl }) ? latestLinkUrl : null);
    const cred = await this.credentialFor(detail.workspace, delivery.provider);
    const provider = this.buildProvider(delivery.provider, cred.token);
    const profile = this.workspaceProfiles.get(detail.workspace);
    const verifyMerge = detail.status === 'done' ? delivery.postMerge?.required
      : delivery.provider === 'github' && profile?.verifyMerge && profile.requiredChecks?.length ? 'find' : undefined;
    let result: DeliveryCheckResult;
    // a board-issued read ticket taken before the provider request: core records what this poll saw
    // only if no read that started later (a git refresh that saw a push) was recorded meanwhile —
    // whatever this machine's clock says — so a slow answer can't restore a stale review. The read
    // start is only the observation's display time.
    const ticket = typeof delivery.submissionId === 'number' ? await core.issueRevisionReadTicket(key, delivery.submissionId) : null;
    const fence = { readStartedAt: new Date(this.deps.now()).toISOString(), ...(ticket ? { readTicket: ticket } : {}) };
    // the number comes last, right before the request: a watcher that only waits takes none
    const postMergeAttempt = Array.isArray(verifyMerge) ? (await core.beginPostMergeRead(key)).attempt : undefined;
    if (postMergeAttempt === null) return;
    try {
      result = await provider.check(remote, delivery.branch, prUrl, {
        postMergeChecks: this.config.postMergeChecks,
        ...(delivery.spentPrs ? { spentPrs: delivery.spentPrs } : {}), ...(verifyMerge ? { verifyMerge } : {}),
      });
    } catch (err) {
      this.noteFailure(key, err, cred, 'provider check', { scope, workspace: detail.workspace });
      await this.recordCheckFailure(key, err, detail.status, delivery, { ...fence, ...(postMergeAttempt !== undefined ? { postMergeAttempt } : {}) });
      return;
    }
    if (result.readError !== undefined) { // a provider failure like a thrown one, and its answer is still recorded below
      this.noteFailure(key, result.readError, cred, 'reading the merge commit', { scope, workspace: detail.workspace });
    } else {
      this.backoffUntil.delete(key);
      this.backoffLevel.delete(key);
      this.warned.delete(key);
      this.commandTokenEvictedAt.delete(detail.workspace);
    }

    let { pr, checks } = result;
    // A closed PR this episode never attributed (no prUrl yet) belongs to an EARLIER delivery
    // episode — e.g. the PR a pr_closed bounce left behind before the re-approval. It must not
    // bounce this episode: treat it as no PR, so a fresh one is opened below.
    if (pr?.state === 'closed' && !delivery.prUrl) {
      pr = null;
      checks = { state: 'unknown', failing: [] };
    }
    // Publish local-CI commit status BEFORE opening the PR so the host's pull_request workflow
    // sees `agentfactory/local-ci = success` immediately on the approved commit.
    // Only pass `result.observed` when `pr` is the retained PR from this poll (never a discarded closed PR).
    if (detail.status === 'delivering' && profile?.publishVerificationStatus === true) {
      await this.maybePublishVerificationStatus(key, detail, delivery, profile, provider, remote, pr, pr === result.pr ? result.observed : undefined);
    }
    // The worker pushes before review but never opens the PR (protocol v7): once the human
    // approved the implementation (delivering) and no PR exists, the watcher opens it — unless the
    // workspace turned PR creation off (its createPullRequests, when set, beats the config's).
    const createPullRequests = profile?.createPullRequests ?? this.config.createPullRequests;
    if (!pr && detail.status === 'delivering' && createPullRequests) {
      const opened = await this.openPr(key, detail, detail.workspace, provider, remote, delivery.branch, cred);
      if (opened) {
        pr = opened;
        checks = { state: 'pending', failing: [] };
      }
    }
    // The workspace's ciMode decides which checks count: all (legacy), only requiredChecks, or none.
    const judged = judgeChecks(profile?.ciMode ?? null, profile?.requiredChecks ?? null, {
      pr, checks, ...(result.checksTarget ? { checksTarget: result.checksTarget } : {}),
      // the provider's per-check evidence describes its own PR only, not one this poll dropped or opened
      ...(pr === result.pr && result.observed ? { observed: result.observed } : {}),
      ...(pr === result.pr && result.incomplete ? { incomplete: true } : {}),
    });
    checks = judged.checks;
    const recordedChecks = pr === result.pr && result.observed && !result.incomplete
      ? result.observed.map((c) => ({ name: c.name, url: c.url, state: c.state === 'unknown' ? ('pending' as const) : c.state }))
      : undefined;
    const recorded = await core.recordDeliveryCheck(key, {
      expected: { status: detail.status, branch: delivery.branch, prUrl: delivery.prUrl, stateChangedAt: delivery.stateChangedAt },
      prUrl: pr?.url ?? null,
      prId: pr?.id ?? null,
      prState: pr ? pr.state : 'not_found',
      checksState: checks.state,
      checksTarget: result.checksTarget ?? 'head',
      failing: checks.failing,
      // every check behind the verdict (the provider's verification evidence), for the PR it describes
      ...(recordedChecks ? { checks: recordedChecks } : {}),
      ...(judged.ciMode ? { ciMode: judged.ciMode } : {}),
      // the PR head as the host reports it: persisted next to the approved head, so a push after
      // approval marks the approved submission stale (only full SHAs — the board validates them)
      ...(pr?.headSha && FULL_SHA.test(pr.headSha) ? { headSha: pr.headSha } : {}),
      ...(result.checksTarget === 'merge_commit' && pr?.mergeCommitSha && FULL_SHA.test(pr.mergeCommitSha) ? { mergeCommitSha: pr.mergeCommitSha } : {}),
      ...(result.postMerge && remote.provider === 'github' ? { postMerge: {
        ...result.postMerge, repo: `${remote.owner}/${remote.repo}`, ...(postMergeAttempt !== undefined ? { attempt: postMergeAttempt } : {}),
      } } : {}),
      ...(pr?.mergedAt ? { mergedAt: pr.mergedAt } : {}), // core tells an earlier round's merge by it
      ...fence,
    });
    if (recorded.skipped) return;
    if (recorded.changed) console.log(`[watcher] ${key}: ${pr ? `PR ${pr.id} ${pr.state}` : 'no PR found'} · ${recorded.postMerge ? `merge commit ${recorded.postMerge}` : `checks ${checks.state}`}`);

    if (pr?.state === 'open') await this.syncPrBody(key, detail, provider, remote, pr);
    // Approved on the board and green on the approved head: merge it; the next poll sees the merge.
    if (pr?.state === 'open' && !pr.draft && !pr.mergeConflict && checks.state === 'passing' && detail.status === 'delivering') {
      await this.mergePr(key, detail.workspace, provider, remote, pr, delivery.approvedHeadSha ?? null, cred);
    }

    // Recording a merge already reconciles completion atomically in core. Never bounce a merged
    // PR for historical failed checks or ask a worker to implement the same delivery again.
    if (pr?.state === 'merged') return;
    // Only Delivering can bounce an open/closed PR; other states already have a repair owner.
    if (detail.status !== 'delivering') return;
    // The repair budget is spent and the human was told once: wait for Restart task (which
    // supersedes the note) instead of re-attempting the bounce every poll.
    if (detail.delivery?.repairExhausted) return;

    // Transitions run through core's assertTransition inside a transaction; racing a human
    // override throws InvalidTransitionError — the board already settled it, not an error.
    // An exhausted repair budget is its own outcome: core keeps the task in Delivering and posts
    // one `repair_exhausted` note instead of bouncing it.
    const bounce = async (input: Parameters<typeof core.failDelivery>[1], what: string): Promise<void> => {
      const after = await core.failDelivery(key, input);
      if (after.status === 'delivering' && after.delivery?.repairExhausted) {
        console.warn(`[watcher] ${key}: ${what}, but the delivery repair budget is exhausted — left in Delivering until a human restarts the task`);
      } else {
        console.log(`[watcher] ${key}: bounced — ${what}`);
      }
    };
    try {
      if (pr && pr.state === 'closed') {
        await bounce({
          reason: 'pr_closed',
          detail: `PR ${pr.id} was closed without merging`,
          body: `PR: ${pr.url} (closed unmerged, head ${delivery.branch})\n\nThe branch still exists. If the close was intentional, a human should re-scope or archive this task; otherwise fix the work on the SAME branch — after the implementation review is approved again, a fresh PR is opened from it. Do not open a PR yourself.`,
        }, `PR ${pr.id} closed without merge`);
      } else if (pr && pr.mergeConflict) {
        await bounce({
          reason: 'merge_conflict',
          detail: `PR ${pr.id} has merge conflicts`,
          body: this.mergeConflictBody(pr.url, delivery.branch, pr.mergeConflict.detail),
        }, `PR ${pr.id} has merge conflicts`);
      } else if (pr && checks.state === 'failing' && isOtherHead(pr.headSha, delivery.approvedHeadSha)) {
        // the red verdict is for a commit other than the approved one: not this delivery's failure
        console.log(`[watcher] ${key}: checks failing on ${pr.headSha!.slice(0, 7)}, not the approved head ${delivery.approvedHeadSha!.slice(0, 7)} — not bouncing`);
      } else if (pr && checks.state === 'failing') {
        const names = checks.failing.map((f) => f.name).join(', ');
        const errors = await this.captureErrors(provider, remote, { ...result, checks });
        await bounce({
          reason: 'ci_failed',
          detail: `PR ${pr.id} checks failed: ${names}`,
          body: this.ciFailureBody(pr.url, delivery.branch, checks.failing, errors),
        }, `checks failed (${names})${errors.length ? ` · captured ${errors.length} error line(s)` : ''}`);
      }
      // open + pending/passing/none/unknown, or no PR yet: recorded; keep waiting.
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        console.log(`[watcher] ${key}: raced a human move (${err.message}) — leaving as-is`);
      } else {
        throw err;
      }
    }
  }

  /**
   * Best-effort error capture for the failing checks (gated by config.captureBuildErrors and whether
   * the provider implements it). Never throws to the tick — a capture failure just bounces with the
   * check names, which is the pre-existing behaviour.
   */
  private async captureErrors(provider: DeliveryProviderApi, remote: RemoteRef, result: DeliveryCheckResult): Promise<string[]> {
    if (!this.config.captureBuildErrors || !provider.describeFailures) return [];
    try {
      return await provider.describeFailures(remote, result, { postMergeChecks: this.config.postMergeChecks });
    } catch (err) {
      this.deps.console.warn(
        `[watcher] build-error capture failed (${err instanceof Error ? err.message : String(err)}) — bouncing with check names only`,
      );
      return [];
    }
  }

  /**
   * Best-effort: publish `agentfactory/local-ci = success` on `delivery.approvedHeadSha` when a
   * trusted runner verification (`task_git verify` bound with `valid_for_revision = 1`) proved that
   * exact commit cleanly with the workspace's active `verifyCommand`. Runs BEFORE `openPr` so the
   * PR workflow sees the attestation immediately. Auth/scope failures warn once and fail open.
   */
  private async maybePublishVerificationStatus(
    key: string,
    detail: Awaited<ReturnType<WatcherDeps['core']['getTask']>>,
    delivery: DeliverySummary,
    profile: Workspace,
    provider: DeliveryProviderApi,
    remote: RemoteRef,
    pr: PrObservation | null,
    observed: ObservedCheck[] | undefined,
  ): Promise<void> {
    if (!provider.publishCommitStatus) return;
    const headSha = delivery.approvedHeadSha ?? null;
    if (!headSha || !FULL_SHA.test(headSha)) return;
    if (typeof delivery.submissionId !== 'number' || detail.submission?.id !== delivery.submissionId) return;
    if (pr?.headSha && pr.headSha.toLowerCase() !== headSha.toLowerCase()) return;
    const requiredCommand = profile.verifyCommand?.trim() ?? null;
    if (!requiredCommand) return;
    const proven = findProvenVerification(detail, headSha, requiredCommand);
    if (!proven) return;
    const statusKey = `${detail.workspace}\0${headSha.toLowerCase()}`;
    if (this.publishedStatuses.has(statusKey)) return;
    if (remote.provider === 'github' && observed?.some((o) => o.name === LOCAL_CI_STATUS_CONTEXT && o.state === 'passing')) {
      this.publishedStatuses.add(statusKey);
      return;
    }
    const description = isDaggerCommand(proven.label)
      ? `Local Dagger CI passed (${key})`
      : `Local CI passed (${key})`;
    try {
      await provider.publishCommitStatus(remote, headSha, {
        context: LOCAL_CI_STATUS_CONTEXT,
        state: 'success',
        description,
      });
      this.publishedStatuses.add(statusKey);
      this.deps.console.log(`[watcher] ${key}: published ${LOCAL_CI_STATUS_CONTEXT} status for ${headSha.slice(0, 7)}`);
    } catch (err) {
      if (err instanceof ProviderHttpError && AUTH_STATUSES.has(err.status)) {
        this.warnOnce(
          `publish-status-auth:${detail.workspace}`,
          `[watcher] ${detail.workspace}: could not publish ${LOCAL_CI_STATUS_CONTEXT} commit status (${err.message}) — falling back to full host CI`,
        );
      } else {
        this.deps.console.warn(
          `[watcher] ${key}: could not publish ${LOCAL_CI_STATUS_CONTEXT} commit status (${err instanceof Error ? err.message : String(err)}) — continuing`,
        );
      }
    }
  }

  /**
   * Open the delivery's PR (title `<KEY>: <title>`, body = the worker's result summary). Returns
   * null when the host already has an open PR for the branch (picked up by the next poll's search)
   * or when creation failed — a failure is logged with the credential hint and backs the task off;
   * the board's "Open PR" link stays the manual fallback. Accepted race: a cancel landing between
   * `getTask` and `openPr` in the same tick can still open a PR; the follow-up `recordDeliveryCheck`
   * then skips on the status mismatch.
   */
  private async openPr(
    key: string,
    detail: Parameters<typeof renderSection>[0] & { links?: ReadonlyArray<{ kind: string; label: string; url: string | null }> },
    workspace: string,
    provider: DeliveryProviderApi,
    remote: RemoteRef,
    branch: string,
    cred: { envVar: string; base: string },
  ): Promise<PrObservation | null> {
    const summary = escapeMarkers(detail.resultSummary?.trim() ?? '') || 'Implementation approved on the AgentFactory board.';
    try {
      // the workspace's configured base branch (AF-151); unset = the provider looks up the host default
      const ws = (await this.deps.core.listWorkspaces()).find((w) => w.name === workspace);
      const base = ws ? effectiveWorkspaceProfile(ws, null).baseBranch.value : null;
      const workItemIds = remote.provider === 'azdo' ? extractAdoWorkItemIds(detail) : [];
      const opened = await provider.openPullRequest(remote, {
        branch,
        base,
        title: `${key}: ${detail.title}`,
        body: withSection(`${summary}\n\n---\nOpened by AgentFactory for ${key} after its implementation review was approved.`, renderSection(detail) ?? ''),
        ...(this.config.draftPullRequests ? { draft: true } : {}),
        ...(workItemIds.length > 0 ? { workItemIds } : {}),
      });
      this.deps.console.log(opened
        ? `[watcher] ${key}: opened PR ${opened.id} (${opened.url})`
        : `[watcher] ${key}: a PR for ${branch} already exists — picking it up on the next poll`);
      return opened;
    } catch (err) {
      this.noteFailure(key, err, cred, 'opening the PR', { scope: this.pauseScopeFor(remote), workspace });
      return null;
    }
  }

  /**
   * Keep the board-managed section of an open PR's body current: rewrite only the text between the
   * markers (or append the section once) when it differs from the task. Best-effort — a failed
   * PATCH is logged and retried on the next poll; it never backs off or bounces the delivery.
   */
  private async syncPrBody(
    key: string,
    detail: Parameters<typeof renderSection>[0],
    provider: DeliveryProviderApi,
    remote: RemoteRef,
    pr: PrObservation,
  ): Promise<void> {
    if (pr.body === undefined) return; // the host did not report a body: nothing safe to rewrite
    const next = syncedBody(pr.body, detail, provider.maxBodyLength);
    if (next === 'current') return;
    if (next === 'no-room') {
      this.deps.console.warn(`[watcher] ${key}: the PR body of ${pr.id} has no room for the AgentFactory section within ${provider.maxBodyLength} characters — left unchanged`);
      return;
    }
    try {
      await provider.updatePullRequestBody(remote, pr.id, next);
      this.deps.console.log(`[watcher] ${key}: updated the AgentFactory section of PR ${pr.id}`);
    } catch (err) {
      this.deps.console.warn(`[watcher] ${key}: could not update the PR body of ${pr.id} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /**
   * Merge the PR at the approved head (config.mergePullRequests, providers that can). Only the
   * exact commit the human approved is merged: an unknown approved head (an approval from before
   * revisions were recorded) or a PR head that moved past it is left for a human. A refusal is
   * warned once per reason and retried next poll; an HTTP failure backs the task off.
   */
  private async mergePr(
    key: string,
    workspace: string,
    provider: DeliveryProviderApi,
    remote: RemoteRef,
    pr: PrObservation,
    approvedHeadSha: string | null,
    cred: { envVar: string; base: string },
  ): Promise<void> {
    if (pr.draft || !this.config.mergePullRequests || !provider.mergePullRequest) return;
    if (!approvedHeadSha) {
      this.warnOnce(`merge:${key}:unknown`, `[watcher] ${key}: checks passed on PR ${pr.id}, but the approved head is unknown — not merging it; merge it on the host`);
      return;
    }
    if (!pr.headSha || pr.headSha.toLowerCase() !== approvedHeadSha.toLowerCase()) {
      this.warnOnce(`merge:${key}:${pr.headSha}`, `[watcher] ${key}: PR ${pr.id} head ${pr.headSha?.slice(0, 7) ?? 'unknown'} is not the approved head ${approvedHeadSha.slice(0, 7)} — not merging it`);
      return;
    }
    try {
      const outcome = await provider.mergePullRequest(remote, pr.id, { headSha: approvedHeadSha, method: this.config.mergeMethod });
      if (outcome.merged) this.deps.console.log(`[watcher] ${key}: merged PR ${pr.id} at the approved head ${approvedHeadSha.slice(0, 7)}`);
      else this.warnOnce(`merge:${key}:${outcome.reason}`, `[watcher] ${key}: could not merge PR ${pr.id} (${outcome.reason}) — left for a human`);
    } catch (err) {
      this.noteFailure(key, err, cred, 'merging the PR', { scope: this.pauseScopeFor(remote), workspace });
    }
  }

  private mergeConflictBody(prUrl: string, branch: string, detail: string | null): string {
    const problem = detail ? `\nMerge conflict detail: ${detail}` : '';
    return `PR: ${prUrl} (open, head ${branch})${problem}\n\nResolve the conflict: merge latest base branch into ${branch}, fix the conflicts, run verification, and push to the SAME branch - do not open a new PR.`;
  }

  private ciFailureBody(prUrl: string, branch: string, failing: DeliveryFailingCheck[], errors: string[]): string {
    const list = failing.map((f) => `- ${f.name}${f.url ? ` — ${f.url}` : ''}`).join('\n');
    // The concrete errors behind the red checks (build-log issues / check output) — this is what the
    // fixing worker acts on, so it doesn't have to go dig the CI log itself.
    const errorBlock = errors.length ? `\n\nBuild errors:\n\`\`\`text\n${errors.join('\n')}\n\`\`\`` : '';
    const instruction = 'The branch and PR still exist. Fix the failures and push to the SAME branch — do not open a new PR.';
    return `PR: ${prUrl} (open, head ${branch})\nFailing checks:\n${list}${errorBlock}\n\n${instruction}`;
  }

  /** Persist the failed poll as a provider revision observation, so the board shows unknown
   *  freshness during the outage (core keeps the known head: a proven mismatch stays stale), unless
   *  the delivery episode the poll started for has since changed.
   *  Best-effort — the backoff above already handles the retry. */
  private async recordCheckFailure(key: string, err: unknown, status: Status, delivery: DeliverySummary, fence: { readStartedAt: string; readTicket?: RevisionReadTicket; postMergeAttempt?: number }): Promise<void> {
    try {
      await this.deps.core.recordDeliveryCheckFailure(key, {
        error: `provider check failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500),
        // fenced to the episode this poll was started for: a slow failure must not mark a newer
        // approval's freshness unknown
        expected: { status, branch: delivery.branch, prUrl: delivery.prUrl, stateChangedAt: delivery.stateChangedAt },
        ...(delivery.submissionId !== undefined ? { submissionId: delivery.submissionId } : {}),
        ...fence,
      });
    } catch (recordErr) {
      this.deps.console.warn(`[watcher] ${key}: could not record the failed provider check (${recordErr instanceof Error ? recordErr.message : String(recordErr)})`);
    }
  }

  private noteFailure(
    key: string,
    err: unknown,
    cred?: { envVar: string; base: string },
    what = 'provider check',
    ctx?: { scope?: string | undefined; workspace?: string | undefined },
  ): void {
    const { console, now } = this.deps;
    if (err instanceof ProviderHttpError && err.pauseUntilMs !== null) {
      const scope = ctx?.scope ?? 'global';
      const next = Math.max(this.pausedUntil.get(scope) ?? 0, err.pauseUntilMs);
      this.pausedUntil.set(scope, next);
      console.warn(`[watcher] rate limited (${scope}) — pausing polling for this scope until ${new Date(next).toISOString()}`);
      return;
    }
    if (ctx?.workspace && err instanceof ProviderHttpError && (err.status === 401 || err.status === 403)) {
      this.evictCommandToken(ctx.workspace);
    }
    const level = (this.backoffLevel.get(key) ?? 0) + 1;
    this.backoffLevel.set(key, level);
    const delayMs = Math.min(this.config.pollSeconds * 2 ** level, this.config.maxBackoffSeconds) * 1000;
    this.backoffUntil.set(key, now() + delayMs);
    // An auth failure won't heal on retry — name the exact env var to set so the operator can act.
    const authHint =
      cred && err instanceof ProviderHttpError && AUTH_STATUSES.has(err.status)
        ? ` — set a valid credential in ${cred.envVar} (or the shared ${cred.base}) and restart the watcher`
        : '';
    console.warn(
      `[watcher] ${key}: ${what} failed (${err instanceof Error ? err.message : String(err)})${authHint} — backing off ${Math.round(delayMs / 1000)}s`,
    );
  }
}
