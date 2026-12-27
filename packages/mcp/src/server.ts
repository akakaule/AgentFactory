import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildVersion } from '@agentfactory/core';
import type { McpCore } from './types.js';
import { registerListTasks } from './tools/listTasks.js';
import { registerGetNextTask } from './tools/getNextTask.js';
import { registerGetTask } from './tools/getTask.js';
import { registerCreateTask } from './tools/createTask.js';
import { registerUpdateTask } from './tools/updateTask.js';
import { registerAddComment } from './tools/addComment.js';
import { registerSubmitResult } from './tools/submitResult.js';
import { registerUpdateStatus } from './tools/updateStatus.js';
import { registerCancelTask } from './tools/cancelTask.js';
import { registerRestartTask } from './tools/restartTask.js';
import { registerReportProgress } from './tools/reportProgress.js';
import { registerTaskGit } from './tools/taskGit.js';

/** Deploy-time defaults; env is read at the entry point, not in tools. */
export interface ServerOptions {
  defaultWorkspace?: string | undefined;
  workerLabel?: string | undefined; // recorded as claimed_by on every claim
  host?: string | null | undefined; // the machine this server runs on, recorded on every claim's live session
  executionId?: string | undefined; // stable ownership fence injected by a supervisor
  executionContext?: { get(): string | undefined; set(id: string | undefined): void };
  taskKey?: string | undefined; // dispatched workers may only claim their intended task
  stage?: 'description' | 'plan' | 'implementation' | undefined;
  /** Machine-local clone of the PINNED workspace (#46 remote workers): replaces the
   *  board-central task.repoPath in every path handed to the agent (protocol worktree,
   *  serialized detail) and in the submit guard, which must inspect THIS machine's repo. */
  repoPath?: string | undefined;
  /** task_git verify timeout; defaults to 20 minutes (tests shorten it). */
  verifyTimeoutMs?: number | undefined;
  /** The version this server tells an agent host on connect. Default: the build this process loaded. */
  version?: string | undefined;
}

export function taskGitEnabled(opts: ServerOptions): boolean {
  return Boolean(opts.taskKey && opts.defaultWorkspace && opts.workerLabel && opts.stage === 'implementation');
}

/** Swap the board-central repoPath for the machine-local clone — only for the pinned
 *  workspace; a task claimed from another workspace keeps its board path (no local clone
 *  is known for it, and the guard's cannot-reach fallback handles that as before). */
export function localizeRepo<T extends { workspace: string; repoPath: string }>(task: T, opts: ServerOptions): T {
  return opts.repoPath && task.workspace === opts.defaultWorkspace ? { ...task, repoPath: opts.repoPath } : task;
}

export function buildServer(core: McpCore, opts: ServerOptions = {}): McpServer {
  let activeExecutionId = opts.executionId;
  const context = opts.executionContext ?? { get: () => activeExecutionId, set: (id: string | undefined) => { activeExecutionId = id; } };
  const scoped = { ...opts, executionContext: context };
  const server = new McpServer({ name: 'agentfactory', version: opts.version ?? buildVersion() });
  registerListTasks(server, core, scoped);
  registerGetNextTask(server, core, scoped);
  registerGetTask(server, core, scoped);
  registerCreateTask(server, core, scoped);
  registerUpdateTask(server, core, scoped);
  registerAddComment(server, core, scoped);
  registerSubmitResult(server, core, scoped);
  registerUpdateStatus(server, core, scoped);
  registerCancelTask(server, core);
  registerRestartTask(server, core);
  registerReportProgress(server, core, scoped);
  registerTaskGit(server, core, scoped);
  return server;
}
