import { dirname, join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { openCore, buildVersion, versionLabel } from '@agentfactory/core';
import { buildApp } from './app.js';
import { mountStatic } from './static.js';
import { Notifier, notifierConfigFromEnv } from './notifier.js';
import { CredentialMonitor, credentialCheckIntervalMs } from './credentialMonitor.js';
import { UsageScheduler } from './usageScheduler.js';

const dbPath = process.env['AGENTFACTORY_DB'] ?? './agentfactory.db';
const port = Number(process.env['PORT'] ?? 8787);

const authMode = process.env['AUTH_MODE'] ?? 'none';
if (authMode !== 'none' && authMode !== 'token') {
  throw new Error(`AUTH_MODE='${authMode}' is not supported yet (Phase 1 supports none|token; oidc lands in Phase 3)`);
}

// HTTP agent routes must validate the execution identity supplied by each request; a
// process-local facade cache must never fence an unrelated remote caller on its behalf.
const core = openCore(dbPath, { autoFence: false, largeCache: true });
const stateRoot = dirname(resolve(dbPath)), usageDir = join(stateRoot, '.agentfactory', 'usage');
const usageScheduler = new UsageScheduler(core, { dbPath: resolve(dbPath), usageDir, reviewerLogDirs: [join(stateRoot, 'logs')] });
const app = buildApp(core, { auth: { mode: authMode }, usageDir, onLocalUsageChange: () => usageScheduler.nudge() });

// Mount static SPA serving AFTER the API/SSE routes so /api/* and /events take precedence.
mountStatic(app);

// Unattended-loop notifier: when AF_NOTIFY_WEBHOOKS is set, alert on "needs a human" events.
const notifyCfg = notifierConfigFromEnv(process.env);
const notifier = notifyCfg ? new Notifier(notifyCfg, { core, fetch: (url, init) => fetch(url, init) }) : null;
notifier?.start();

// Git-credential monitor: probes each workspace's PAT so a rejected one raises the board banner and
// holds that workspace's implementation work (AF_CREDENTIAL_CHECK_MIN, default 15; 0 = off).
const credentialIntervalMs = credentialCheckIntervalMs(process.env);
const credentialMonitor = new CredentialMonitor(core, { intervalMs: credentialIntervalMs });
credentialMonitor.start();
usageScheduler.start();

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[agentfactory-web] AgentFactory ${versionLabel(buildVersion())}`);
  console.log(`[agentfactory-web] http://localhost:${info.port}  (db: ${dbPath}, auth: ${authMode})`);
  console.log(`[agentfactory-web] credential monitor ${credentialIntervalMs > 0 ? `on — every ${credentialIntervalMs / 60_000} min` : 'off'}`);
  if (notifyCfg) console.log(`[agentfactory-web] notifier on — ${notifyCfg.webhooks.length} webhook(s), events: ${[...notifyCfg.events].join(', ')}`);
});

let stopping = false;
const shutdown = (): void => {
  if (stopping) return;
  stopping = true;
  notifier?.stop();
  credentialMonitor.stop();
  usageScheduler.stop();
  server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
