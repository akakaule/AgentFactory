import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpCore } from '../types.js';
import { AgentStatusEnum, taskKey } from '../schemas.js';
import { toToolError } from '../errors.js';
import type { ServerOptions } from '../server.js';
import { forAgent } from '../content.js';
import { decisionRequestSchema, formatBlockNote } from '@agentfactory/core';

export function registerUpdateStatus(server: McpServer, core: McpCore, opts: ServerOptions = {}): void {
  server.registerTool(
    'update_status',
    {
      title: 'Update status',
      description:
        'Move a task to a new status. As an agent, the sane uses are: move a task to "blocked" when you are stuck waiting on something, or move it from "blocked" back to "in_progress" when the blocker is resolved. When moving to "blocked", ALWAYS pass `note` with a one-line reason for why you are stuck (e.g. "needs a DB password", "ADO work item lacks acceptance criteria") — it is shown to the human as the focused block reason. Do NOT use this to move a task to "in_review" or "done" — use submit_result to hand off for review; humans approve. To drop a task that has not begun, use cancel_task. You may also move a "backlog" task to "queued" so a worker picks it up, but only when a human asked you to start that task — never to start follow-up work you filed on your own. Pass `note` saying who asked. Task Intelligence refuses a task it has flagged; a human must then edit or queue it.',
      inputSchema: {
        key: taskKey,
        status: AgentStatusEnum,
        note: z.string().optional().describe('One-line reason for the status change; required in spirit when moving to "blocked" — surfaced to the human as the block reason. Required when queueing a backlog task: say who asked for it.'),
        decision: decisionRequestSchema.optional().describe('Only with status "blocked", when you need a human to choose: { question, options: 2-4 of { id (short lowercase slug), label, detail?, closes? }, recommended?: an option id }. Set `closes: true` on an option that ends the task with no further work (e.g. "close as already delivered"): when the human picks it the task is closed instead of re-queued. The board shows the options; the answer returns as a binding feedback activity on the reclaim.'),
      },
    },
    async ({ key, status, note, decision }) => {
      try {
        // A 'delivering' task is owned by the watcher supervisor — an agent must not touch it
        // (its edges into/out of delivery exist in core only for the watcher, which drives core
        // directly). Guard here so the agent gets a clear message rather than a raw transition error.
        const current = await core.getTask(key);
        if (current.status === 'delivering') {
          return {
            isError: true as const,
            content: [{ type: 'text' as const, text: 'this task is in delivery verification — the watcher owns it; a human can force-complete or re-queue from the board' }],
          };
        }
        // A cancelled task is over: say so plainly, so a worker that outlived the cancel stops.
        if (current.status === 'cancelled') {
          return {
            isError: true as const,
            content: [{ type: 'text' as const, text: 'this task was cancelled — stop working on it; only a human can reopen it from the board' }],
          };
        }
        if (decision && status !== 'blocked') {
          return {
            isError: true as const,
            content: [{ type: 'text' as const, text: '`decision` is only for moving a task to "blocked"' }],
          };
        }
        const executionId = opts.executionContext?.get() ?? opts.executionId;
        const task = await core.updateStatus(key, status, 'agent', null, decision ? formatBlockNote(note, decision) : note, executionId);
        return { content: [{ type: 'text', text: JSON.stringify(forAgent(task), null, 2) }] };
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
