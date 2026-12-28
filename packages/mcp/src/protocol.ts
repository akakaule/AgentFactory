import { MAX_SPEC_CRITERIA, isDaggerCommand } from '@agentfactory/core';

/**
 * The worker protocol delivered as data in the claim payload — computed fresh by the
 * server on every claim, so it can never go stale the way a tool description does.
 * The agent follows these steps verbatim instead of re-deriving conventions from prose.
 *
 * One shape per stage: doc stages (description/plan) carry no git at all — their
 * deliverable travels through submit_result fields; only the implementation stage
 * gets a branch and worktree.
 */
export type Protocol =
  | { version: number; stage: 'description' | 'plan'; setup: string[]; finish: string[]; blocked: string }
  | { version: number; stage: 'implementation'; branch: string; worktree: string; setup: string[]; finish: string[]; blocked: string };

export const PROTOCOL_VERSION = 13;

/** v11: how to stop for a human decision. The question's options render on the board's Needs-you
 *  view; the human's answer comes back as a `feedback` activity on the reclaim. */
export const BLOCKED_PROTOCOL =
  'If you cannot continue without a human decision (an ambiguous requirement, a trade-off the spec does not settle), do not guess: call update_status with { status: "blocked", note: one-line reason, decision: { question, options: 2-4 concrete choices as { id, label, detail }, recommended: the id you would pick } }, then exit. Use `decision` only for a real choice; for a missing permission or credential pass just the note. On a reclaim, a `feedback` activity that answers your question is binding: follow it.';

export type ProtocolInput =
  | {
      stage: 'description'; repoPath: string; key: string;
      /** The task arrived with acceptance criteria its author wrote (not the placeholder): the spec
       *  writer keeps them instead of writing a fresh, larger set. */
      existingCriteria?: boolean;
    }
  | { stage: 'plan'; repoPath: string; key: string }
  | {
      stage: 'implementation';
      repoPath: string;
      key: string;
      branch: string;
      /** true ⇒ branch named this claim (first claim / legacy) ⇒ create with `-b`. */
      branchCreated: boolean;
      /** Pinned workers use constrained server-side Git operations. */
      managedGit?: boolean;
      /** What a FIRST claim branches from (latest default branch); ignored on a reclaim. */
      base?: { ref: string; fetch: boolean };
      /** Per-workspace verification command; when set it must pass before push (see git.ts/submitResult). */
      verifyCommand?: string | null;
      /** v8: the task's acceptance criteria (core's parseAcceptanceCriteria) — the submit step asks
       *  for one claim per id. Omitted/empty ⇒ no claims asked for. */
      criteria?: Array<{ id: string; name: string | null }>;
      /** v9: Task Intelligence skipped the spec stage, so the task still has the placeholder
       *  criteria — the worker writes them and submits them as `acceptanceCriteria`. */
      defineCriteria?: boolean;
      /** v12: task came from an Azure DevOps work item (`AB#<id>:`): ask for a brief non-technical
       *  `stakeholderSummary` in the User Story's language for the ADO close comment. */
      adoLinked?: boolean;
    };

/** Board text fields (spec, acceptance criteria, plan, summary) are rendered with the board's own
 *  wrapping; prose broken at a column width shows up there as a ragged narrow block. */
export const NO_HARD_WRAP =
  'Write prose as flowing text and do NOT hard-wrap it at a column width: a newline only ends a paragraph, a list item or a heading — the board wraps lines itself.';

/** Keep result summaries scannable for the human reviewer; details already live in spec, diff,
 *  per-criterion claims, and verification. */
export const CONCISE_SUMMARY =
  'Keep `summary` short and concise (2–4 sentences or brief bullets): state what changed and any caveat or action needed from the human; do not restate the full spec, diff, or per-criterion claims.';

/** Non-technical summary written back to Azure DevOps User Stories on completion (v12). */
export const STAKEHOLDER_SUMMARY =
  'For `stakeholderSummary`, write 2–4 plain-language sentences for non-technical Azure DevOps User Story readers explaining what changed for users or the business and any non-technical follow-up needed, in the same language as the User Story (e.g. Danish if the story is in Danish) — avoid code, database, class, file, or test/TDD jargon.';

/** Spec writers tend to inflate a task: extra criteria for docs, evidence and polish nobody asked for
 *  make the implementation slower and the review stricter than the task warrants. */
export const PROPORTIONATE_SPEC =
  'Keep the spec and criteria proportionate to the task: say what to change and how to tell it is done, nothing more. Do not add criteria for work the task did not ask for (extra docs, benchmarks, captured evidence, refactors, follow-up hardening); note such ideas in the summary instead. ' +
  `Write as few acceptance criteria as cover what was asked — at most ${MAX_SPEC_CRITERIA} acceptance criteria; fold related checks into one criterion rather than splitting them.`;

/** The author already wrote acceptance criteria: they are the definition of done, not a draft. */
export const KEEP_EXISTING_CRITERIA =
  'This task already has acceptance criteria from its author: keep them as the criteria, with their number and scope. Only sharpen what would block implementing or checking them (an ambiguous term, a missing expected value), and add a criterion only for a requirement the spec states that none of them covers. ' +
  `Do not grow the list past ${MAX_SPEC_CRITERIA}; if the author wrote more, keep theirs as written.`;

/** The board numbers acceptance criteria AC1…ACn by list position and names each by its prefix. */
export const NUMBERED_CRITERIA =
  'Write the acceptance criteria as a numbered list, one verifiable criterion per item, each starting with a short name and a dash (`4. Race — two supervisors …`).';

// Forward slashes only: Windows backslash paths lose their backslashes when the
// agent pastes them into a POSIX shell; git accepts / on every platform.
const fwd = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

// Defense-in-depth: the base ref is server-resolved (already validated in git.ts), but the
// same ref discipline costs nothing — no leading '-', no '..', conservative charset.
const SAFE_REF = /^(?!-)(?!.*\.\.)[\w./-]+$/;

export function buildProtocol(input: ProtocolInput): Protocol {
  if (input.stage === 'description') {
    return {
      version: PROTOCOL_VERSION,
      stage: input.stage,
      setup: [],
      finish: [
        'Write the spec: rewrite the task intent into a spec precise enough to implement directly — implementation follows this stage with no separate plan (preserve any source-reference lines, e.g. an ADO work-item link, at the top) — and objectively verifiable acceptance criteria.',
        PROPORTIONATE_SPEC,
        ...(input.existingCriteria ? [KEEP_EXISTING_CRITERIA] : []),
        NUMBERED_CRITERIA,
        NO_HARD_WRAP,
        CONCISE_SUMMARY,
        'Do NOT touch the repository — no branch, no worktree, no code changes.',
        'Call submit_result with { summary, claimAt: the claimedAt value from this claim, spec, acceptanceCriteria }.',
      ],
      blocked: BLOCKED_PROTOCOL,
    };
  }
  if (input.stage === 'plan') {
    return {
      version: PROTOCOL_VERSION,
      stage: input.stage,
      setup: [],
      finish: [
        `Read the workspace repository at ${fwd(input.repoPath)} (read-only) to ground the plan in the real code.`,
        'Write a step-by-step implementation plan: the files to change, the approach, and a test plan.',
        NO_HARD_WRAP,
        CONCISE_SUMMARY,
        'Do NOT create a branch or worktree, and make no commits.',
        'Call submit_result with { summary, claimAt: the claimedAt value from this claim, plan }.',
      ],
      blocked: BLOCKED_PROTOCOL,
    };
  }
  const { stage, repoPath, key, branch, branchCreated } = input;
  const worktree = `${fwd(repoPath)}/.worktrees/${key}`;
  const wt = `"${worktree}"`; // quoted in commands so paths with spaces survive
  const setup: string[] = [];
  // The default branch a new task branch starts from, when one was resolved (fetch first so
  // origin/<default> is current); without it the branch starts from current HEAD — never block.
  const base = input.base && SAFE_REF.test(input.base.ref) ? input.base : undefined;
  if (base?.fetch) setup.push('git fetch origin');
  if (branchCreated) {
    setup.push(base ? `git worktree add ${wt} -b ${branch} ${base.ref}` : `git worktree add ${wt} -b ${branch}`);
  } else {
    // Reuse the branch a prior claim named — normally it already exists (its PR is open), so
    // adding a worktree on it updates the same PR. The reuse attempt comes first so a real reclaim
    // keeps its existing commits untouched (re-creating would discard the open PR's work). Its
    // local copy may be gone while origin still has it (a cancelled task's checkout is removed):
    // after the fetch above, git restores it from origin/<branch> in that same first command.
    // And it may exist nowhere: the name is persisted at claim time, BEFORE the agent runs
    // `git worktree add -b`, so a first claim that died in between never created it, and a
    // cancelled task's unpushed branch was deleted. Fall back to creating it — from the default
    // branch like a first claim, not from whatever the main checkout has checked out — so a
    // reclaim recovers instead of stranding on `fatal: invalid reference`.
    setup.push(`git worktree add ${wt} ${branch} || git worktree add ${wt} -b ${branch}${base ? ` ${base.ref}` : ''}`);
  }
  // Verify-before-handoff runs inside the worktree, so it must come BEFORE the worktree is removed.
  // Without a workspace command, discover the CI checks instead of omitting gates such as Prettier.
  const verify = input.verifyCommand && input.verifyCommand.trim().length > 0 ? input.verifyCommand.trim() : null;
  // v10: a managed-git worker runs it through task_git verify, which records the run and binds it to
  // the submission at submit — so there is no outcome for the worker to report.
  const daggerVerify = isDaggerCommand(verify);
  const daggerHint = daggerVerify
    ? ' This runs the containerized Dagger CI pipeline (use fast local unit tests while iterating, then commit cleanly and let Dagger verify the full Linux CI gate).'
    : '';
  const verifyStep = verify && input.managedGit
    ? `Call task_git with { action: "verify" } to run \`${verify}\` in the worktree after committing; it MUST pass before you push.${daggerHint} The board records the run and binds it to your submission. If it fails, fix, commit and verify again.`
    : verify
    ? `Run \`${verify}\` from the worktree root; it MUST pass before you push.${daggerHint} Report its outcome via submit_result \`verification\`.`
    : 'Read the repository CI workflow and run its locally runnable checks from the worktree root, including lint, formatting and type checks when configured, plus the repo tests and build. All must pass before you push; report any CI-only checks you could not run in the result.';
  // v13: a failed task_git verify also shows whether the base commit fails.
  const olderFailure = 'Say that a failure is older than your change only when it was shown on the base commit.';
  // v7: no PR step. The worker pushes before review; the watcher opens the PR after the
  // implementation review is approved (GitHub and Azure DevOps alike).
  // v8: one claim per acceptance criterion rides the submit; the review panel shows it per criterion.
  // v9: a skipped spec stage leaves placeholder criteria — the worker writes them, then claims them.
  const criteria = input.defineCriteria ? [] : input.criteria ?? [];
  const submitWith = [
    'claimAt (the claimedAt value from this claim)',
    'a branch link (label = the branch name)',
    ...(verify && !input.managedGit ? ['the `verification` outcome'] : []),
    'best-effort metrics (fallback when the run is not measured)',
    ...(input.adoLinked
      ? ['`stakeholderSummary`: a brief (2–4 sentences) non-technical summary in the User Story\'s language for the Azure DevOps work-item comment']
      : []),
    ...(input.defineCriteria
      ? [
        '`acceptanceCriteria`: the numbered criteria you wrote before coding',
        '`criteria`: one `{ id, claim }` per criterion you wrote (AC1…ACn in your list\'s order), a sentence on how the change meets it and which test proves it',
      ]
      : criteria.length > 0
        ? [`\`criteria\`: one \`{ id, claim }\` per acceptance criterion, a sentence on how the change meets it and which test proves it. Ids: ${criteria.map((c) => (c.name ? `${c.id} ${c.name}` : c.id)).join(', ')}`]
        : []),
  ];
  const defineCriteriaStep = input.defineCriteria
    ? [`Task Intelligence rated this task simple, so it skipped the spec stage and its acceptance criteria are still a placeholder. Before you write code, write 2–5 acceptance criteria that say what done means for this task; the reviewer checks your work against them. ${NUMBERED_CRITERIA}`]
    : [];
  return {
    version: PROTOCOL_VERSION,
    stage,
    branch,
    worktree,
    setup: [
      ...(input.managedGit ? [
        'Call task_git with { action: "prepare" } before touching code. Use task_git status, diff, and log for Git inspection; shell Git permissions are not required. Run code edits, tests and builds in the assigned worktree.',
        'On every reclaim inspect status and diff first. Preserve and understand existing edits before committing them; never blindly commit a previous worker\'s changes. Once clean, call task_git merge_default to fetch and merge origin\'s default branch into this task branch.',
        'If merge_default or status reports a merge in progress, inspect the conflicts, resolve files using ordinary edits, inspect diff, then call continue_merge with a Conventional Commit message. Resume the existing merge after an interruption. Do not push or clean up until the merge is finished. Re-run verification after reconciliation.',
        'A failed or missing review is not new code feedback. Inspect the current implementation against the task acceptance criteria and curated feedback, complete any remaining work, verify it, and submit for a fresh review. Do not stop solely because the previous review execution failed.',
      ] : setup),
      'Install dependencies inside the task worktree before building or testing. For an npm repository with package-lock.json, run `npm ci --cache .npm-cache` from the worktree root (keep .npm-cache/ ignored). Do not inherit node_modules or workspace-package links from the parent checkout, and do not repair them with manual junctions. Verify local workspace packages resolve inside this worktree; for projects consuming compiled workspace exports, build before running tests.',
      ...defineCriteriaStep,
    ],
    finish: [
      input.managedGit ? 'Inspect task_git status and diff, then call task_git with { action: "commit", message: "<Conventional Commit message>" } to commit the reviewed work inside the assigned worktree.' : 'Commit all work inside the worktree.',
      `${verifyStep} ${olderFailure}`,
      input.managedGit ? 'Call task_git with { action: "push" } after verification passes.' : `git push -u origin ${branch}`,
      input.managedGit ? 'Return to the repository root, then call task_git with { action: "cleanup" } to remove the published task worktree.' : `git worktree remove ${wt} && git worktree prune`,
      `Call submit_result with ${submitWith.slice(0, -1).join(', ')} and ${submitWith.at(-1)!}. ${CONCISE_SUMMARY}${input.adoLinked ? ` ${STAKEHOLDER_SUMMARY}` : ''} Do not open a pull request: the board opens it after the implementation review is approved.`,
    ],
    blocked: BLOCKED_PROTOCOL,
  };
}
