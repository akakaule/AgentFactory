/**
 * What a change touches, read from its unified diff by fixed patterns: no model, no git, no database.
 * It points a person at places that deserve a careful look. It can miss some, so an empty result
 * means "no matching patterns found", never "nothing there".
 */
export type AreaKind = 'deletes_data' | 'safeguard' | 'safeguard_changed' | 'database' | 'security';
export interface AreaPlace { path: string; line: string | null } // null = the file itself is the reason
/** `strong` (the safeguards only): the same place also deletes or updates data. */
export interface ChangeArea { kind: AreaKind; count: number; places: AreaPlace[]; strong: boolean }
export interface ChangedFile { path: string; added: number; removed: number; test: boolean; generated: boolean }
export interface ChangeAreas {
  areas: ChangeArea[];
  files: ChangedFile[]; // the first MAX_FILES; fileCount has them all
  fileCount: number;
  size: number;         // added + removed lines outside tests and generated files
  undetermined: string[];
}

const MAX_FILES = 200;
const MAX_PLACES = 5;
const MAX_LINE = 160;

const TEST = /(?:^|\/)(?:tests?|__tests__|e2e|fixtures)\/|\.(?:test|spec)\.[a-z]+$|Tests\.cs$/;
const GENERATED = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|packages\.lock\.json|dist\/.*)$|\.g\.cs$|\.Designer\.cs$/;
const IMAGE_OR_FONT = new Set('png jpg jpeg gif ico webp woff woff2 ttf'.split(' '));
const KNOWN = new Set([...IMAGE_OR_FONT, ...('ts tsx js mjs cjs jsx json jsonc css scss less html htm md sql yml yaml toml xml xaml py cs cshtml razor csproj props targets sln slnx resx config '
  + 'ps1 psm1 sh bat cmd txt svg vue svelte java kt go rs rb php c h cpp hpp swift tf bicep graphql proto lock '
  + 'gitignore gitattributes editorconfig npmrc nvmrc dockerignore example dockerfile makefile license codeowners').split(' ')]);

const DATABASE = /\b(?:CREATE|ALTER|DROP)\s+TABLE\b|\b(?:ADD|DROP)\s+COLUMN\b/i;
const DELETES = /\bDELETE\s+FROM\b|\bDROP\s+(?:TABLE|COLUMN)\b|\bTRUNCATE\b|deleteMany|RemoveRange|ExecuteDelete|\brm\s+-rf\b|\b(?:unlink|rm|rmdir)(?:Sync)?\(|\brmtree\b|\b(?:File|Directory)\.Delete\(/i;
const deletes = (line: string) => DELETES.test(line) || (/\bRemove-Item\b/i.test(line) && /-Recurse\b/i.test(line)); // two tests: one pattern would be slow on a hostile line
const UPDATES = /\bDELETE\s+FROM\b|\bUPDATE\s+\w+\s+SET\b/i;
const GUARD = /\brejectService\b|\brequireSupervisor\b|\[Authorize\b|\bassert[A-Z]\w*\(|\bcan[A-Z]\w*\(|\bWHERE\b/;
/** The guards of a line by name, each as often as it is there. */
const guardsIn = (line: string) => line.match(new RegExp(GUARD, 'g')) ?? [];
const ROUTE = /\b(?:r|app|router)\.(?:post|put|patch|delete)\(\s*['"`]\/|\[Http(?:Post|Put|Patch|Delete)\b|\bMap(?:Post|Put|Patch|Delete)\(/;
const PROGRAM = /['"](?:node:)?child_process['"]|\bProcess\.Start\(|\bsubprocess\b/;
const COMMENT = /^\s*(?:\/\/|\/?\*(?!.*\*\/\s*\S)|#(?!!)|--\s|<!--|$)/; // a closed comment with code after it is code
const GENERATED_NOTE = /\bauto-?generated\b|\bgenerated (?:by|from|code|file)\b/i;

const SECURITY_WORDS = new Set(['auth', 'login', 'password', 'token', 'secret', 'credential', 'permission', 'role', 'crypto', 'cors']);
const COUNTED_TOKENS = new Set(['usage', 'use', 'count', 'cost', 'price', 'telemetry', 'breakdown']); // beside "token": AI tokens
const PERSON_WORDS = ['auth', 'login', 'user', 'cookie']; // beside "session": somebody signed in, not an agent

/** The words of a path: split at separators and camelCase, lower case, plural to singular. */
function wordsOf(path: string): Set<string> {
  const words = path.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
  return new Set(words.flatMap((w) => (w.endsWith('s') ? [w, w.slice(0, -1)] : [w])));
}
function securityPath(path: string): boolean {
  if (path.startsWith('.github/workflows/')) return true;
  const words = wordsOf(path);
  if (words.has('session') && PERSON_WORDS.some((w) => words.has(w))) return true;
  const hits = [...SECURITY_WORDS].filter((w) => words.has(w));
  return hits.length > 0 && !(hits.length === 1 && hits[0] === 'token' && [...COUNTED_TOKENS].some((w) => words.has(w)));
}
function databasePath(path: string): boolean {
  const parts = path.toLowerCase().split('/');
  const name = parts.pop()!;
  return parts.some((p) => p === 'migrations' || p === 'schema') || /\.sql$|^(?:schema|migrate)\./.test(name);
}
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return name.slice(name.lastIndexOf('.') + 1);
}

interface Hunk { added: string[]; removed: string[] }
interface DiffFile { path: string; from: string | null; hunks: Hunk[]; binary: boolean; top: string[] } // top: the new file's first lines, when the diff shows them

/** Header lines are only read before a file's first hunk: inside one, content may look like them. */
function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: Hunk | null = null;
  let atTop = false;
  const name = (raw: string) => raw.replace(/\t$/, '').replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      files.push(file = { path: /^a\/(.*) b\/\1$/.exec(line.slice(11))?.[1] ?? '', from: null, hunks: [], binary: false, top: [] });
      hunk = null;
    } else if (!file) continue;
    else if (line.startsWith('@@')) {
      atTop = file.hunks.length === 0 && Number(/\+(\d+)/.exec(line)?.[1] ?? 9) <= 3;
      file.hunks.push(hunk = { added: [], removed: [] });
    } else if (hunk) {
      if (line[0] === '-') hunk.removed.push(line.slice(1));
      else {
        if (line[0] === '+') hunk.added.push(line.slice(1));
        if (atTop && file.top.length < 5) file.top.push(line.slice(1, 200));
      }
    } else if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      if (!line.endsWith('/dev/null')) file.path = name(line.slice(4));
    } else if (line.startsWith('rename from ')) file.from = name(line.slice(12));
    else if (line.startsWith('rename to ')) file.path = name(line.slice(10));
    else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) file.binary = true;
  }
  return files;
}

export function changeAreas(diff: string): ChangeAreas {
  const parsed = parseDiff(diff);
  const undetermined = parsed.length === 0 && diff.trim() !== '' ? ['the diff'] : [];
  const areas = new Map<AreaKind, ChangeArea>();
  const add = (kind: AreaKind, path: string, line: string | null, strong = false) => {
    const area = areas.get(kind) ?? { kind, count: 0, places: [], strong: false };
    area.count++;
    area.strong ||= strong;
    if (area.places.length < MAX_PLACES) area.places.push({ path, line: line === null ? null : line.slice(0, 2_000).trim().slice(0, MAX_LINE) });
    areas.set(kind, area);
  };
  // a guard that is taken out here and put in unchanged somewhere else has only moved
  const addedGuards = new Map<string, number>();
  const paths = (f: DiffFile) => (f.from === null ? [f.path] : [f.from, f.path]); // a renamed file is judged by both
  const isTest = (f: DiffFile) => paths(f).every((p) => TEST.test(p));
  const isDocument = (f: DiffFile) => paths(f).every((p) => /\.md$/i.test(p));
  for (const f of parsed) for (const h of f.hunks) for (const line of h.added)
    if (!TEST.test(f.path) && !/\.md$/i.test(f.path) && GUARD.test(line)) addedGuards.set(line.trim(), (addedGuards.get(line.trim()) ?? 0) + 1);

  let size = 0;
  const files = parsed.map((f): ChangedFile => {
    const { path, hunks } = f;
    const test = isTest(f);
    const renamed = paths(f).join(' → ');
    const generated = GENERATED.test(path) || f.top.some((l) => COMMENT.test(l) && GENERATED_NOTE.test(l));
    const file = { path, test, generated, added: hunks.reduce((n, h) => n + h.added.length, 0), removed: hunks.reduce((n, h) => n + h.removed.length, 0) };
    if (!test && !generated) size += file.added + file.removed;
    const extension = extensionOf(path);
    if (f.binary ? !IMAGE_OR_FONT.has(extension) : !KNOWN.has(extension)) undetermined.push(path || 'a file without a readable name');
    if (test || isDocument(f)) return file;

    const code = hunks.map((h) => ({ added: h.added.filter((l) => !COMMENT.test(l)), removed: h.removed.filter((l) => !COMMENT.test(l)) }));
    if (hunks.length === 0 || code.some((h) => h.added.length + h.removed.length > 0)) {
      if (paths(f).some(databasePath)) add('database', renamed, null);
      if (paths(f).some(securityPath)) add('security', renamed, null);
    }
    for (const h of code) {
      for (const line of h.added) {
        if (deletes(line)) add('deletes_data', path, line);
        if (DATABASE.test(line)) add('database', path, line);
        if (ROUTE.test(line) || PROGRAM.test(line)) add('security', path, line);
      }
      const strong = h.added.some((l) => deletes(l) || UPDATES.test(l));
      const stay = h.added.flatMap(guardsIn); // the same guard in an added line of the same place: edited, not gone
      for (const line of h.removed) {
        const guards = guardsIn(line);
        if (!guards.length) continue;
        const moved = addedGuards.get(line.trim()) ?? 0;
        if (moved > 0) addedGuards.set(line.trim(), moved - 1);
        const kept = guards.filter((g) => { const at = stay.indexOf(g); if (at >= 0) stay.splice(at, 1); return at >= 0; });
        if (moved === 0) add(kept.length === guards.length ? 'safeguard_changed' : 'safeguard', path, line, strong);
      }
    }
    return file;
  });
  const order: AreaKind[] = ['deletes_data', 'safeguard', 'safeguard_changed', 'database', 'security'];
  return {
    areas: order.flatMap((k) => areas.get(k) ?? []), files: files.slice(0, MAX_FILES), fileCount: files.length, size,
    undetermined: undetermined.length > MAX_PLACES ? [...undetermined.slice(0, MAX_PLACES), `${undetermined.length - MAX_PLACES} more files`] : undetermined,
  };
}
