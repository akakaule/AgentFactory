import { join } from 'node:path';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Core } from './types.js';
import { taskRoutes } from './routes/tasks.js';
import { agentOpsRoutes } from './routes/agentOps.js';
import { workspaceRoutes } from './routes/workspaces.js';
import { agentPromptRoutes } from './routes/agentPrompts.js';
import { engineRoutes } from './routes/engines.js';
import { agentModelRoutes } from './routes/agentModels.js';
import { modelPriceRoutes } from './routes/modelPrices.js';
import { quotaRoutes } from './routes/quota.js';
import { displayCurrencyRoutes } from './routes/displayCurrency.js';
import { localUsageRoutes } from './routes/localUsage.js';
import { analyticsRoutes } from './routes/analytics.js';
import { attachmentRoutes } from './routes/attachments.js';
import { agentRoutes } from './routes/agents.js';
import { supervisorRoutes } from './routes/supervisors.js';
import { otelRoutes } from './routes/otel.js';
import { telemetryRoutes } from './routes/telemetry.js';
import { attentionRoutes } from './routes/attention.js';
import { needsYouRoutes } from './routes/needsYou.js';
import { credentialRoutes } from './routes/credentials.js';
import { intakeRoutes } from './routes/intake.js';
import { authRoutes } from './routes/auth.js';
import { authMiddleware, type AuthConfig } from './auth.js';
import { mapError } from './errors.js';
import { registerSse } from './sse.js';
import { createOriginCache, type OriginUrlResolver } from './originCache.js';
import { buildVersion, type DiagnoseProbes } from '@agentfactory/core';
import { createTelemetryStore, seedFromMetrics, DEFAULT_CAP, type TelemetryStore } from './telemetry.js';

export function buildApp(core: Core, opts: { sseIntervalMs?: number; auth?: AuthConfig; telemetry?: TelemetryStore; resolveOrigin?: OriginUrlResolver;
  detectBaseBranch?: (repoPath: string) => Promise<string | null>; diagnoseProbes?: DiagnoseProbes;
  /** The version of the build this server runs. Default: the stamp it loaded (core's buildVersion()). */
  buildVersion?: string; usageDir?: string; onLocalUsageChange?: () => void; usageNow?: () => number;
} = {}): Hono {
  const auth = opts.auth ?? { mode: 'none' };
  const build = opts.buildVersion ?? buildVersion();
  // One ring shared between the OTLP receiver (writes) and the /api/telemetry read route. A ring
  // this app creates starts from the newest durable OTel rows, so a restart doesn't blank the view.
  const telemetry = opts.telemetry ?? createTelemetryStore();
  if (!opts.telemetry) seedFromMetrics(telemetry, core.recentTokenMetrics(DEFAULT_CAP));
  const app = new Hono();
  // Guard the data surface (/api/* and /events); the SPA shell (mounted later in the
  // production entry) and /auth stay public so the login flow can bootstrap. In 'none'
  // mode the guard resolves an anon principal and never 401s — today's local behavior.
  // Public liveness probe (no auth): is the server up and the DB reachable? `version` is the board's
  // change signal, so a watchdog can also detect a wedged DB; `buildVersion` is the build that runs.
  // Registered before the guards.
  app.get('/health', (c) => {
    try {
      return c.json({ ok: true, version: core.getVersion(), buildVersion: build });
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message }, 503);
    }
  });
  const guard = authMiddleware(core, auth);
  app.use('/api/*', guard);
  app.use('/events', guard);
  app.use('/v1/*', guard); // OTLP ingest — token mode requires a (service) token in OTLP headers
  const originCache = createOriginCache(opts.resolveOrigin);
  app.route('/auth', authRoutes(core, auth));
  app.route('/api/tasks', taskRoutes(core, { originCache }));
  // Which build the board runs, for the page foot. Not the change signal the client polls.
  app.get('/api/build', (c) => c.json({ version: build }));
  app.route('/api/agent', agentOpsRoutes(core, { buildVersion: build })); // #45: service-token agent ops (claim/submit/…)
  app.route('/api/workspaces', workspaceRoutes(core, { originCache, detectBaseBranch: opts.detectBaseBranch, diagnoseProbes: opts.diagnoseProbes }));
  app.route('/api/agent-prompts', agentPromptRoutes(core));
  app.route('/api/engines', engineRoutes(core));
  app.route('/api/agent-models', agentModelRoutes(core));
  app.route('/api/model-prices', modelPriceRoutes(core));
  app.route('/api/display-currency', displayCurrencyRoutes(core));
  app.route('/api/local-usage', localUsageRoutes(core, { usageDir: opts.usageDir ?? join(process.cwd(), '.agentfactory', 'usage'), onChange: opts.onLocalUsageChange, now: opts.usageNow }));
  app.route('/api/analytics', analyticsRoutes(core));
  app.route('/api/attachments', attachmentRoutes(core));
  app.route('/api/agents', agentRoutes(core));
  app.route('/api/supervisors', supervisorRoutes(core));
  app.route('/api/telemetry', telemetryRoutes(telemetry)); // live OTel feed (read side)
  app.route('/api/attention', attentionRoutes(core));
  app.route('/api/needs-you', needsYouRoutes(core));
  app.route('/api/credential-health', credentialRoutes(core));
  app.route('/api/quota', quotaRoutes(core));
  app.route('/api/intake', intakeRoutes(core));
  app.route('/api/intake-settings', intakeRoutes(core));
  app.route('/v1', otelRoutes(core, telemetry)); // OTLP/HTTP logs receiver → task_metric + live feed (POST /v1/logs)
  registerSse(app, core, opts.sseIntervalMs ?? 1000);
  app.onError((err, c) => {
    const httpErr = err instanceof HTTPException ? err : mapError(err);
    return httpErr.getResponse();
  });
  return app;
}
