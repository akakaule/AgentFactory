import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { runUp } from '../src/commands/lifecycle.js';
import { readStartTimes } from '../src/processStart.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { judge, readRuntimeState } from '../src/state.js';
import type { LauncherState, ManagedProcessState, ServiceName } from '../src/types.js';

const roots: string[] = [];
const strangers: ChildProcess[] = [];
const running: Promise<unknown>[] = [];
const aborts: AbortController[] = [];
const launchers: LauncherState[] = [];

/**
 * A part that does nothing but stay alive. It writes down its id, so a second copy cannot hide, and
 * it ends by itself once its config file is deleted. So no test ends a part by an id it read.
 */
const PART = `import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => { if (!existsSync(process.argv[2])) process.exit(); }, 100);
`;

/** A board that answers its health check only after a while. */
const SLOW_BOARD = `import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const since = Date.now();
createServer((req, res) => {
  res.statusCode = Date.now() - since > 5000 ? 200 : 503;
  res.end(JSON.stringify({ ok: res.statusCode === 200 }));
}).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => { if (!existsSync(join(process.cwd(), 'web.config.json'))) process.exit(); }, 100);
`;

/** A checkout of its own whose parts are stand-ins: no database, and a port only for the slow board. */
export function checkout(port?: number): string {
  const root = mkdtempSync(join(tmpdir(), 'af-cli-launcher-'));
  roots.push(root);
  const write = (file: string, text: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text, 'utf8');
  };
  write('packages/core/dist/index.js', '// stub\n');
  write('packages/web/server/dist/index.js', SLOW_BOARD);
  write('packages/web/client/dist/index.html', '<html></html>\n');
  write('web.config.json', '{}\n');
  write('agentfactory.json', JSON.stringify({ version: 1, port: port ?? 1, services: { web: { enabled: port !== undefined } } }));
  for (const name of ['intake', 'watcher']) {
    write(`packages/${name}/dist/index.js`, PART);
    write(`${name}.config.json`, '{}\n');
  }
  return root;
}

/** The id of every copy of a part that was ever started in this checkout. */
export function copiesOf(root: string, name: ServiceName): number[] {
  const file = join(root, `${name}.config.json.pids`);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const end = text.lastIndexOf('\n');
  if (end <= 0) return [];
  return text.slice(0, end).split('\n').filter(Boolean).map(Number);
}

export async function waitForCopy(root: string, name: ServiceName, count = 1): Promise<number> {
  for (let i = 0; i < 400 && copiesOf(root, name).length < count; i++) await sleep(50);
  const pid = copiesOf(root, name)[count - 1];
  if (pid === undefined) throw new Error(`${name} did not start`);
  return pid;
}

export interface Outcome {
  code: number | 'still running';
  said: string;
}

/** Runs a command and collects what it says. One that is still at work after a while started something. */
export async function run(command: typeof runUp, root: string, only?: ServiceName): Promise<Outcome> {
  const lines: string[] = [];
  const say = (line: string): void => void lines.push(line);
  const abort = new AbortController();
  aborts.push(abort);
  const work = command({ rootDir: root, only: only && [only], noBuild: true, env: {}, signal: abort.signal, log: say, errorLog: say });
  running.push(work.catch(() => {}));
  const code = await Promise.race([work, sleep(15_000).then(() => 'still running' as const)]);
  if (command.name === 'runStart') {
    try {
      const l = readRuntimeState(root).launcher;
      if (l?.background) launchers.push(l);
    } catch {
      // ignore damaged/absent state
    }
  }
  return { code, said: lines.join('\n') };
}

/** A live process that no `af` command started. */
export function stranger(): ChildProcess & { pid: number } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  strangers.push(child);
  return child as ChildProcess & { pid: number };
}

/** The start time `af` would have recorded for a living process. */
export function startOf(pid: number): string {
  const start = readStartTimes([pid]).get(pid);
  if (!start) throw new Error(`no start time for PID ${pid}`);
  return start;
}

/** Whether the process this test holds still runs, whatever the state file says. */
export async function stillRuns(child: ChildProcess): Promise<boolean> {
  await sleep(200);
  return child.exitCode === null && child.signalCode === null;
}

export function writeState(root: string, state: { launcher?: unknown; intake?: Partial<ManagedProcessState> }): void {
  mkdirSync(join(root, '.agentfactory'), { recursive: true });
  const intake = state.intake && { name: 'intake', mode: 'dist', logFile: join(root, 'intake.log'), foreground: false, ...state.intake };
  writeFileSync(join(root, '.agentfactory/state.json'), JSON.stringify({ version: 1, launcher: state.launcher, processes: intake ? { intake } : {} }), 'utf8');
}

/** From here on this process cannot write the state file: a folder is in the place of its temporary file. */
export function failStateWrites(root: string): void {
  mkdirSync(join(root, `.agentfactory/state.json.${process.pid}.tmp`));
}

export async function cleanUp(): Promise<void> {
  for (const abort of aborts.splice(0)) abort.abort();
  for (const child of strangers.splice(0)) child.kill();
  for (const root of roots) {
    try {
      const l = readRuntimeState(root).launcher;
      if (l?.background) launchers.push(l);
    } catch {
      // ignore damaged/absent state
    }
  }
  for (const l of launchers.splice(0)) {
    if (judge([l])[0]?.verdict === 'ours') await terminatePid(l.pid, 4000, () => judge([l])[0]?.verdict === 'ours');
  }
  for (const root of roots) for (const name of ['web', 'intake', 'watcher']) rmSync(join(root, `${name}.config.json`), { force: true });
  await Promise.all(running.splice(0));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
