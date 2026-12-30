import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type LocalUsageBucket, type LocalUsageMonth, type LocalUsageSettings, type UsageNameRule } from '../../api.js';
import { fmtNum, monthLabel } from '../../metrics.js';

const TOP_ROWS = 10, DAY_MS = 86_400_000, UNKNOWN = 'unknown project';
const shortMon = (iso: string) => new Date(`${iso}T00:00:00.000Z`).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
const longDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const lastFinishedUtcDay = (nowMs = Date.now()) => new Date(Date.parse(`${new Date(nowMs - 3_600_000).toISOString().slice(0, 10)}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);

/** Joins sorted YYYY-MM-DD strings into compact ranges like "1 Dec, 3–5 Dec, 19 Dec". */
export function formatDayRanges(days: readonly string[]): string {
  if (days.length === 0) return '';
  const sorted = [...days].sort(), parts: string[] = [];
  let start = sorted[0]!, prev = start;
  const flush = () => {
    const d1 = Number(start.slice(8)), d2 = Number(prev.slice(8)), mon = shortMon(start);
    parts.push(start === prev ? `${d1} ${mon}` : start.slice(0, 7) === prev.slice(0, 7) ? `${d1}–${d2} ${mon}` : `${d1} ${mon}–${d2} ${shortMon(prev)}`);
  };
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (Date.parse(`${cur}T00:00:00.000Z`) - Date.parse(`${prev}T00:00:00.000Z`) === DAY_MS) prev = cur;
    else { flush(); start = prev = cur; }
  }
  flush();
  return parts.join(', ');
}

function fmtBucket(b: LocalUsageBucket, money: (usd: number) => string): string {
  if (b.tokens === 0) return '—';
  if (b.usd === null) return 'no price';
  return money(b.usd) + (b.unpricedTokens > 0 ? '+' : '');
}

export function LocalUsagePanel({ ws = 'all', month, money }: { ws?: string; month: string; money: (usd: number) => string }) {
  const [settings, setSettings] = useState<LocalUsageSettings | null>(null);
  const [hidden, setHidden] = useState(false);
  const [data, setData] = useState<LocalUsageMonth | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [openSettings, setOpenSettings] = useState(false);
  const [since, setSince] = useState('');
  const [rules, setRules] = useState<UsageNameRule[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [badRules, setBadRules] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const gen = useRef(0), monthRef = useRef(month);
  monthRef.current = month;

  useEffect(() => {
    if (!api.getLocalUsageSettings) { setHidden(true); return; }
    let alive = true;
    api.getLocalUsageSettings()
      .then((s) => { if (alive) { setSettings(s); setSince(s.since ?? ''); setRules(s.nameRules.map((r) => ({ ...r }))); setFolders([...s.boardFolders]); } })
      .catch(() => { if (alive) setHidden(true); });
    return () => { alive = false; };
  }, []);

  const loadMonth = useCallback((m: string) => {
    const id = ++gen.current;
    setLoadErr(null);
    api.getLocalUsage(m)
      .then((res) => { if (gen.current === id && res.month === monthRef.current) setData(res); })
      .catch((e: { status?: number }) => {
        if (gen.current !== id) return;
        if (e?.status === 401 || e?.status === 403) setHidden(true);
        else setLoadErr('Could not load this month.');
      });
  }, []);

  useEffect(() => {
    setShowAll(false);
    if (settings?.enabled) loadMonth(month);
  }, [settings?.enabled, month, loadMonth]);

  if (hidden || !settings) return null;

  const maxStart = lastFinishedUtcDay();
  const buildDraft = (enabled: boolean): LocalUsageSettings | null => {
    const bad = rules.flatMap((r, i) => (Boolean(r.pattern.trim()) !== Boolean(r.project.trim()) ? [i] : []));
    setBadRules(bad);
    if (bad.length > 0) { setOpenSettings(true); return null; }
    if (since.trim() && since.trim() > maxStart) { setSaveErr('Start day must be the last finished day or earlier.'); return null; }
    return {
      ...settings, enabled, since: since.trim() || null,
      nameRules: rules.map((r) => ({ pattern: r.pattern.trim(), project: r.project.trim() })).filter((r) => r.pattern && r.project),
      boardFolders: folders.map((f) => f.trim()).filter(Boolean),
    };
  };

  const save = async (next: LocalUsageSettings | null) => {
    if (!next) return;
    setSaving(true); setSaveErr(null);
    try {
      const saved = await api.setLocalUsageSettings(next);
      setSettings(saved);
      if (saved.enabled) loadMonth(monthRef.current);
    } catch (e: unknown) { setSaveErr(e instanceof Error ? e.message : 'Could not save settings.'); }
    finally { setSaving(false); }
  };

  const wsNote = ws && ws !== 'all' ? ` · all projects, not only ${ws}` : '';
  const startField = (
    <label className="an-lu-field">
      <span>Start day</span>
      <span className="an-lu-date">
        <input type="date" aria-label="Start day" max={maxStart} value={since} onChange={(e) => setSince(e.target.value)} />
        <span className="an-minor">empty = from the last finished day; if days were read before, missing days since the first of them are read too</span>
      </span>
    </label>
  );
  const settingsBox = openSettings && (
    <fieldset disabled={saving} className="an-lu-settings">
      {startField}
      <div className="an-lu-group">
        <b>Project names</b>
        <span className="an-minor">The pattern has to match the whole folder or address; * stands for anything, for example *harbour*. Applies to days read from now on.</span>
        {rules.map((r, i) => (
          <div className="an-lu-rule" key={i}>
            <div className="an-lu-row">
              <input value={r.pattern} placeholder="Pattern (e.g. *harbour*)" onChange={(e) => { setBadRules(badRules.filter((x) => x !== i)); setRules(rules.map((x, j) => j === i ? { ...x, pattern: e.target.value } : x)); }} />
              <input value={r.project} placeholder="Project name" onChange={(e) => { setBadRules(badRules.filter((x) => x !== i)); setRules(rules.map((x, j) => j === i ? { ...x, project: e.target.value } : x)); }} />
              <button className="an-more" onClick={() => { setBadRules(badRules.filter((x) => x !== i).map((x) => x > i ? x - 1 : x)); setRules(rules.filter((_, j) => j !== i)); }}>Remove</button>
            </div>
            {badRules.includes(i) && <div className="an-caption">Fill in both pattern and project name, or remove this rule.</div>}
          </div>
        ))}
        <button className="an-more" onClick={() => setRules([...rules, { pattern: '', project: '' }])}>Add rule</button>
      </div>
      <div className="an-lu-group">
        <b>Board folders</b>
        <span className="an-minor">Work in these folders counts as work of the board, for example the folder of the board's own workers. Applies to days read from now on.</span>
        {folders.map((f, i) => (
          <div className="an-lu-row" key={i}>
            <input value={f} placeholder="Absolute folder path" onChange={(e) => setFolders(folders.map((x, j) => j === i ? e.target.value : x))} />
            <button className="an-more" onClick={() => setFolders(folders.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <button className="an-more" onClick={() => setFolders([...folders, ''])}>Add folder</button>
      </div>
      <div className="an-lu-actions">
        <button className="af-btn-primary" onClick={() => save(buildDraft(settings.enabled))}>Save settings</button>
        {settings.enabled && <><button className="an-more" onClick={() => save({ ...settings, enabled: false })}>Switch off</button><span className="an-minor">Switching off keeps existing day files.</span></>}
      </div>
      {saveErr && <div className="an-caption">{saveErr}</div>}
    </fieldset>
  );

  const cur = data?.month === month ? data : null, s = cur?.summary;
  const splitNote = cur?.exactSplitFrom === null
    ? "Some of the board's work may be counted under 'Everything else'."
    : typeof cur?.exactSplitFrom === 'string' && `${month}-01` < cur.exactSplitFrom
      ? `The split is exact from ${longDate(cur.exactSplitFrom)}; on earlier days, some of the board's work may be counted under 'Everything else'.`
      : null;
  const named = s ? s.projects.filter((p) => p.project !== UNKNOWN) : [];
  const unknownRow = s?.projects.find((p) => p.project === UNKNOWN);
  const shown = [...(showAll ? named : named.slice(0, TOP_ROWS)), ...(unknownRow ? [unknownRow] : [])];

  return (
    <section className="an-panel span" aria-label="On and outside the board">
      <div className="an-ph">
        <h3>On and outside the board</h3>
        {settings.enabled ? <small>· {monthLabel(month)} (UTC){wsNote}</small> : wsNote && <small>{wsNote}</small>}
        <button className="an-more right" onClick={() => setOpenSettings((v) => !v)}>Settings</button>
      </div>
      {settingsBox}
      {!settings.enabled ? (
        <>
          <p className="an-lu-lead">Reads the local files of Claude Code, Codex and Antigravity once a day to split your work into on the board and everything else; nothing is sent to any service; only this board shows it, and only numbers per project are kept.</p>
          <fieldset disabled={saving} className="an-lu-form">
            {!openSettings && startField}
            <button className="af-btn-primary" onClick={() => save(buildDraft(true))}>Switch on</button>
          </fieldset>
          {!openSettings && saveErr && <div className="an-caption">{saveErr}</div>}
        </>
      ) : loadErr ? (
        <div className="an-lu-actions"><p className="an-lu-lead">{loadErr}</p><button className="an-more" onClick={() => loadMonth(month)}>Try again</button></div>
      ) : !cur ? (
        <p className="an-lu-lead">Loading local usage…</p>
      ) : cur.days.length === 0 ? (
        <>
          <p className="an-lu-lead">{cur.hasAnyFiles ? `No days read for ${monthLabel(month)} (UTC).` : 'The first finished day is read soon, when no agent is working.'}</p>
          {cur.missingDays.length > 0 && <div className="an-caption">Missing days: {formatDayRanges(cur.missingDays)}.</div>}
        </>
      ) : s && s.totalTokens === 0 ? (
        <>
          <p className="an-lu-lead">No use counted for {monthLabel(month)} (UTC).</p>
          {cur.missingDays.length > 0 && <div className="an-caption">Missing days: {formatDayRanges(cur.missingDays)}.</div>}
          {splitNote && <div className="an-caption">{splitNote}</div>}
          {s.boardRunsUncertain > 0 && <div className="an-caption">Up to {s.boardRunsUncertain} runs of the board could not be recognised for certain. Their use may be counted under 'Everything else'.</div>}
          {s.incompleteSources > 0 && <div className="an-caption">Some local files could not be read, so these numbers may be too low.</div>}
        </>
      ) : s && (
        <>
          <div className="an-lu-totals">
            <div className="an-measure"><span className="an-measure-label">On the board</span><span className="an-big">{fmtBucket(s.onBoard, money)}</span><span className="an-context">{fmtNum(s.onBoard.tokens)} tokens</span></div>
            <div className="an-measure"><span className="an-measure-label">Everything else</span><span className="an-big">{fmtBucket(s.outside, money)}</span><span className="an-context">{fmtNum(s.outside.tokens)} tokens</span></div>
          </div>
          <p className="an-lu-lead">This is not a bill: it is what these tokens would cost at public list prices of {longDate(s.priceAsOf)}. {s.readUpTo && `Read up to ${longDate(s.readUpTo)}. `}Only this computer: work done on other computers is missing.</p>
          <div className="an-tablewrap">
            <table className="an-table">
              <thead><tr><th>Project</th><th className="r">On the board</th><th className="r">Everything else</th><th className="r">Tokens</th><th className="r">Share of cost</th></tr></thead>
              <tbody>
                {shown.map((p) => (
                  <tr key={p.project}>
                    <td className={p.project === UNKNOWN ? 'dim' : ''}>{p.project === UNKNOWN ? 'Project not known' : p.project}</td>
                    <td className="r mono">{fmtBucket(p.onBoard, money)}</td>
                    <td className="r mono">{fmtBucket(p.outside, money)}</td>
                    <td className="r mono">{fmtNum(p.totalTokens)}</td>
                    <td className="r mono">{p.costShare === null ? '—' : `${(p.costShare * 100).toFixed(1)}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {named.length > TOP_ROWS && <button className="an-more" onClick={() => setShowAll((v) => !v)}>{showAll ? 'Show top 10' : `Show all ${named.length} projects`}</button>}
          {cur.missingDays.length > 0 && <div className="an-caption">Missing days: {formatDayRanges(cur.missingDays)}.</div>}
          {s.unpricedModels.length > 0 && <div className="an-caption">Some tokens of {s.unpricedModels.join(', ')} have no price. They are counted; a + marks a cost that is missing them.</div>}
          {splitNote && <div className="an-caption">{splitNote}</div>}
          {s.boardRunsUncertain > 0 && <div className="an-caption">Up to {s.boardRunsUncertain} runs of the board could not be recognised for certain. Their use may be counted under 'Everything else'.</div>}
          {s.incompleteSources > 0 && <div className="an-caption">Some local files could not be read, so these numbers may be too low.</div>}
          <div className="an-caption">These figures can differ a lot from the chart above: the chart also counts the board's work on other computers, and these figures are counted from the programs' own files.</div>
        </>
      )}
    </section>
  );
}
