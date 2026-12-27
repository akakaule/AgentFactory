import { z } from 'zod';
import { adoIdFromTitle, parseAcceptanceCriteria, PLACEHOLDER_ACCEPTANCE_CRITERIA } from '@agentfactory/core';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpCore } from '../types.js';
import { localizeRepo, taskGitEnabled, type ServerOptions } from '../server.js';
import { toToolError } from '../errors.js';
import { detailContent } from '../content.js';
import { buildProtocol } from '../protocol.js';
import { resolveWorktreeBase } from '../git.js';

export function registerGetNextTask(server: McpServer, core: McpCore, opts: ServerOptions = {}): void {
  server.registerTool(
    'get_next_task',
    {
      title: 'Get next task',
      description:
        'Claim the next queued task and move it to In Progress. Returns the full task detail — its workspace, the repoPath of the repository the task targets, and a `protocol` block — or { task: null } if the queue is empty. Spec images attached to the task arrive as image content blocks after the JSON; treat them as part of the brief. ' +
        'Pass `workspace` to claim only from that workspace; when omitted, the server\'s pinned workspace (AGENTFACTORY_WORKSPACE) applies if configured, otherwise the claim is global. Call this when you are ready to start work. ' +
        'The `protocol` block is the source of truth for how to work this task — computed fresh by the server on every claim, so it never goes stale the way this text can. Follow it verbatim. ' +
        '`protocol.stage` tells you what kind of deliverable this claim wants: `description` (write the feature description — no repository work at all), `plan` (write the implementation plan from a read-only look at the repo), or `implementation` (code). Doc stages have no git setup; their deliverable goes through submit_result fields per `protocol.finish`. ' +
        'For the implementation stage: `protocol.branch` is the server-named feature branch, `protocol.worktree` is where to work, `protocol.setup` is the exact tool operation or command to run before touching any code (it handles creating the assigned branch or reusing it on a reclaim, so do not improvise the branch name), and `protocol.finish` lists the steps to run before submit_result. ' +
        'The task\'s activity log carries any prior attempt and review feedback; read it before coding.',
      inputSchema: { workspace: z.string().min(1).optional() },
    },
    async ({ workspace }) => {
      try {
        // A claim starts (or resumes) the worker's current task; never reuse the
        // previous task's execution fence when polling after release/reclaim.
        // Supervisor-pinned workers always pass their injected executionId so a
        // released or cancelled child cannot acquire a fresh execution on retry.
        opts.executionContext?.set(undefined);
        const claimed = await core.claimNextTask({ workspace: workspace ?? opts.defaultWorkspace, claimedBy: opts.workerLabel,
          taskKey: opts.taskKey, stage: opts.stage, host: opts.host,
          ...(opts.executionId ? { executionId: opts.executionId } : {}) });
        if (claimed === null) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ task: null, message: 'No queued tasks.' }),
              },
            ],
          };
        }
        opts.executionContext?.set(claimed.executionId);
        // branchCreated is the create-vs-reuse signal for the protocol; it must not
        // ride along in the serialized task detail.
        const { branchCreated, ...task } = localizeRepo(claimed, opts);
        // Doc stages always get a protocol (no branch involved); the implementation
        // stage keeps the legacy guard for pre-branch-feature rows left NULL.
        let protocol;
        if (task.stage !== 'implementation') {
          protocol = task.stage === 'description'
            ? buildProtocol({ stage: 'description', repoPath: task.repoPath, key: task.key,
                existingCriteria: task.acceptanceCriteria.trim() !== '' && task.acceptanceCriteria !== PLACEHOLDER_ACCEPTANCE_CRITERIA })
            : buildProtocol({ stage: task.stage, repoPath: task.repoPath, key: task.key });
        } else if (task.branch) {
          // A first claim CREATES the branch — base it on the latest default branch. A reclaim
          // reuses the existing branch untouched and needs the base only when that branch is
          // gone everywhere (its local copy is removed when a task is cancelled).
          // Resolution problems must never block a claim → fall back to branching from HEAD.
          let base: { ref: string; fetch: boolean } | undefined;
          try { base = (await resolveWorktreeBase(task.repoPath)) ?? undefined; } catch { base = undefined; }
          protocol = buildProtocol({
            stage: task.stage, repoPath: task.repoPath, key: task.key, branch: task.branch, branchCreated,
            managedGit: taskGitEnabled(opts),
            ...(base ? { base } : {}),
            ...(task.verifyCommand ? { verifyCommand: task.verifyCommand } : {}),
            ...(adoIdFromTitle(task.title) !== null ? { adoLinked: true } : {}),
            ...(task.acceptanceCriteria === PLACEHOLDER_ACCEPTANCE_CRITERIA
              ? { defineCriteria: true } // spec stage skipped: never ask for a claim on the placeholder
              : { criteria: parseAcceptanceCriteria(task.acceptanceCriteria).items.map(({ id, name }) => ({ id, name })) }),
          });
        }
        return { content: await detailContent(core, task, protocol ? { protocol } : undefined) };
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
