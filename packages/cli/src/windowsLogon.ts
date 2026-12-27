import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadDotEnv } from './env.js';
import { loadManifest, resolveRunPlan } from './manifest.js';
import { checkBuildState } from './runtime.js';
import { logsDir } from './state.js';
import type { DoctorCheck } from './types.js';

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE = 'AgentFactory';
export const MAX_RUN_COMMAND_LENGTH = 260;
export type RegExec = (args: readonly string[]) => string;

export interface LogonOptions {
  rootDir: string;
  platform?: NodeJS.Platform | undefined;
  nodePath?: string | undefined;
  execReg?: RegExec | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  fileExists?: ((path: string) => boolean) | undefined;
  log?: ((line: string) => void) | undefined;
  errorLog?: ((line: string) => void) | undefined;
}

export function defaultRegExec(args: readonly string[]): string {
  if (process.env['VITEST']) throw new Error('real reg.exe must never be called in tests');
  return execFileSync('reg.exe', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

const afScript = (rootDir: string): string => join(resolve(rootDir), 'packages', 'cli', 'scripts', 'af.mjs');
const normPath = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const parseCmd = (raw: string): { nodePath: string; scriptPath: string } | null => {
  const m = /^"([^"]+)"\s+"([^"]+)"\s+start\s+--no-build\s+--logon$/.exec(raw.trim());
  return m ? { nodePath: m[1]!, scriptPath: m[2]! } : null;
};

function readRun(exec: RegExec): { type: string; value: string } | null {
  try {
    const m = /^\s*AgentFactory\s+(REG_\w+)\s+(.+)$/im.exec(exec(['query', RUN_KEY, '/v', RUN_VALUE]));
    return m ? { type: m[1]!.toUpperCase(), value: m[2]!.replace(/\r$/, '') } : null;
  } catch (err) {
    if ((err as { status?: number }).status === 1) return null;
    throw err;
  }
}

const ownEntry = (entry: { type: string; value: string } | null, script: string) => {
  const parsed = entry?.type === 'REG_SZ' ? parseCmd(entry.value) : null;
  return parsed && normPath(parsed.scriptPath) === normPath(script) ? parsed : null;
};

export function appendLogonOutcome(rootDir: string, outcome: string): void {
  mkdirSync(logsDir(rootDir), { recursive: true });
  appendFileSync(join(logsDir(rootDir), 'logon.log'), `${new Date().toISOString()} ${outcome.replace(/[\r\n]+/g, ' ').trim()}\n`, 'utf8');
}

export function runInstall(opts: LogonOptions): number {
  const log = opts.log ?? console.log, errLog = opts.errorLog ?? console.error;
  if ((opts.platform ?? process.platform) !== 'win32') { errLog('Start at logon is only supported on Windows.'); return 1; }
  const plan = resolveRunPlan(opts.rootDir, loadManifest(opts.rootDir, loadDotEnv(opts.rootDir, opts.env ?? process.env).merged).manifest, {});
  const script = afScript(opts.rootDir), exists = opts.fileExists ?? existsSync;
  const hasCli = [script, join(opts.rootDir, 'packages/cli/dist/index.js'), join(opts.rootDir, 'packages/core/dist/index.js'), join(opts.rootDir, 'packages/core/dist/build-version.json')].every(exists);
  if (!hasCli || (!plan.dev && !checkBuildState(opts.rootDir, plan.services).ready)) { errLog('Compiled dist/ output is missing. Run "npm run build" first.'); return 1; }
  const nodePath = opts.nodePath ?? process.execPath;
  if (/["\r\n]/.test(nodePath) || /["\r\n]/.test(script)) { errLog('Node or checkout path contains unsupported quote or newline characters.'); return 1; }
  const cmd = `"${nodePath}" "${script}" start --no-build --logon`;
  if (cmd.length > MAX_RUN_COMMAND_LENGTH) { errLog(`Logon command is ${cmd.length} characters, exceeding Windows' ${MAX_RUN_COMMAND_LENGTH}-character Run limit.`); return 1; }
  const exec = opts.execReg ?? defaultRegExec, existing = readRun(exec);
  if (existing && !ownEntry(existing, script)) { errLog(`Refusing to overwrite existing ${RUN_KEY}\\${RUN_VALUE}: ${existing.value}`); return 1; }
  exec(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', cmd, '/f']);
  log(`Wrote ${RUN_KEY} -> ${RUN_VALUE} = ${cmd}\nTo undo: npm run af -- uninstall`);
  if (plan.authMode !== 'token') log(`Note: authMode is "${plan.authMode}", so the board starts without sign-in.`);
  return 0;
}

export function runUninstall(opts: LogonOptions): number {
  const log = opts.log ?? console.log, errLog = opts.errorLog ?? console.error;
  if ((opts.platform ?? process.platform) !== 'win32') { errLog('Start at logon is only supported on Windows.'); return 1; }
  const exec = opts.execReg ?? defaultRegExec, existing = readRun(exec);
  if (!existing) { log('AgentFactory is not installed to start at logon.'); return 0; }
  if (!ownEntry(existing, afScript(opts.rootDir))) { errLog(`Refusing to remove ${RUN_KEY}\\${RUN_VALUE} (not this checkout): ${existing.value}`); return 1; }
  exec(['delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
  log(`Removed ${RUN_KEY} -> ${RUN_VALUE}. Running services were not stopped.`);
  return 0;
}

export function inspectLogon(opts: Pick<LogonOptions, 'rootDir' | 'execReg' | 'fileExists'>): DoctorCheck {
  const mk = (status: DoctorCheck['status'], detail: string, hint?: string): DoctorCheck => ({ id: 'autostart', label: 'Start at logon', status, detail, ...(hint ? { hint } : {}) });
  const existing = readRun(opts.execReg ?? defaultRegExec);
  if (!existing) return mk('ok', 'Not installed (run "npm run af -- install" to start at logon)');
  const parsed = existing.type === 'REG_SZ' ? parseCmd(existing.value) : null;
  if (!parsed) return mk('warn', `Run value "${RUN_VALUE}" is not managed by AgentFactory: ${existing.value}`);
  if (normPath(parsed.scriptPath) !== normPath(afScript(opts.rootDir))) return mk('warn', `Installed for another checkout (${parsed.scriptPath})`);
  const exists = opts.fileExists ?? existsSync;
  const missing = [...(!exists(parsed.nodePath) ? [`node (${parsed.nodePath})`] : []), ...(!exists(parsed.scriptPath) ? [`checkout (${parsed.scriptPath})`] : [])];
  if (missing.length > 0) return mk('warn', `Installed, but missing ${missing.join(' and ')}`, 'Run "npm run af -- install" to update.');
  const logFile = join(logsDir(opts.rootDir), 'logon.log');
  const last = existsSync(logFile) ? readFileSync(logFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) : undefined;
  return last && !/^\S+ (?:started|already running)$/.test(last) ? mk('warn', `Last logon failed: ${last}`) : mk('ok', `Installed (${parsed.nodePath})`);
}
