# Feedback after deployment: from a production fault back to the task

**Date:** 2026-12-18
**Status:** Draft for review. Design only; nothing here is built. The owner confirmed three decisions on 2026-12-18. Two are in this document (section 14, rows 5 and 7); the third, that replay is advice, is in the companion. Everything else is proposed.
**Companion:** the design *Permanent checks from faults, and replay* (same date) builds on the fault record defined here.

## 1. Why

The lifecycle ends at the merged pull request. After that the board knows nothing: not where the change runs, not whether it broke something.

That gap costs more now than it did. A spec whose AI review has no `error` finding advances on its own, and a low-risk implementation can be approved by rule. Fewer changes are read by a person before merge, so more of what the system learns has to come from what happens after merge.

The goal is one chain that can be followed in both directions:

- **Forward:** task → pull request → merge commit → deployment to an environment.
- **Back:** a fault seen in an environment → the deployment that was live → the changes it carried → the tasks behind them, with the evidence landing on the board as work and as a measure.

## 2. What exists today

Checked on `main` at `bd92a52`.

| Area | Today |
|---|---|
| Task → pull request | Stored. `task_delivery` holds the PR URL and id, the approved head and the PR head. |
| Pull request → merge commit | **Not stored.** The watcher reads the merge commit from the host on each poll (`PrObservation.mergeCommitSha`) to aim post-merge checks at it, then drops it. `DeliveryObservation` has no field for it. |
| History of a task's deliveries | `task_delivery` is one row per task. A re-approval replaces it (`upsertDelivery` uses `INSERT OR REPLACE`) and a human reopen deletes it. Earlier pull requests survive only as `pr` links. |
| Post-merge checks | Opt-in (`postMergeChecks`, default off). Red checks on the merge commit create one backlog follow-up task that depends on the original and links the PR as a `url` link. The original stays `done`. Analytics does not count these. |
| Reopen | `done → queued` is human-only. Analytics has a reopen rate and a first-pass approval rate. |
| Who approved | Recorded but unused. A rule approval is a `status_change` by `agent` whose body starts with `auto-approved`; a person's is by `human`. The analytics loader does not read the actor. |
| Things coming in | The OTLP route `/v1/logs` keeps agent token events that carry a task key and drops everything else. There is no webhook receiver and no signature check anywhere. |
| Producers | The watcher's work-item import (through the supervisor-only `importTask`) and the `/audit` command (through MCP `create_task`, with a fingerprint line for dedup). The sync skills for backlog items, review requests and findings live outside this repository and use the same create routes. All of them file tasks; none delivers anything that is not a task. |
| Things going out | The notifier posts a text message to webhooks for nine event kinds. None of them is about a merged change. |
| Deployments, faults, change failure rate | Nothing. |

One correction to a common assumption: the task, the pull request and the merge commit are linked only while the watcher is looking. The first build step below makes the link permanent.

## 3. Non-goals

- **The board does not deploy, roll back or revert.** It records what a pipeline did.
- **The board is not a log store and does not detect anomalies.** Thresholds, baselines and grouping of raw log lines belong to the producer or the monitoring product behind it.
- **No inbound webhook in the first cut.** The board is a local, single-user service. A hosted pipeline or monitoring product cannot reach it. Everything arrives through a producer that runs where it can reach both sides, the way the watcher and the sync skills do.
- **No new task status.** Section 9 explains why.
- **No automatic reopen, no automatic queueing, no automatic approval of a fault fix.**

## 4. The model

Five nouns carry the design.

| Noun | Meaning |
|---|---|
| **Change** | One merged pull request that the board delivered. This is the unit that reaches an environment and can fail there. A task has one change, or more if it was reopened and delivered again. |
| **Deployment** | A fact: commit `sha` of a workspace's repository went live in environment `E` at time `T`, and the rollout succeeded or failed. |
| **Signal** | Something observed in an environment that may be a fault. A person reports it, or a producer delivers it. |
| **Candidate** | A link from a signal to a change that could have caused it. It starts as `suspected` and a person makes it `confirmed` or `cleared`. |
| **Fault task** | The board task opened for a signal. |

```mermaid
flowchart LR
  T["Task"] --> C["Change (merged PR, merge commit)"]
  C --> DC["Deployment carries change"]
  D["Deployment (sha, environment, time)"] --> DC
  S["Signal (person or producer)"] -->|"matched by named task, version or time"| D
  S --> K["Candidates (suspected)"]
  DC --> K
  K -->|"a person confirms or clears"| C
  S --> F["Fault task (backlog, spec stage)"]
  F -->|"fix merged"| C2["New change"]
```

## 5. Deployments as facts

### 5.1 Store the merge: the `change` table

A new append-only table, one row per merged pull request:

`change (id, task_id, workspace_id, pr_url, pr_id, merge_commit_sha, merged_at, submission_id, approved_head_sha, created_at)`, unique on `(task_id, pr_url)`.

- The watcher adds `mergeCommitSha` and `mergedAt` to the observation it already sends. Core writes the row in the transaction that first records `prState = 'merged'`.
- The row is never replaced. A reopen and a second delivery add a second row.
- Backfill: one watcher pass asks the host for the merge commit of every done task that has a merged delivery or a `pr` link. It runs once, a few requests per tick.

Two columns on `task_delivery` would be less work, but that table is current state: it is replaced on re-approval and deleted on reopen. The chain has to hold for the change that failed, which is by definition not the newest one once a fix is under way.

### 5.2 The deployment record

```json
{
  "workspace": "example",
  "environment": "production",
  "sha": "9f2c…40 hex",
  "deployedAt": "2026-12-18T09:14:00Z",
  "status": "succeeded",
  "version": "2026.12.18.3",
  "source": "watcher/github-deployments",
  "externalId": "1234567",
  "url": "https://…/the run or release"
}
```

| Field | Rule |
|---|---|
| `sha` | Required. A full commit SHA. A person entering one by hand may give a tag or branch; the board resolves it with `git ls-remote`. |
| `status` | `succeeded` or `failed`. A change counts as deployed only through a succeeded deployment. A failed one is evidence, and what it tried to carry gives its candidates (section 10). |
| `version` | Optional. The label the running application reports about itself, such as a build number. It lets a signal that knows only that label find its deployment. |
| `source` + `externalId` | The idempotency key. Recording the same deployment twice changes nothing. |

Table `deployment`, unique on `(workspace_id, source, external_id)`. Core op `recordDeployment`. Routes: `POST /api/agent/deployments` for supervisors, and a human route for entering one by hand.

Recording is supervisor-only because a false deployment would corrupt the production mark and every measure built on it.

### 5.3 Who reports a deployment

| Option | For | Against |
|---|---|---|
| The pipeline posts to the board | Exact, immediate | A hosted pipeline cannot reach a local board. Needs a change in every pipeline and a token stored there. |
| **The watcher reads the git host** | Uses credentials and a poll loop that already exist. No pipeline change. Works for a board nobody can reach from outside. | Only sees what the host records as a deployment. |
| A person enters it | Works for a hand deployment | Easy to forget |

**Proposed: one record shape, and the watcher is the first reader.** A pipeline that can reach the board (a self-hosted agent on the same network) may post the same record. A person may enter one. All three end in `recordDeployment`.

What the watcher reads:

- **GitHub:** the repository's deployments and the latest status of each. A workflow job that names an `environment` creates these on its own. Needs *Deployments: Read* on the token.
- **Azure DevOps:** the deployment records of an Environment. Each record names the pipeline run, and the run names the commit. This covers YAML pipelines with deployment jobs. Classic release pipelines are not in the first cut; they use the post route or hand entry. The exact endpoint and PAT scope are to be confirmed in the task.

The poll is per workspace, not per task: list deployments newer than the last one recorded, every few ticks.

### 5.4 From "merged" to "deployed to X"

A deployment of commit `D` carries every change merged before `D` that the environment did not have yet.

After recording a deployment, the watcher takes each change in the workspace that has a merge commit and is not yet live in that environment, and asks the host to compare the merge commit with `D`. The merge commit is an ancestor of `D` when it has no commit that `D` lacks (GitHub's compare reports this as `behind_by: 0`). Each yes becomes a row in `deployment_change (deployment_id, change_id)`. For a succeeded deployment the row means *this change first reached this environment here*. For a failed one it means *this is what the rollout tried to carry*, and the next succeeded deployment gets rows for the same changes.

- The work is bounded by the number of changes not yet live in that environment. Changes merged more than 30 days before the workspace's first recorded deployment are skipped and read as "before tracking".
- A deployment recorded by a pipeline or a person has no changes until the watcher's next tick attributes it.
- A task's state is then derived, not stored: `Task.deployments` lists environment, time and deployment for each of its changes.

### 5.5 Making the chain queryable

| Question | Read |
|---|---|
| What is live in an environment, and what did each deployment carry? | `GET /api/deployments?workspace=&environment=` |
| Which task does this commit belong to? | `GET /api/changes?workspace=&sha=`: the change with that merge commit, or the deployments of that commit with their changes |
| Where is this task running? | `deployments` on `GET /api/tasks/:key` |
| The same, for an agent writing a diagnosis | MCP `find_change` (read-only) |

## 6. Two ways in

### 6.1 The signal

```json
{
  "source": "sync-signals/log-query",
  "externalId": "problem-7c1e",
  "fingerprint": "NullReference@OrderService.Apply",
  "kind": "error",
  "title": "NullReferenceException in OrderService.Apply",
  "environment": "production",
  "version": "2026.12.18.3",
  "sha": null,
  "firstSeenAt": "2026-12-18T10:02:00Z",
  "lastSeenAt": "2026-12-18T10:40:00Z",
  "count": 37,
  "severity": "high",
  "evidence": "exception type, top stack frames, one sample message",
  "url": "https://…/the source system's own page for this problem"
}
```

| Field | Rule |
|---|---|
| `source` + `externalId` | The idempotency key within a workspace. A repeat delivery updates `lastSeenAt` and `count` only. What was seen first never changes, so a fault keeps pointing at the version it first appeared in. |
| `fingerprint` | The producer's stable grouping key. Muting works on it (section 8). |
| `kind` | `error`, `alert`, `check`, `deployment` or `report`. |
| `version`, `sha` | Optional. Either one makes the match exact. |
| `severity` | `low`, `medium`, `high` or `critical`, decided by the producer. |
| `evidence` | Plain text, at most 16 KB. The producer redacts it. The board treats it as data, never as instructions (section 13). |

Tables: `signal`, and `signal_candidate (signal_id, change_id, basis, state)`.

### 6.2 A person reports a fault

- **On a done task:** *Report a fault* on the task. The signal's candidate is that task's change, with basis `named`. A person naming a task is the strongest basis there is. The fault task is created in the same step.
- **On an environment:** *Report a fault* on the environment in the workspace's deployments panel. The form asks what was seen and when, and takes a link or a screenshot. The board matches it by time.
- **Through an agent session acting for a person:** the MCP tool `report_signal`.

### 6.3 A producer reports

`POST /api/agent/signals` with any service token, as one batch per run:

```json
{
  "workspace": "example",
  "source": "sync-signals/log-query",
  "environment": "production",
  "coveredFrom": "2026-12-18T09:00:00Z",
  "coveredTo": "2026-12-18T10:45:00Z",
  "signals": []
}
```

An empty batch is meaningful: *I looked at this environment over this span and found nothing.* The quiet rule in section 9 depends on it. Without coverage, silence from a producer that stopped running would read as a healthy environment.

### 6.4 Matching a signal to a deployment

The board tries these in order and stops at the first that gives candidates.

| # | The signal has | Candidates | Basis |
|---|---|---|---|
| 1 | Candidates its reporter named: a task a person picked, or the changes the watcher names for its own signals (section 10) | Those changes | `named` |
| 2 | A `sha` or `version` equal to a recorded deployment's | The changes that deployment carried | `version` |
| 3 | An environment and `firstSeenAt` | The changes carried by the deployment that was live at that time | `window` |
| 4 | None of the above, or the deployment carried no board change | None. The signal is `unmatched` and stays in the log. | |

**A deployment that holds several pull requests gives several candidates, all `suspected`. The board never picks one.** They are candidates, not proof:

- A ranking hint is computed without a model: how many file paths named in the evidence each candidate changed. It orders the list and nothing else.
- A person may add a candidate from an earlier deployment or remove one.
- Narrowing the list is the first job of the fault task's spec stage (section 7.2).

Known limit: a fault introduced weeks ago and triggered only now matches the wrong deployment under rule 3. The deployments panel shows earlier deployments so a person can add the right candidate. No rule fixes this from a timestamp alone.

## 7. What the board does with a signal

### 7.1 A new linked task, not a reopen

**Decision, confirmed 2026-12-18: a fault becomes a new linked task, never a reopen.** The new task links the candidates. Which signals get a task at all is not part of this decision (section 8).

1. **A reopen destroys the record of the change that failed.** `done → queued` deletes the task's delivery row, and the next approval starts a new one.
2. **The branch is spent.** A reopened task is claimed again under its original branch name, and that branch was already merged. If it still exists, the new work sits on commits the default branch already has in another form after a squash merge. If it was deleted, the name is reused for unrelated commits. The post-merge follow-up already avoids this the same way: a new task that depends on the original and carries the PR as a plain link.
3. **Candidates are not proof.** With three candidate pull requests there is no single task to reopen. A fault task holds all three.
4. **The numbers stay honest.** A reopen folds the fix's attempts, cost and review rounds into the original. It also makes "reopen rate" mean two things: rework before delivery, and failure in production.
5. **The fix needs its own spec and its own acceptance criteria**, starting with a check that fails before the fix. That is the hook the companion design uses.

The human `done → queued` edge stays as it is, for the case it was made for: work that was not finished.

### 7.2 The fault task

- Kind `code`, stage `description`, status `backlog`. Created by the core op `fileFaultTask(signalId)`, once per signal (`signal.task_id`).
- The spec is built from a fixed template: what was observed (title, environment, first seen, count, version), the evidence in a block marked as untrusted data, and a table of candidates (task key, title, PR, merge commit, approved by a person or by rule, deployment).
- The spec stage is the diagnosis. Its instructions: decide which candidate, if any, introduced the fault; say how to reproduce it; write acceptance criteria whose first item is a regression check that fails before the fix. The spec stage writes text and does not touch the repository, so this is a read-only diagnosis without a new kind of session.
- "Not caused by a change" and "cannot reproduce" are valid results. The worker blocks with a decision for the person, who cancels the task. Cancelling a fault task dismisses its signal.
- A second signal that turns out to be the same fault can be attached to an existing fault task instead of filing another.

A board task is recognised as a fault task by the signal that points at it. No task column is needed.

### 7.3 How the original task is marked

- **A derived field,** `Task.faults`: for each signal that lists one of the task's changes as a candidate, the signal, the fault task's key and the candidate state.
- **A chip on the card and in the task's header:** *fault suspected*, *caused a fault* or nothing once cleared.
- **A comment in the task's history** when the candidate link is made and again when a person confirms or clears it, so the timeline tells the story without the tables.
- The task stays `done`.

### 7.4 Closing a fault

Approving the implementation of a fault task asks one more thing of the person: **which candidate caused it?** The agent's diagnosis is prefilled. The answers are one candidate, *none of these*, or *unknown*. That answer sets the candidate states and is the only way a change becomes a confirmed failure in the measures.

## 8. How much an agent may do on its own

### 8.1 Bands, or something simpler

The published approach (the Maintain stage of <https://claude.com/resources/articles/the-ai-native-sdlc-playbook>) ties three bands to how far a metric has drifted: log only, diagnose read-only, act. It assumes something that watches a metric stream.

**Proposed: no statistical bands on the board. One setting per workspace with two levels, and fixed steps mapped to edges the state machine already has.**

- The board has no metric stream and should not grow one. How unusual a signal is gets decided where the data is, by the producer, and arrives as `severity`.
- AgentFactory enforces rules as edges with an actor, checked in core. A level per workspace and a fixed qualifying rule fit in one op. A band configuration would be a second rule system beside the state machine.
- Nothing here depends on a feature of one engine. The steps are board operations and ordinary stages, so they work the same with all three.

The middle band, read-only diagnosis, is not dropped. It is the spec stage of the fault task.

### 8.2 The steps

| Step | What happens | Actor and edge | Automatic? |
|---|---|---|---|
| Record | The signal is stored and matched; candidates are marked `suspected` | No task edge | Always |
| File | A fault task is created in `backlog` | `agent` creates a task (allowed today) | Only when the workspace level is `file` and the signal qualifies. Always when a person reports. |
| Start | `backlog → queued` | `human`. The agent edge exists for other tasks; core refuses it for a fault task. | **Never** |
| Diagnose | The fault task's spec stage | `agent`, existing stage | After a person started it |
| Fix | Implementation | `agent`, existing stage | Existing flow |
| Approve the fix | `in_review → delivering` | `human` | **Never.** A fault task is not eligible for auto-approve. |
| Confirm the cause | Candidate → `confirmed` or `cleared` | `human` | **Never** |
| Dismiss | The signal is dismissed and its fault task cancelled | `human`. The agent `cancel_task` tool refuses a fault task. | **Never** |
| Reopen the original | `done → queued` | `human`, unchanged | Not used by this design |

The workspace setting `faultResponse` is `record` (the default) or `file`. A signal qualifies for filing when all of these hold:

- it has at least one candidate,
- its severity is at or above the workspace's `faultFileMinSeverity` (default `high`),
- its fingerprint is not muted,
- the workspace has fewer than five open fault tasks.

Everything else stays in the signal log, where a person can file it by hand.

### 8.3 Where a person must be asked

Confirmed 2026-12-18: a person stays in the loop at these four points, and a fault fix is never approved by rule.

1. **Before any agent reads the evidence.** Queueing is the trust boundary: log text can contain what an outsider typed (section 13).
2. **Before a fix is merged.** A fault task is never approved by rule, whatever its risk rating. The rule already missed once on this code, or a person did, and either way a second unread change is the wrong response.
3. **To say what caused it.** Only a person's answer counts a change as failed.
4. **To dismiss.** Dismissing mutes the fingerprint, so the same noise is not filed again. This is the tuning loop, and it stays with a person.

## 9. A production gate

**Proposed: a derived mark on the task, not a status.**

- `done` is where things already hang: the watcher's ownership ends, dependents become claimable, work items are written back, tasks are archived, cycle time stops. A status after `done` would have to be threaded through all of them.
- Most workspaces will have no deployment facts for a long time. Their tasks would never reach the new status, or would need a bypass that makes it meaningless.
- A status needs a rebuild migration for the status check and a change in every place that switches on status. A derived mark needs neither and works for past tasks as soon as the facts exist.

The mark is `Task.production`, computed for the environment the workspace names as production (`productionEnvironment`), with a window of `quietHours` (default 48):

| State | Rule |
|---|---|
| `merged` | The task has a change that no succeeded production deployment carries yet. |
| `soaking` | Deployed; the window is not over. |
| `quiet` | The window is over, at least one producer's coverage reaches the end of the window, and no candidate signal that is `suspected` or `confirmed` was first seen in the window. |
| `unwatched` | The window is over, nobody reported a fault, but no producer covered it. |
| `faulted` | A candidate signal is `suspected` or `confirmed`, at any time. Clearing it returns the task to the state the clock gives. |

So the rule that passes the gate is time, coverage and absence of a fault. No person has to act for a change to become `quiet`, and silence without coverage does not count.

**What the mark gates: nothing in the lifecycle, to begin with.** It is read by the measures in section 11, by the card, and by the companion design, which draws replay candidates from `quiet` changes. Whether it should ever hold something back is an open question (section 15).

## 10. Sources

The board stays independent of any monitoring product by defining two shapes (`deployment`, section 5.2, and the signal batch, section 6.3) and nothing about where they come from.

A **producer**:

- runs where it can reach both the source and the board;
- is a plain script with no model in it, because it runs many times a day and its output must be repeatable;
- groups raw events into signals with a stable fingerprint, sets the severity and redacts the evidence;
- reports its coverage on every run, also when it found nothing;
- never creates a task. Only the board files, by the rule in section 8.

**The first producer is the watcher itself**, for the two things it can already see, both with an exact commit and no new credentials:

- a deployment whose status is `failed` (kind `deployment`; the watcher names the changes it tried to carry);
- red post-merge checks on a merge commit (kind `check`; the watcher names that one change). Today these create a follow-up task directly. They become a signal whose fault task is that follow-up, so there is one path instead of two. Such a signal keeps filing its task whatever the workspace level is, as it does today. The follow-up's rules do change: today an agent may queue or cancel it, and its implementation may be approved by rule. As a fault task it can no longer be queued or cancelled by an agent, and its fix is never approved by rule (section 8.2).

**The first producer outside the board** is a script, `scripts/sync-signals`, with one adapter per log store. An adapter answers one question: *which grouped errors were first seen since the last run, in which environment and version?* The first adapter I would write is a log-query adapter for the log store of the first workspace that turns this on. My assumption is an Azure-hosted service logging to Azure Monitor Logs, queried through the `az` CLI on the board's machine; that is to be confirmed (section 15).

A webhook receiver for a hosted board can be added later as one more producer. It needs a signature check, which the server does not have today.

## 11. Measures

All of these are derived when read, like the rest of Analytics.

**Change failure rate, per workspace:**

- **Denominator:** changes whose first succeeded production deployment falls in the period.
- **Numerator:** of those, changes with at least one `confirmed` candidate.
- **Shown next to it:** the count with a `suspected` candidate and no confirmed one. This is the upper bound while people have not yet answered.
- **Always shown as** `rate (failed / deployed)`. Below 20 deployed changes the rate is replaced by the counts alone.

**The same, split by how the change was approved:**

| Split | Derived from |
|---|---|
| By a person | The `in_review → delivering` status change for the delivered submission has actor `human`. |
| By rule | The same status change has actor `agent` and a body starting with `auto-approved`. |
| By risk rating at approval | The intake assessment that was current at approval (`low`, `medium`, `high`, none). |

That gives a small table: rows *person* and *rule*, columns per risk rating, each cell a rate with its counts. It is the evidence for moving `autoApproveMaxRisk` and `autoApproveMaxComplexity` up or down. The board shows it and changes no setting on its own.

**Also:**

- **Time to detect:** deployment to first seen.
- **Time to restore:** first seen to the production deployment that carries the fix.
- **Coverage:** the share of deployed changes that ended `quiet` rather than `unwatched`. A low value means the failure rate is not to be trusted.
- **Post-merge failure rate:** for workspaces with no deployment facts, failed changes over merged changes, where failed means red post-merge checks or a fault a person reported. Labelled as such, never as change failure rate.

The analytics loader needs the activity's actor, which it does not select today.

## 12. Where it shows on the board

- **Workspace › Deployments:** each environment with what is live, when, and what each deployment carried. Hand entry and *Report a fault* live here.
- **Task detail, done tasks:** a production strip with the deployments, the mark and any fault links.
- **Needs you:** one new reason, a fault task waiting in backlog. It is derived from task state like every other reason.
- **Notifier:** one new event, a fault task was filed.
- **Signals:** a list with state and candidates, for filing by hand and for dismissing.
- **Change signal:** `signal` and `deployment` fold into `getVersion()`. Coverage records do not, like delivery polls.

## 13. Security and privacy

| Risk | Answer |
|---|---|
| Evidence carries text an outsider controls, which then reaches an agent with write access | Evidence is rendered as text and handed to agents inside a block marked as data. No fault task starts without a person, so a person reads the evidence before any agent does. |
| Production logs hold personal data or secrets | The producer redacts and sends the least that identifies the problem: type, top frames, one sample, a count and a link. The board caps the size and never follows the link. |
| Evidence leaks into a pull request on a public origin | The PR title and body are built from the task's title, the worker's result summary and its criterion claims, never from the spec. So the evidence block is not copied. The title is: the board writes a fault task's title from the signal's title, which the producer must keep free of personal data. The fault template tells the worker to describe the fix and not to quote the evidence. |
| A false deployment corrupts marks and measures | Recording a deployment is supervisor-only. |
| A flood of signals | Idempotent on `(source, externalId)`, a cap of five open fault tasks per workspace, muting by fingerprint, and `record` as the default level. A signal from a plain service token can at most file a backlog task, which `create_task` already allows. |

## 14. Decisions

Decisions 5 and 7 were confirmed by the owner on 2026-12-18. The others are proposed and open to review.

| # | Decision | Why | State |
|---|---|---|---|
| 1 | Store every merged pull request as a `change` row | The merge commit is the join key for everything else and is not stored today. A delivery row does not survive a reopen. | Proposed |
| 2 | One deployment record; the watcher reads it from the git host first | A local board cannot be called by a hosted pipeline. The watcher already has the credentials and the loop. | Proposed |
| 3 | A deployment carries the changes whose merge commit is an ancestor of the deployed commit | It is exact for merge, squash and rebase merges and needs no pipeline to list pull requests. | Proposed |
| 4 | Several pull requests in a deployment are all candidates | A timestamp cannot prove a cause. | Proposed |
| 5 | A fault becomes a new linked task, never a reopen | A reopen deletes the failed change's delivery record, reuses a merged branch, cannot hold several candidates and blurs the measures. | **Confirmed 2026-12-18** |
| 6 | Two response levels per workspace instead of statistical bands; the spec stage is the read-only diagnosis | The board has no metric stream. Levels map onto existing edges and work with every engine. | Proposed |
| 7 | A person starts the fault task, approves its fix, names the cause and dismisses. A fault fix is never approved by rule | These are the points where untrusted text reaches an agent, where code reaches production again, and where the measures get their truth. | **Confirmed 2026-12-18** |
| 8 | The production gate is a derived mark with a `quiet` rule that requires coverage | A status would touch everything that hangs off `done` and would be empty for most workspaces. Silence without a listener is not evidence. | Proposed |
| 9 | Producers are scripts that pull; no webhook receiver yet | Reachability, and no signature check exists to protect one. | Proposed |
| 10 | Only a confirmed candidate counts in change failure rate; suspected ones are shown beside it | Otherwise every change in a busy deployment would count as failed. | Proposed |

## 15. Open questions for the owner

Settled on 2026-12-18 and no longer questions: a fault fix is never approved by rule, and no fault task starts without a person.

1. **Which workspace goes first, and where does it deploy and log?** The first host reader (GitHub or Azure DevOps) and the first log adapter follow from the answer.
2. **Are there environments deployed by hand or by classic release pipelines?** They need the hand entry or the post route from day one.
3. **Should the fix start before a person has read the diagnosis?** A person starts the fault task and approves its fix. In between, a spec with no `error` finding advances on its own today, and that holds for a fault task too: its implementation would start before anyone has read the diagnosis.
4. **Should the mark ever hold something back?** Candidates: pause auto-approve in a workspace while it has a confirmed fault from a rule-approved change with no fix merged; or let a dependent task wait for `quiet`.
5. **`quietHours`: is 48 a sensible default,** or should it follow the workspace's release rhythm?
6. **Is the watcher the right home for the readers,** or should deployments and signals get a supervisor of their own once there is more than one adapter?
7. **Retention.** How long are signals and their evidence kept after the fault task is done?

## 16. Tasks, in build order

Each is sized for one board task. A task that adds a reader or a producer also updates `docs/architecture.md`.

| # | Task | Packages | Needs |
|---|---|---|---|
| 1 | `change` table; the watcher sends merge commit and merge time; core writes the row on first merged observation; one-time backfill | core, watcher | |
| 2 | Approval kind in analytics: load the activity actor, add `approval` (person or rule) to analytics rows, split first-pass and reopen rate by it | core, web | |
| 3 | Post-merge failure rate per workspace, split by approval, from the follow-up tasks that exist today | core, web | 1, 2 |
| 4 | `deployment` and `deployment_change` tables, `recordDeployment`, the supervisor route, the read routes, workspace settings for the production environment and quiet hours | core, web | 1 |
| 5 | Watcher reads GitHub deployments and attributes changes by ancestry | watcher | 4 |
| 6 | Workspace › Deployments panel, the production strip on done tasks, hand entry of a deployment | web | 4 |
| 7 | Watcher reads Azure DevOps environment deployment records | watcher | 5 |
| 8 | `signal` and `signal_candidate` tables, `reportSignal` with matching, the agent route, MCP `report_signal` and `find_change` | core, web, mcp | 4 |
| 9 | `fileFaultTask` with the spec template; *Report a fault* on a done task and on an environment | core, web | 8 |
| 10 | `Task.faults`, the chip, the history comments, the Needs-you reason and the notifier event | core, web | 9 |
| 11 | Fault task rules: not eligible for auto-approve, agent queue and agent cancel refused, cause asked at approval, cancel dismisses the signal | core, web | 9 |
| 12 | The watcher as producer: failed deployments and red post-merge checks become signals; the post-merge follow-up becomes their fault task | core, watcher | 9 |
| 13 | `faultResponse` per workspace, the qualifying rule, the cap on open fault tasks, muting by fingerprint, the signals list | core, web | 10, 11 |
| 14 | Coverage records and the derived `Task.production` mark | core, web | 8 |
| 15 | Change failure rate per workspace, split by approval and risk, with time to detect, time to restore and coverage | core, web | 11, 14 |
| 16 | `scripts/sync-signals` with the first log adapter | scripts | 13 |

Tasks 1 to 3 use only what the board already knows and give the first measure before any deployment is recorded.
