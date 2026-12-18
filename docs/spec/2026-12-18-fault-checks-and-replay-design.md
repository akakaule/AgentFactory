# Permanent checks from faults, and replay of past tasks

**Date:** 2026-12-18
**Status:** Draft for review. Design only; nothing here is built. The owner confirmed on 2026-12-18 that replay is advice and not a gate, and that review replay comes first; section 17 marks both. Everything else is proposed.
**Companion:** the design *Feedback after deployment* (same date) defines the fault record this one builds on: a signal, its candidate changes, and the fault task opened for it.

## 1. Why

Two things are missing once a fault can be traced to a task.

- **A fixed fault can come back.** The only memory of it is a done task. Nothing lasting says "this broke once, check it".
- **Instructions change without evidence.** A worker prompt, the protocol text, a board-edited agent prompt, a workspace policy, the reviewer prompt or a model setting takes effect for every task at once. Today the change is judged by reading the text. Nothing shows whether results got better or worse.

The public playbook this draws on (the Test stage of <https://claude.com/resources/articles/the-ai-native-sdlc-playbook>) gives two rules: every production incident gets a permanent check, and a set of 20 to 50 real recent tasks, each a prompt plus checks, is run again whenever the agent's configuration changes. Both are used here as input. Three things differ in AgentFactory:

- rules are enforced by the state machine in core, not by what an agent was told;
- there are three engines, so nothing may depend on one engine's features;
- instructions live in several places, and some are edited live on the board with no pull request to hang a check on.

## 2. What exists today

Checked on `main` at `bd92a52`.

**Where a session's instructions come from**

| Source | Where | Changed by |
|---|---|---|
| Protocol text: the setup and finish steps in each claim | `buildProtocol` in `packages/mcp/src/protocol.ts` (`PROTOCOL_VERSION` 12). Built on every claim, never stored. | Pull request |
| The worker prompt | `buildWorkerPrompt` in `packages/dispatcher/src/claude.ts`, one fixed string | Pull request |
| The reviewer prompts | Built in `packages/reviewer/src/review.ts` | Pull request |
| Agent prompts | `agent_prompts` in `app_kv`, with per-workspace overrides in `workspace.prompt_overrides`. Keys: `worker.description`, `worker.plan`, `worker.implementation`, `reviewer`, `delivering-evaluator`. | Edit on the board. Overwritten in place, no history. |
| Workspace policy | `workspace.policy`. Reaches the worker in the claim and the reviewer in its prompt. | Edit on the board |
| Engine, model and effort | `agent_models`, per stage and per reviewer, with workspace overrides | Edit on the board |

The command files under `.claude/commands` are for interactive use. The supervisors do not call them.

**What is recorded**

- **Nothing records which instructions a session ran with.** There is no hash and no version on an execution, a metric or a review. `task_execution` has no engine, model or effort. `task_metric` has the model but no execution id.
- A done task keeps its title, spec and acceptance criteria as text, a snapshot of the spec and criteria from before the spec stage rewrote them, the base and head commit of every submission, its review comments and its cost rows. The merge commit is not stored; the companion design adds it.

**Checks**

- A workspace can set a `verifyCommand`. `task_git verify` runs it and records a `task_verification` row. A submit in such a workspace needs a proven run or a stated verification. For a Dagger command the run happens in a detached snapshot of the commit.
- A review is a list of findings, each with a severity and the criteria ids it puts at risk (`AC<n>`). A criterion is clear when no finding cites it. The reviewer never states "met".

**Isolation**

- No harness runs a second board. The server takes a port and a database path, so one can be started.
- Approving on a workspace whose origin is not a recognised git host goes straight to `done`: no delivery, no pull request, no watcher.
- The dispatcher puts the workspace's git credential and `GH_TOKEN` into the worker's environment. Workers have no dry-run mode.

**Precedent.** `npm run failure-triage:eval` already judges a rule set on frozen cases, with a tuning part and a held-out part.

## 3. Non-goals

- **No model-graded quality score as the verdict.** Checks that a script can run come first, a review by a fixed reviewer second.
- **Replay does not block anything.** It is advice: it reports, and a person decides. Confirmed 2026-12-18.
- **Replay cases are not committed to git.** They hold task text from real workspaces and stay in the board's database.
- **Not a model benchmark.** The set can be run per engine, but its purpose is to judge a change to the instructions.
- **No replay of the spec stage yet.** A spec has no check a script can run.

# Part A. A fault becomes a check

## 4. Which check

When a fault task is closed, one of these exists, in this order of preference:

| Kind | Use when | Who writes it | How the board knows |
|---|---|---|---|
| **Regression test** in the target repository | The fault can be reproduced by a test | The fault task's worker, before the fix | A recorded run that was red before the fix and green after it (section 5) |
| **Standing check**: a sentence the reviewer judges on later reviews in that workspace | No test can express it: a missed migration step, a contract with another system, a rule about what may be logged | The worker proposes it, a person accepts it | An entry with an id in the workspace's standing checks (section 6) |
| **External check**: an alert, a pipeline smoke test, a lint rule elsewhere | The check belongs outside the repository | A person | A link and a note |
| **None** | Nothing sensible can be checked | A person, with a reason | The reason |

## 5. The regression test and its proof

The fault task's acceptance criteria start with a fixed first item, written by its spec stage: *a test that reproduces the fault is added and fails on the commit before the fix.* If the worker cannot make it fail, it stops without changing product code, as the audit loop's rule for "not reproduced" already says, and blocks with a decision for the person.

A worker saying "I saw it fail" is a claim. The board gets proof from a new action on the worker's git tool, `task_git prove_regression { command, testPaths }`:

1. It requires a clean worktree at head `H`.
2. It creates a detached snapshot at the base commit `B`, the merge base with the default branch. The snapshot mechanism exists for Dagger verification.
3. It copies only `testPaths` from `H` into the snapshot and runs `command`. The run must exit non-zero.
4. It runs `command` in a snapshot at `H`. The run must exit zero.
5. It records one `task_verification` row of kind `regression`. The status is `passed` only when step 3 was red and step 4 was green. The log holds the tail of both runs.

- A red run at the base proves that something failed, not that the fault did. The tail of that run is shown to the reviewer and to the person, and the review of a fault task is asked whether it shows the fault.
- It is a board tool, so it works the same with every engine.
- It is useful beyond faults: any bug task can use it, including the audit loop's "regression test first" rule.

## 6. Standing checks

A standing check is one sentence that can be judged from a diff, for example *a change to the order schema also updates the export mapping*.

**Where it lives.** A settings document, `standing_checks`, keyed by workspace. Each entry: `{ id, text, paths, fromTask, addedAt, retiredAt }`. Ids are `SC1`, `SC2`, … and are never reused. `paths` is an optional glob that limits where the check applies.

**How it reaches a session.**

- The worker gets the active checks in its claim, next to the policy, and treats them as binding.
- The reviewer gets them in a block of their own, limited to checks whose `paths` match the diff.
- A finding may cite `SC<n>` where today it may cite only `AC<n>`.
- The review brief shows standing checks as rows beside the criteria. A check is clear unless a finding cites it, and a cited check with an `error` finding holds back auto-approve the way a criterion does.

**Who may write one.** Only a person adds, edits or retires a standing check. The fault task's worker proposes one in its submission, and the person approving accepts it, edits it or declines.

**Why not append to the workspace policy.** Policy is free text. It has no id to cite, no record of where a sentence came from and no way to retire one.

**Limits.** Every sentence is paid for on every review, so:

- at most 20 active checks per workspace;
- each check shows how many findings cited it;
- a check that no finding cited in six months is put forward for retirement.

Adding a standing check changes the reviewer's instructions. It is therefore itself a change that replay can judge (part B): does the new sentence start flagging changes that were accepted and ran quietly?

## 7. How the board knows the check exists

The fault's signal gets a `check` record, one of:

- `{ kind: "test", verificationId, testPaths }`
- `{ kind: "standing", id }`
- `{ kind: "external", url, note }`
- `{ kind: "none", reason }`

**Approving the implementation of a fault task is refused without one.** For `test`, core looks for a passed regression verification bound to the approved submission. The other three come from the person, in the same dialog that asks which candidate caused the fault. The rule sits in the approval op, so it holds whatever an agent was told.

Two measures follow:

- **Faults by check kind**, per workspace. A high share of `none` says the rule is being waved through.
- **Repeat faults.** A new signal whose fingerprint belongs to a closed fault with a deployed fix is flagged as a repeat when it arrives, and links the earlier fault task and its check. A repeat means the check was missing or did not hold.

# Part B. Replay

## 8. What replay answers

*If these instructions had been in force, would past tasks have come out at least as well, and at what cost?* The answer comes before the instructions are used on real work.

There are two kinds of case because there are two kinds of instruction.

| Kind | Input | Question | Cost |
|---|---|---|---|
| **Review case** | A diff that was submitted, with the task's criteria | Does the reviewer flag what it should and pass what it should? | One read-only session. Nothing is pushed. |
| **Implementation case** | A task as the worker got it, and the repository as it was before the change | Does the worker reach a result that passes the checks? | A worker session and a review. Needs a sandbox. |

## 9. A replay case

A case is a frozen copy, not a pointer. Tasks are archived and deleted, and a case has to mean the same thing next year. Cases live in a `replay_case` table on the board.

| Field | Content |
|---|---|
| `kind` | `review` or `implementation` |
| `workspace`, `sourceTask` | Where it came from |
| `base` | The commit to start from: the parent of the change's merge commit, which is the default branch just before the change landed. It stays reachable for good, unlike a branch head after a squash merge. |
| `brief` | Title, spec and acceptance criteria as the implementation worker received them, plus the workspace policy at admission |
| `acceptedChange` | The merge commit. A reference, and the source of the accepted tests. |
| `checks` | The verify command. Fail-to-pass tests: the test files the accepted change added, used only when the person admitting the case marks them as independent of the accepted implementation's internals. The files the accepted change touched, for information. |
| `diff`, `expected` | Review cases only. The diff as patch text, so a submission that was never merged can be a case. `expected` is `must_pass`, or `must_flag` with one sentence saying what should be found and, where known, the criterion. |
| `baseline` | Cost, attempts and review rounds of the original run |
| `origin` | `accepted`, `sent_back` or `fault` |
| `engines` | The engines the source workspace allows. A case is never replayed on an engine its workspace does not use, because that would send its code to another provider. |
| `admittedBy`, `admittedAt`, `retiredAt` | A case is admitted by a person |

## 10. Where cases come from

The board suggests, and a person admits.

| Origin | Suggested from | Becomes |
|---|---|---|
| `accepted` | Changes the production mark calls `quiet`. Where a workspace has no deployment facts: merged, post-merge checks not red, not reopened, at least 14 days old. | An implementation case, and a `must_pass` review case |
| `sent_back` | A submission a person sent back with feedback after the AI review had found nothing | A `must_flag` review case. The person's feedback is the expected sentence. |
| `fault` | Every confirmed fault | Up to three cases (below) |

**This is how the companion design feeds this one.** A fault traced to a task gives:

1. A `must_flag` review case: the diff of the change that caused it. Would the reviewer catch it now?
2. An implementation case: the original task's brief, with the fault's regression test added as a fail-to-pass check. Would the worker avoid the fault now?
3. An implementation case: the fault task itself.

**Rules for the set**

- **Size.** A `core` set of 20 to 30 implementation cases across workspaces, and 30 to 50 review cases, which are cheap.
- **Mix.** Once they exist, at least a third of the cases come from faults and send-backs. A set made only of accepted changes measures what already works.
- **Hermetic only.** The person admitting a case confirms that its verify command needs no outside service and that the work has no side effect beyond git.
- **Recent.** Prefer the last three months. Toolchains move, and an old change in a public repository may be in a model's training data.
- **Held out.** A third of each set is held out. Its per-case results are shown only for a run marked final, so instructions cannot be tuned to it case by case. The failure-triage evaluation works the same way.
- **Retired.** A case that errors twice in a row for a reason unrelated to the instructions (the base no longer builds) is flagged, and a person retires it.

## 11. Where it runs

Five requirements:

1. **No route to the real origin.** No remote URL and no credential.
2. **Not on the real board.** No real task, branch name, delivery or pull request.
3. **No knowledge of the future.** The repository must not contain the accepted change.
4. **The real code path.** The real dispatcher, MCP server and reviewer, or replay tests something else.
5. **Disposable.**

```mermaid
flowchart LR
  RC["Replay cases (real board)"] --> RUN["af replay"]
  RUN --> SO["Scratch origin per case: history up to base, local path"]
  RUN --> RB["Replay board: own port, fresh database, no watcher"]
  RB --> DISP["Dispatcher and reviewer with candidate instructions"]
  DISP --> SO
  DISP --> STOP["Tasks stop at in_review"]
  STOP --> SCORE["Scoring: verify, fail-to-pass tests, baseline review, cost"]
  SCORE --> RES["Run result (real board)"]
```

**The replay board.** A second board process on its own port with a fresh database. No watcher is started. The candidate agent prompts, workspace policy, standing checks and model settings are written into its settings. The protocol text and built-in prompts come from the build it runs: the branch under test, or `main` for the baseline.

**A replay task** on that board is an ordinary task: kind `code`, stage `implementation`, queued, with the case's brief. The state machine and the protocol run unchanged. The real board gets no new kind or status.

**A scratch origin per case.** A bare repository on local disk that holds only the history up to `base`, made by pushing `base` from a mirror into an empty repository as its default branch. The working clone's `origin` is that path.

- Workers fetch, branch and push as usual, against a local path.
- The accepted change is not in it.
- A local path is not a recognised git host, so nothing there can become a delivery or a pull request. Nothing in a replay approves anyway.

**No credentials.** The replay workspace has no PAT. The replay dispatcher starts from an allow-listed environment: no host token, no `GH_TOKEN`, no cloud credential, the git credential helper switched off, no terminal prompts, and a git URL rewrite that points the real origin's URL at the scratch path, so even a hard-coded URL stays local. Package registries stay reachable.

*Known limit.* On a workstation the operating system's credential store can still answer a git process that asks. The complete answer is to run replay workers as a user, in a container or on a machine that was never given a credential for the real origin (section 18, question 1). Until then the runner ends every run with a check on the real origin: replay tasks use their own key prefix, so a branch with that prefix on the real origin is proof of a leak, and the run fails loudly.

**Review cases need less.** A scratch checkout at `base` with the diff applied, and the reviewer's own prompt builder and engine runner called directly with the candidate instructions. No board, no dispatcher.

**Afterwards.** Tasks stop at `in_review`. The replay database and the clones are kept for a few days for reading transcripts, then deleted.

## 12. Scoring

### 12.1 An implementation case

Checked in this order. The first failure is the result.

| # | Check | Run by |
|---|---|---|
| 1 | The task reached review within its attempt budget. Otherwise `not_finished`: blocked, skip-listed or timed out. | The replay board's state |
| 2 | The verify command passes on the submitted head | The runner, in a snapshot. The worker's own verification is not trusted for the score. |
| 3 | The fail-to-pass tests pass when copied onto the submitted head, if the case has them | The runner |
| 4 | No existing test file was deleted | The runner |
| 5 | A review by the **baseline** reviewer has no `error` finding. The reviewer's instructions and model are the same in both arms, so a worker change is not judged by a reviewer that changed too. | One reviewer session |

The result is `pass`, `fail` with the step, or `error` for an infrastructure reason (clone, install, engine outage). Errors are reported and left out of the rate.

Recorded beside it: cost, tokens, wall time, attempts, and how far the changed files overlap the accepted change's.

A case whose original run needed a send-back is harder than one that passed first time. That is fine: both arms get the same brief.

### 12.2 A review case

- `must_flag` passes when the review has a finding of severity `error` or `warning`. Where the case names a criterion, the finding has to cite it.
- `must_pass` passes when the review has no `error` finding.

Reported as two numbers: the share of `must_flag` cases caught, and the share of `must_pass` cases wrongly stopped. Whether a finding's text matches the expected sentence is left to the person reading the misses. There is no judge model in the first cut.

### 12.3 A run

A run compares a candidate with a baseline on the same cases.

- **The baseline is cached** by instruction fingerprint (section 13) and run again only when `main`'s instructions change.
- **Noise.** Each case runs once. A case whose result differs between the two arms runs once more in both. A difference that holds twice is a **regression** (pass to fail) or a **gain** (fail to pass). The rest is noise and is reported as such.
- **The report:** pass counts for both arms, the regressions and gains with links to their transcripts, and the change in cost and time.
- **For the reader:** any regression needs a look. A cost rise above 20% with no gain is a regression too.

The person decides. The run is advice, not a gate (confirmed 2026-12-18).

## 13. Recording what ran

An **instruction fingerprint** is a hash over everything that shapes a session: the protocol text for the stage, the built-in worker or reviewer prompt, the board's agent prompt, the workspace policy, the active standing checks, and the engine, model and effort.

- The supervisor computes it at spawn. It is stored on the execution, with engine, model and effort, and on the review's marker line.
- A small history table keeps each fingerprint with a hash per part, so two fingerprints can be compared: *only the reviewer prompt changed*.

It has two uses.

- **Replay:** it names a run and keys the baseline cache.
- **The real board:** outcomes can be grouped by it. *Since this prompt changed, first-pass approval went from x to y.* With the companion design's measures the same grouping works for change failure rate.

Replay judges a change before it is used. The fingerprint lets production judge it afterwards.

## 14. When replay runs

| Change | How it is noticed | What runs |
|---|---|---|
| A pull request that touches the protocol text, the worker prompt or the reviewer prompts | The changed paths | Review replay when only reviewer files changed, otherwise the implementation `smoke` sample. Started by a person; the command prints a summary for the PR. |
| A board edit of an agent prompt, a workspace policy, a standing check or a model setting | *Try on the replay set* in the editor, which runs the draft and shows the result beside Save | That workspace's cases, or the `core` set for a global prompt |
| A new engine or model | By hand | The full set |
| A schedule, weekly | A timer | The full set on `main`. It catches drift that no instruction change explains, such as a CLI update. |

Replay needs the engines' logins, so it runs on the board's machine, not in hosted CI.

## 15. What it costs

- **Per case.** An implementation case costs about what the original implementation stage did: one worker run and one review. The board knows that figure for every case from its own cost rows.
- **The estimate.** Before a run the command adds up the baselines of the selected cases, prints the total and asks. `--budget` is a hard cap in USD: when it is reached no further case is queued and the run is reported as partial.
- **Two arms for the price of one.** The baseline is cached, so a candidate run costs one arm plus the reruns of the cases that differed.
- **Sizes.**

| Size | Cases | Used for |
|---|---|---|
| Review | All 30 to 50 review cases | Every change to reviewer instructions or standing checks |
| `smoke` | 8 implementation cases, spread over workspaces and origins | Every change to worker instructions |
| `full` | The whole `core` set, 20 to 30 | Before a release of the instructions, and weekly |

- **Illustration, with assumed prices, not measured ones.** At 2 USD per implementation case and 0.30 USD per review: a review run of 40 cases is about 12 USD, a `smoke` run about 18 USD, a `full` run of 25 about 58 USD. The real estimate comes from the cases' baselines.
- **Time.** The sum of the cases' durations divided by the number of workers at once. Replay competes with real work for the same engine quota, so it defaults to two workers and is best run off hours.
- **Cost is a result.** The change in cost is part of every report. Instructions that pass the same cases for a third more tokens have got worse.

## 16. How the two designs fit

| From *Feedback after deployment* | Used here for |
|---|---|
| A confirmed fault | A check (part A) and up to three replay cases (section 10) |
| The `quiet` production mark | Suggesting `accepted` cases |
| Change failure rate, split by approval | Grouped again by instruction fingerprint (section 13) |
| The fault task and its approval dialog | Where the check record is asked for (section 7) |

Part B does not wait for the companion design. Review cases from send-backs and accepted changes can be built from what the board holds today.

## 17. Decisions

Decisions 7 and 10 were confirmed by the owner on 2026-12-18. The others are proposed and open to review.

| # | Decision | Why | State |
|---|---|---|---|
| 1 | A regression test first, a standing check second, an external check third, none only with a person's reason | A test runs on every later change at no review cost. A sentence in a prompt is paid for every time and can be misjudged. | Proposed |
| 2 | The board proves red-then-green itself with `task_git prove_regression` | A worker's statement that the test failed is a claim. A recorded run is evidence, and it works with every engine. | Proposed |
| 3 | Approving a fault task is refused without a check record | The rule belongs in the approval op, not in a prompt. | Proposed |
| 4 | Standing checks are structured, cited by id, accepted by a person and capped | Free text in the policy cannot be cited, traced or retired, and grows without limit. | Proposed |
| 5 | A replay case is a frozen copy in the board's database, admitted by a person | Tasks change and disappear. Task text from real workspaces must not go into git. A person has to confirm a case is hermetic. | Proposed |
| 6 | A case starts from the parent of the merge commit | That commit stays reachable. A branch head does not survive a squash merge. | Proposed |
| 7 | Review replay is built first, implementation replay second, spec replay not yet | Review replay is cheap, needs no sandbox and answers the question that matters most while more approvals happen by rule. | **Confirmed 2026-12-18** for the order: review replay before implementation replay. Spec replay is still open (section 18, question 7). |
| 8 | Replay runs on a second board with scratch origins and no credentials, using the real dispatcher, MCP server and reviewer | It must not be able to touch real branches or pull requests, and it must test what production runs. | Proposed |
| 9 | Scoring is checks a script can run, then a fixed baseline reviewer. No judge model. | A score that changes with the judge cannot tell whether the instructions changed the result. | Proposed |
| 10 | A candidate is compared with a cached baseline, differences are run twice, and the result is advice | One run per case is noisy. A hard gate on a noisy number would block good changes and teach people to ignore it. | **Confirmed 2026-12-18**: replay is advice and not a gate. |
| 11 | Every real execution records what ran | Without it neither replay nor production can say which instructions produced a result. | Proposed |

## 18. Open questions for the owner

Settled on 2026-12-18 and no longer a question: replay stays advice and does not gate a saved prompt or a merge.

1. **Where do replay workers run?** The workstation with the environment measures of section 11, a separate OS user, a container, or the worker machine that holds no origin credentials. The last three close the credential-store gap.
2. **Budget and engines.** Is there a monthly ceiling for replay spend? Does a full run cover only the engines in the current settings, or every enabled engine?
3. **Which workspaces may be replayed at all?** A case re-sends a workspace's code and task text to a model. The design limits a case to the engines its workspace already uses; some workspaces may need to stay out entirely.
4. **Standing checks: per workspace only, or also global?**
5. **Is `none` with a reason enough to close a fault whose cause was confirmed,** or should the board insist on one of the other three kinds there?
6. **The held-out third.** With 20 to 30 cases it is small. Keep it, or hold out only review cases, where there are more?
7. **Spec-stage replay.** Leave it out, or add it later with a judged score, knowing that score is weaker than a test?

## 19. Tasks, in build order

Each is sized for one board task. "Companion" refers to the task list of *Feedback after deployment*.

| # | Task | Packages | Needs |
|---|---|---|---|
| 1 | Record what ran: engine, model, effort and the instruction fingerprint on each execution and review; the fingerprint history | core, dispatcher, reviewer, mcp | |
| 2 | `task_git prove_regression` and the `regression` verification kind, shown in the task's evidence | mcp, core, web | |
| 3 | `replay_case` table, admit and retire (human-only), freezing a case from a done task or a submission | core, web | Companion 1 for merged cases |
| 4 | Review replay: `af replay review` with a scratch checkout, the reviewer's prompt builder, scoring and a summary | cli, reviewer | 3 |
| 5 | Suggestions for review cases: send-backs after a clean AI review, and accepted changes | core, web | 3 |
| 6 | Standing checks: the settings document, the editor, the claim payload, the reviewer block, `SC<n>` citations, rows in the review brief | core, mcp, reviewer, web | |
| 7 | The scratch origin builder and the credential-free replay environment, with the leak check at the end of a run | cli, core | 3 |
| 8 | Implementation replay: start a replay board, create and queue the cases, run the dispatcher and reviewer against it, stop at review | cli | 7 |
| 9 | Implementation scoring: verify at the head, fail-to-pass tests, the baseline review, cost, and the second run for differences | cli, core | 8 |
| 10 | `replay_run` and `replay_result` on the real board; Agents › Replay with cases, runs, regressions, gains and cost; the baseline cache | core, web | 1, 4, 9 |
| 11 | *Try on the replay set* in the prompt, policy, standing-check and model editors | web, cli | 10 |
| 12 | The check record on a fault: approval refused without it, the approval dialog, faults by check kind | core, web | 2, Companion 11 |
| 13 | A fault task proposes a standing check; a person accepts it at approval | core, mcp, web | 6, 12 |
| 14 | Replay suggestions from a confirmed fault, and the repeat-fault flag | core, web | 3, Companion 11 |
| 15 | Analytics grouped by instruction fingerprint | core, web | 1, Companion 2 |

Tasks 1 to 6 need nothing from the companion design except the stored merge commit, and give a working review replay and both kinds of check.
