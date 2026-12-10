import { Hono } from 'hono';
import { canQuickApprove, needsYou } from '@agentfactory/core';
import type { Core } from '../types.js';
import { rejectService } from '../auth.js';

/**
 * Tasks currently waiting on the human, derived on the fly from task state (same rule as the
 * board's Needs you view) plus offline supervisor kinds and workspace repo paths for external
 * clients (such as the Herdr panel). Human-only: agents use /api/agent/*.
 */
export function needsYouRoutes(core: Core): Hono {
  const r = new Hono();
  r.get('/', rejectService, (c) => {
    const workspace = c.req.query('workspace') || undefined;
    const tasks = core.listTasks(workspace ? { workspace } : {});
    const items = needsYou(tasks).map((n) => ({
      ...n,
      quickApprove: canQuickApprove(n.task),
    }));
    const supervisors = core.listSupervisors();
    const downSupervisors = supervisors
      .filter((s) => !s.healthy && !supervisors.some((o) => o.healthy && o.kind === s.kind))
      .map((s) => ({ name: s.name, kind: s.kind }));
    const workspaces = core.listWorkspaces().map((w) => ({ name: w.name, repoPath: w.repoPath }));
    return c.json({ version: core.getVersion(), items, downSupervisors, workspaces });
  });
  return r;
}
