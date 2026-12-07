import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpCore } from '../types.js';
import type { CreateTaskInput } from '@agentfactory/core';
import type { ServerOptions } from '../server.js';
import { toToolError } from '../errors.js';
import { NO_HARD_WRAP } from '../protocol.js';

const stageSchema = z.enum(['description', 'plan', 'implementation']);

export function registerCreateTask(server: McpServer, core: McpCore, opts: ServerOptions = {}): void {
  server.registerTool(
    'create_task',
    {
      title: 'Create task',
      description:
        'File a NEW task onto the board to propose follow-up work you discover (e.g. a bug or refactor ' +
        'outside the task you are on). Prefer tasks that can be implemented — a concrete change that ships, ' +
        'not a task to write a plan: if something is a plan, file a task to implement it instead (the default ' +
        'spec stage already refines intent before implementation). The task is created in BACKLOG, not queued: it does NOT run until it is ' +
        'queued. Leave that to a human\'s triage; queue it yourself (update_status to "queued") only when a ' +
        'human asked you to start it, so filing a follow-up never spawns another agent on its own. It lands in the server\'s ' +
        'pinned workspace unless you pass `workspace`. Provide `title` and `spec` (what needs doing and why). ' +
        `${NO_HARD_WRAP} ` +
        '`stage` defaults to `description` (the spec stage, which writes the spec and acceptance criteria before ' +
        'implementation); `acceptanceCriteria` is required only when you pass `stage: implementation`. This does not touch the task you are currently working — submit that ' +
        'with submit_result as usual.',
      inputSchema: {
        title: z.string().min(1),
        spec: z.string().min(1),
        acceptanceCriteria: z.string().min(1).optional(),
        stage: stageSchema.optional(),
        workspace: z.string().min(1).optional(),
      },
    },
    async ({ title, spec, acceptanceCriteria, stage, workspace }) => {
      try {
        // explicit build for exactOptionalPropertyTypes; actor attributes the seed activity as the agent
        const input: CreateTaskInput = { title, spec, actor: 'agent' };
        if (acceptanceCriteria !== undefined) input.acceptanceCriteria = acceptanceCriteria;
        input.stage = stage ?? 'description'; // default flow: spec stage first
        const ws = workspace ?? opts.defaultWorkspace; // pin to the server's workspace by default
        if (ws !== undefined) input.workspace = ws;
        const task = await core.createTask(input);
        return { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }] };
      } catch (err) {
        return toToolError(err);
      }
    },
  );
}
