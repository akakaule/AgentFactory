import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpCore } from '../types.js';
import { taskKey } from '../schemas.js';
import { toToolError } from '../errors.js';
import { forAgent } from '../content.js';

export function registerRestartTask(server: McpServer, core: McpCore): void {
  server.registerTool(
    'restart_task',
    {
      title: 'Restart task',
      description:
        'Restart a skip-listed task: one whose supervisor gave up after its attempts ran out (`failure.skipListed` on a "queued", "in_review" or "delivering" task). The task keeps its status, gets a fresh attempt budget, and its supervisor retries it. Use it when the cause of the failures is gone (an outage, a fixed credential, a corrected spec), not to retry blindly. An agent may restart a task once: if it is skip-listed again, the call is refused — ask a human to restart it instead. A task that is not skip-listed is refused. Pass `reason` (one line), shown to the human on the task.',
      inputSchema: {
        key: taskKey,
        reason: z.string().trim().min(1).max(500).describe('One-line reason a retry should now succeed, e.g. "npm registry outage is over".'),
      },
    },
    async ({ key, reason }) => {
      try {
        const task = await core.restartTaskAsAgent(key, reason);
        return { content: [{ type: 'text', text: JSON.stringify(forAgent(task), null, 2) }] };
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
