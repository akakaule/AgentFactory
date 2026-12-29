#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { cleanupStaleTemps, getLocalUsageSettings, hasActiveBoardWork, readDaysUsage } from '../usage/daily.js';

try { setPriority(constants.priority.PRIORITY_LOW); } catch { /* best-effort */ }

const { values } = parseArgs({
  args: process.argv.slice(2), strict: true, allowPositionals: false,
  options: { db: { type: 'string' }, out: { type: 'string' }, days: { type: 'string' }, 'reviewer-log': { type: 'string', multiple: true } },
});
const dbPath = values.db, outDir = values.out, days = (values.days ?? '').split(',').filter(Boolean);
if (!dbPath || !outDir || days.length === 0) process.exit(2);

mkdirSync(outDir, { recursive: true });
const lock = new DatabaseSync(join(outDir, 'usage.lock.db'));
try {
  try { lock.exec('BEGIN EXCLUSIVE'); }
  catch (e) { if ((e as { errcode?: number }).errcode === 5) process.exit(0); throw e; }
  cleanupStaleTemps(outDir);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const env = process.env;
    const now = env['AF_USAGE_NOW_MS'] ? () => new Date(Number(env['AF_USAGE_NOW_MS'])).toISOString() : undefined;
    const settings = getLocalUsageSettings(db);
    if (settings.enabled && !hasActiveBoardWork(db, now)) {
      await readDaysUsage(days, {
        db, outDir, nameRules: settings.nameRules, reviewerLogDirs: values['reviewer-log'] ?? [], boardFolders: settings.boardFolders,
        ...(env['AF_USAGE_CLAUDE_DIR'] ? { claudeDir: env['AF_USAGE_CLAUDE_DIR'] } : {}),
        ...(env['AF_USAGE_CODEX_DIR'] ? { codexSessionsDir: env['AF_USAGE_CODEX_DIR'] } : {}),
        ...(env['AF_USAGE_CODEX_ARCHIVED_DIR'] ? { codexArchivedDir: env['AF_USAGE_CODEX_ARCHIVED_DIR'] } : {}),
        ...(env['AF_USAGE_AGY_DIR'] ? { antigravityDir: env['AF_USAGE_AGY_DIR'] } : {}),
        ...(now ? { now } : {}),
      });
    }
  } finally { db.close(); }
} finally { lock.close(); }
process.exit(0);
