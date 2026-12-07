import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpCore } from '../types.js';
import { taskKey } from '../schemas.js';
import { toToolError } from '../errors.js';
import { forAgent } from '../content.js';

export function registerCancelTask(server: McpServer, core: McpCore): void {
  server.registerTool(
    'cancel_task',
    {
      title: 'Cancel task',
      description:
        'Cancel a task that has not begun: one in "backlog", or "queued" and never claimed (e.g. a duplicate, or work that is no longer needed). It leaves the board, is never claimed, and keeps its history; only a human can reopen it. A task that has been claimed or is past the queue is refused — ask a human to cancel it instead. Pass `reason` (one line), shown to the human on the task.',
      inputSchema: {
        key: taskKey,
        reason: z.string().trim().min(1).describe('One-line reason the task is no longer needed, e.g. "duplicate of AF-12".'),
      },
    },
    async ({ key, reason }) => {
      try {
        const task = await core.updateStatus(key, 'cancelled', 'agent', null, reason);
        return { content: [{ type: 'text', text: JSON.stringify(forAgent(task), null, 2) }] };
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
