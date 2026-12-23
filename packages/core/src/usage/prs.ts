import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isInsideGitWorkTree } from './repo.js';
import { csvLine, fmtInt, renderTable } from './report.js';
import type { Engine, RepoSource } from './types.js';

export type GhRunner = (args: string[]) => Promise<string>;
type NonPrGroup = 'on main or detached' | 'after the merge' | 'branch without pull request' | 'not clear';
type BucketCost = { tokens: number; unpricedTokens: number; listPriceUsd: number | null };
type PrRow = BucketCost & {
  number: number; title: string; state: 'open' | 'merged' | 'closed'; author: string;
  createdDay: string; mergedOrClosedDay: string; byEngine: Record<Engine, BucketCost>;
  afterMerge: BucketCost; probablyAlso: BucketCost;
};
type GhPr = {
  number: number; title: string; state: 'open' | 'closed'; author: string | null;
  created_at: string; merged_at: string | null; closed_at: string | null; head_ref: string; head_repo: string | null;
};

const execFileAsync = promisify(execFile);
const NON_PR_GROUPS: readonly NonPrGroup[] = ['on main or detached', 'after the merge', 'branch without pull request', 'not clear'];
const ENGINES: readonly Engine[] = ['claude', 'codex', 'antigravity'];
const GH_JQ = '.[] | {number, title, state, author: .user.login, created_at, merged_at, closed_at, head_ref: .head.ref, head_repo: .head.repo.full_name}';
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}/;
const defaultRunGh: GhRunner = async (args) =>
  (await execFileAsync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })).stdout;

const emptyBucket = (): BucketCost => ({ tokens: 0, unpricedTokens: 0, listPriceUsd: null });
const addBucket = (dst: BucketCost, src: BucketCost): void => {
  dst.tokens += src.tokens; dst.unpricedTokens += src.unpricedTokens;
  if (src.listPriceUsd !== null) dst.listPriceUsd = (dst.listPriceUsd ?? 0) + src.listPriceUsd;
};
const prEndDay = (pr: GhPr): string => (pr.merged_at ?? pr.closed_at)?.slice(0, 10) ?? '';
const csvUsd = (b: BucketCost): string => (b.tokens === 0 ? '' : b.listPriceUsd === null ? 'unpriced' : b.listPriceUsd.toFixed(6));
const fmtUsd = (b: BucketCost): string =>
  b.tokens === 0 ? '-' : b.listPriceUsd === null ? 'unpriced' : b.unpricedTokens > 0 ? `$${b.listPriceUsd.toFixed(2)}*` : `$${b.listPriceUsd.toFixed(2)}`;
const cleanTitle = (s: string): string => s.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQ && ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
    else if (ch === '"') inQ = !inQ;
    else if (!inQ && ch === ',') { cells.push(cell); cell = ''; }
    else cell += ch;
  }
  if (inQ) throw new Error('Invalid usage.csv: unclosed quote.');
  return [...cells, cell];
}

function parseUsageCsv(filePath: string) {
  const lines = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').split('\n').filter(Boolean);
  if (lines.length === 0) throw new Error(`Empty usage.csv (${filePath}).`);
  const header = splitCsvLine(lines[0]!);
  if (!header.includes('repo_unknown_reason')) throw new Error('usage.csv is missing repo_unknown_reason; run npm run usage again.');
  const req = ['repo', 'repo_source', 'branch', 'utc_day', 'engine', 'total_tokens', 'unpriced_tokens', 'list_price_equivalent_usd', 'repo_unknown_reason'];
  const idx = req.map((c) => header.indexOf(c));
  if (idx.some((i) => i < 0)) throw new Error('usage.csv is missing required columns; run npm run usage again.');
  const [iRepo, iSrc, iBr, iDay, iEng, iTot, iUnp, iUsd, iReas] = idx as [number, number, number, number, number, number, number, number, number];
  const intCell = (v: string) => { const n = Number(v); if (!v || !Number.isInteger(n) || n < 0) throw new Error(`Invalid integer in usage.csv: "${v}".`); return n; };
  return lines.slice(1).map((line) => {
    const r = splitCsvLine(line);
    const [engine, repoSource, usdStr] = [r[iEng] as Engine, r[iSrc] as RepoSource, r[iUsd] ?? ''];
    const listPriceUsd = usdStr === '' ? null : Number(usdStr);
    if (!ENGINES.includes(engine)) throw new Error(`Invalid engine in usage.csv: "${engine}".`);
    if (!['file', 'inferred', 'unknown'].includes(repoSource)) throw new Error(`Invalid repo_source: "${repoSource}".`);
    if (listPriceUsd !== null && (!Number.isFinite(listPriceUsd) || listPriceUsd < 0)) throw new Error(`Invalid price: "${usdStr}".`);
    return {
      repo: r[iRepo] ?? '', repoSource, repoUnknownReason: r[iReas] ?? '', branch: r[iBr] ?? '', utcDay: r[iDay] ?? '', engine,
      cost: { tokens: intCell(r[iTot] ?? ''), unpricedTokens: intCell(r[iUnp] ?? ''), listPriceUsd },
    };
  });
}

async function fetchRepoPrs(repo: string, runGh: GhRunner): Promise<GhPr[]> {
  const endpoint = `repos/${repo}/pulls?state=all&sort=created&direction=asc&per_page=100`;
  const raw = await runGh(['api', '--hostname', 'github.com', '--method', 'GET', '--paginate', endpoint, '--jq', GH_JQ]);
  if (!raw.trim()) return [];
  const isDay = (v: unknown) => typeof v === 'string' && DAY_RE.test(v);
  const seen = new Set<number>();
  return raw.replace(/\r?\n$/, '').split(/\r?\n/).map((line, i) => {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { throw new Error(`Invalid JSON from gh for ${repo} (line ${i + 1}).`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Invalid PR from gh for ${repo} (line ${i + 1}).`);
    const p = parsed as Record<string, unknown>;
    const ok = typeof p.number === 'number' && Number.isInteger(p.number) && p.number > 0 && typeof p.title === 'string' &&
      (p.state === 'open' || p.state === 'closed') && Object.hasOwn(p, 'author') && (p.author === null || typeof p.author === 'string') &&
      isDay(p.created_at) && Object.hasOwn(p, 'merged_at') && (p.merged_at === null || isDay(p.merged_at)) &&
      Object.hasOwn(p, 'closed_at') && (p.closed_at === null || isDay(p.closed_at)) && typeof p.head_ref === 'string' && p.head_ref.length > 0 &&
      Object.hasOwn(p, 'head_repo') && (p.head_repo === null || typeof p.head_repo === 'string') &&
      (p.state !== 'closed' || p.merged_at !== null || p.closed_at !== null);
    if (!ok) throw new Error(`Missing or invalid PR field from gh for ${repo} (line ${i + 1}).`);
    if (seen.has(p.number as number)) throw new Error(`Duplicate PR #${p.number} from gh for ${repo}.`);
    seen.add(p.number as number);
    return p as unknown as GhPr;
  });
}

export function verifyControlSums(res: Awaited<ReturnType<typeof generatePrUsageReport>>): void {
  let rows = res.unlistedRows, tokens = res.unlistedTokens;
  for (const r of res.repos) {
    const sum = emptyBucket();
    for (const item of [...r.prs, ...r.groups]) addBucket(sum, item);
    r.total = sum;
    const sameUsd = (sum.listPriceUsd === null) === (r.expected.listPriceUsd === null) &&
      (sum.listPriceUsd === null || sum.listPriceUsd.toFixed(6) === r.expected.listPriceUsd!.toFixed(6));
    if (sum.tokens !== r.expected.tokens || sum.unpricedTokens !== r.expected.unpricedTokens || !sameUsd) {
      throw new Error(`Control sum mismatch for ${r.repo}: ${sum.tokens}/${sum.listPriceUsd?.toFixed(6) ?? 'unpriced'} != ${r.expected.tokens}/${r.expected.listPriceUsd?.toFixed(6) ?? 'unpriced'}.`);
    }
    rows += r.matchedRows;
    tokens += sum.tokens;
  }
  if (rows !== res.totalInputRows || tokens !== res.totalInputTokens) {
    throw new Error(`Control sum mismatch overall: ${rows} rows/${tokens} tokens != ${res.totalInputRows}/${res.totalInputTokens}.`);
  }
}

export async function generatePrUsageReport(options: { repos: string[]; inDir: string; runGh?: GhRunner; writeFiles?: boolean }) {
  const inDir = resolve(options.inDir);
  if (isInsideGitWorkTree(inDir)) throw new Error(`Refusing --in inside a git work tree (${inDir}).`);
  if (options.repos.length === 0) throw new Error('At least one repository is required (--repos owner/name).');
  const seen = new Set<string>();
  const repos = options.repos.map((raw) => {
    const r = raw.trim();
    const [o, n] = r.split('/');
    if (!REPO_RE.test(r) || !o || !n || o === '.' || o === '..' || n === '.' || n === '..') throw new Error(`Invalid repository "${raw}" (expected owner/name).`);
    if (seen.has(r.toLowerCase())) throw new Error(`Duplicate repository "${r}".`);
    seen.add(r.toLowerCase());
    return r;
  });

  const inputRows = parseUsageCsv(join(inDir, 'usage.csv'));
  const runGh = options.runGh ?? defaultRunGh;
  const allBranchPrs = new Map<string, { repoKey: string; pr: GhPr }[]>();
  const push = <V>(m: Map<string, V[]>, k: string, v: V) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  const makeState = (repo: string, branchPrs: Map<string, GhPr[]>) => ({
    repo, branchPrs, prRows: new Map<number, PrRow>(), exp: emptyBucket(), inferredTokens: 0, matchedRows: 0,
    groups: new Map(NON_PR_GROUPS.map((g) => [g, { group: g, ...emptyBucket() }])),
  });
  const states = new Map<string, ReturnType<typeof makeState>>();

  for (const repo of repos) {
    const key = repo.toLowerCase();
    const branchPrs = new Map<string, GhPr[]>();
    for (const pr of await fetchRepoPrs(repo, runGh)) {
      if (pr.head_repo?.toLowerCase() !== key) continue;
      push(branchPrs, pr.head_ref, pr);
      push(allBranchPrs, pr.head_ref, { repoKey: key, pr });
    }
    states.set(`github.com/${key}`, makeState(repo, branchPrs));
  }
  const getPr = (st: ReturnType<typeof makeState>, pr: GhPr): PrRow => {
    let row = st.prRows.get(pr.number);
    if (!row) {
      row = {
        number: pr.number, title: cleanTitle(pr.title), state: pr.merged_at ? 'merged' : pr.state,
        author: pr.author ?? 'unknown', createdDay: pr.created_at.slice(0, 10), mergedOrClosedDay: prEndDay(pr),
        ...emptyBucket(), byEngine: { claude: emptyBucket(), codex: emptyBucket(), antigravity: emptyBucket() },
        afterMerge: emptyBucket(), probablyAlso: emptyBucket(),
      };
      st.prRows.set(pr.number, row);
    }
    return row;
  };

  let unlistedRows = 0, unlistedTokens = 0, totalInputTokens = 0;
  const probablyAlsoTotal = emptyBucket();
  for (const row of inputRows) {
    totalInputTokens += row.cost.tokens;
    const st = states.get(row.repo.toLowerCase());
    if (!st) {
      unlistedRows++;
      unlistedTokens += row.cost.tokens;
      if (row.repoSource === 'unknown' && row.repoUnknownReason === 'missing_folder' &&
        row.branch && !['unknown', 'main', 'master', 'detached'].includes(row.branch)) {
        const hits = allBranchPrs.get(row.branch) ?? [];
        if (hits.length === 1 && (!prEndDay(hits[0]!.pr) || row.utcDay <= prEndDay(hits[0]!.pr))) {
          addBucket(getPr(states.get(`github.com/${hits[0]!.repoKey}`)!, hits[0]!.pr).probablyAlso, row.cost);
          addBucket(probablyAlsoTotal, row.cost);
        }
      }
      continue;
    }
    st.matchedRows++;
    addBucket(st.exp, row.cost);
    if (row.repoSource === 'inferred') st.inferredTokens += row.cost.tokens;
    if (['main', 'master', 'detached'].includes(row.branch)) addBucket(st.groups.get('on main or detached')!, row.cost);
    else if (!row.branch || row.branch === 'unknown') addBucket(st.groups.get('not clear')!, row.cost);
    else {
      const hits = st.branchPrs.get(row.branch) ?? [];
      if (hits.length !== 1) addBucket(st.groups.get(hits.length === 0 ? 'branch without pull request' : 'not clear')!, row.cost);
      else if (!prEndDay(hits[0]!) || row.utcDay <= prEndDay(hits[0]!)) {
        const pRow = getPr(st, hits[0]!);
        addBucket(pRow, row.cost);
        addBucket(pRow.byEngine[row.engine], row.cost);
      } else {
        addBucket(st.groups.get('after the merge')!, row.cost);
        addBucket(getPr(st, hits[0]!).afterMerge, row.cost);
      }
    }
  }

  const repoReports = [...states.values()].map((st) => ({
    repo: st.repo,
    prs: [...st.prRows.values()].sort((a, b) => b.tokens - a.tokens || b.afterMerge.tokens - a.afterMerge.tokens || b.probablyAlso.tokens - a.probablyAlso.tokens || b.number - a.number),
    groups: NON_PR_GROUPS.map((g) => st.groups.get(g)!),
    total: emptyBucket(), expected: st.exp, inferredTokens: st.inferredTokens, matchedRows: st.matchedRows,
  }));
  const result = { inDir, repos: repoReports, unlistedRows, unlistedTokens, probablyAlsoTotal, totalInputRows: inputRows.length, totalInputTokens };
  verifyControlSums(result);
  if (options.writeFiles !== false) {
    const header = 'repo,group,pr_number,title,state,author,created_day,merged_or_closed_day,tokens,list_price_equivalent_usd,unpriced_tokens,claude_usd,codex_usd,antigravity_usd,claude_unpriced_tokens,codex_unpriced_tokens,antigravity_unpriced_tokens,after_merge_tokens,after_merge_list_price_usd,after_merge_unpriced_tokens,probably_also_tokens,probably_also_list_price_usd,probably_also_unpriced_tokens';
    const csvRows = repoReports.flatMap((r) => [
      ...r.prs.map((p) => [
        r.repo, 'matched by branch', p.number, p.title, p.state, p.author, p.createdDay, p.mergedOrClosedDay,
        p.tokens, csvUsd(p), p.unpricedTokens, csvUsd(p.byEngine.claude), csvUsd(p.byEngine.codex), csvUsd(p.byEngine.antigravity),
        p.byEngine.claude.unpricedTokens, p.byEngine.codex.unpricedTokens, p.byEngine.antigravity.unpricedTokens,
        p.afterMerge.tokens, csvUsd(p.afterMerge), p.afterMerge.unpricedTokens,
        p.probablyAlso.tokens, csvUsd(p.probablyAlso), p.probablyAlso.unpricedTokens,
      ]),
      ...r.groups.map((g) => [r.repo, g.group, '', '', '', '', '', '', g.tokens, csvUsd(g), g.unpricedTokens, '', '', '', '', '', '', '', '', '', '', '', '']),
    ]);
    writeFileSync(join(inDir, 'usage-by-pr.csv'), [header, ...csvRows.map(csvLine)].join('\n') + '\n', 'utf8');
  }
  return result;
}

export function formatPrUsageReport(res: Awaited<ReturnType<typeof generatePrUsageReport>>): string {
  const lines = ['Token Usage per Pull Request (* = partial price, some tokens unpriced; "After Merge" is booked in the group and "probably also" is never added to any sum)'];
  const ctrlUsd = (b: BucketCost) => (b.tokens === 0 ? '-' : b.listPriceUsd === null ? 'unpriced' : b.unpricedTokens > 0 ? `$${b.listPriceUsd.toFixed(6)}*` : `$${b.listPriceUsd.toFixed(6)}`);
  const fmtSide = (b: BucketCost) => (b.tokens > 0 ? `${fmtInt(b.tokens)} (${fmtUsd(b)})` : '-');
  for (const r of res.repos) {
    lines.push('', `Repository: ${r.repo}  (inferred repository tokens: ${fmtInt(r.inferredTokens)})`, '  Pull Requests (matched by branch):', renderTable(
      ['PR', 'Title', 'State', 'Author', 'Created', 'End', 'Tokens', 'List Price', 'Unpriced', 'Claude', 'Codex', 'Antigravity', 'After Merge', 'Probably Also'],
      r.prs.map((p) => [
        `#${p.number}`, p.title, p.state, p.author, p.createdDay, p.mergedOrClosedDay || '-',
        fmtInt(p.tokens), fmtUsd(p), fmtInt(p.unpricedTokens), fmtUsd(p.byEngine.claude), fmtUsd(p.byEngine.codex), fmtUsd(p.byEngine.antigravity),
        fmtSide(p.afterMerge), fmtSide(p.probablyAlso),
      ]), 6,
    ), '', '  Groups (no pull request):', renderTable(
      ['Group', 'Tokens', 'List Price', 'Unpriced'],
      r.groups.map((g) => [g.group, fmtInt(g.tokens), fmtUsd(g), fmtInt(g.unpricedTokens)]), 1,
    ), `  Control sum: OK (tokens ${fmtInt(r.total.tokens)} == ${fmtInt(r.expected.tokens)}, list price ${ctrlUsd(r.total)} == ${ctrlUsd(r.expected)})`);
  }
  const pa = res.probablyAlsoTotal;
  lines.push('', `Probably also (missing_folder, never added to any sum): ${fmtInt(pa.tokens)} tokens, ${fmtUsd(pa)} (${fmtInt(pa.unpricedTokens)} unpriced tokens)`,
    `Repositories not named: ${fmtInt(res.unlistedRows)} rows, ${fmtInt(res.unlistedTokens)} tokens`, `CSV output: ${join(res.inDir, 'usage-by-pr.csv')}`);
  return lines.join('\n');
}
