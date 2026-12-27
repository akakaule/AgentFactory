import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AgentUpdateTaskInput } from '@agentfactory/core';
import type { McpCore } from '../types.js';
import type { ServerOptions } from '../server.js';
import { taskKey } from '../schemas.js';
import { toToolError } from '../errors.js';
import { forAgent } from '../content.js';
import { NO_HARD_WRAP } from '../protocol.js';

const updateTaskInputSchema = z.object({
  key: taskKey,
  title: z.string().min(1).optional(),
  spec: z.string().min(1).optional(),
  acceptanceCriteria: z.string().min(1).optional(),
}).strict();

export function registerUpdateTask(server: McpServer, core: McpCore, opts: ServerOptions = {}): void {
  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description:
        'Edit the brief (`title`, `spec`, `acceptanceCriteria`) of a task while it is in `backlog`. ' +
        'Works only on backlog tasks — once queued or beyond, edits are refused. ' +
        'Works only on the brief (cannot change workspace, targetHost, or other fields); pass at least one of `title`, `spec`, or `acceptanceCriteria`. ' +
        'Every edit that changes at least one field is recorded in the task activity log with the calling agent\'s name. ' +
        `${NO_HARD_WRAP}`,
      inputSchema: updateTaskInputSchema,
    },
    async ({ key, title, spec, acceptanceCriteria }) => {
      try {
        const input: AgentUpdateTaskInput = {};
        if (title !== undefined) input.title = title;
        if (spec !== undefined) input.spec = spec;
        if (acceptanceCriteria !== undefined) input.acceptanceCriteria = acceptanceCriteria;
        const task = await core.updateTaskAsAgent(key, input, opts.workerLabel);
        return { content: [{ type: 'text', text: JSON.stringify(forAgent(task), null, 2) }] };
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
