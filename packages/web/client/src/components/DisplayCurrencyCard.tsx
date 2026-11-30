import { useEffect, useState } from 'react';
import type { DisplayCurrency, DisplayCurrencyCode } from '../types.js';
import { api } from '../api.js';
import { formatMoney, setDisplayCurrencyState, useDisplayCurrency } from '../currency.js';

/** Accepts `6.45` and the Danish `6,45`; null for an empty field, NaN for anything unparseable. */
const parseRate = (s: string): number | null => (s.trim() === '' ? null : Number(s.trim().replace(',', '.')));
const rateValid = (r: number | null) => r !== null && Number.isFinite(r) && r > 0 && r <= 100;

/** Agents › Prices: which currency the board shows costs in. Costs stay recorded in USD; DKK is a
 *  display conversion at the one rate entered here, applied to past and present spend alike. */
export function DisplayCurrencyCard() {
  const saved = useDisplayCurrency();
  const [currency, setCurrency] = useState<DisplayCurrencyCode>(saved.currency);
  const [rate, setRate] = useState(saved.usdToDkk === null ? '' : String(saved.usdToDkk));
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // the board's setting arrives after the first render; take it (and any later save) as the baseline
  useEffect(() => {
    setCurrency(saved.currency);
    setRate(saved.usdToDkk === null ? '' : String(saved.usdToDkk));
  }, [saved]);

  const parsed = parseRate(rate);
  const invalid = currency === 'DKK' && !rateValid(parsed)
    ? 'Enter how many kroner one dollar is (more than 0, at most 100).'
    : parsed !== null && !rateValid(parsed) ? 'The rate must be a number above 0 and at most 100.' : null;
  const next: DisplayCurrency = { currency, usdToDkk: invalid === null ? parsed : null };
  const dirty = invalid !== null || next.currency !== saved.currency || next.usdToDkk !== saved.usdToDkk;

  const save = () => {
    setSaving(true);
    setErr(null);
    api.setDisplayCurrency(next)
      .then((v) => { setDisplayCurrencyState(v); setDone(true); })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setSaving(false));
  };
  const pick = (c: DisplayCurrencyCode) => { setCurrency(c); setDone(false); };

  return (
    <section className="af-mcard" aria-label="Display currency">
      <header><h4>Show costs in</h4></header>
      <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
        <div className="af-range" role="group" aria-label="Display currency">
          {(['USD', 'DKK'] as const).map((c) => (
            <button key={c} type="button" className={currency === c ? 'on' : ''} aria-pressed={currency === c} onClick={() => pick(c)}>{c}</button>
          ))}
        </div>
        <label style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '12.5px' }}>
          1 USD =
          <input aria-label="Kroner per US dollar" inputMode="decimal" value={rate} placeholder="6.45" style={{ width: '80px' }}
            onChange={(e) => { setRate(e.target.value); setDone(false); }} />
          DKK
        </label>
        <button type="button" className="af-mini" disabled={saving || !dirty || invalid !== null} onClick={save}>
          {saving ? 'Saving…' : 'Save currency'}
        </button>
        {done && !dirty && <span className="af-mcard-hint" role="status">Saved</span>}
      </div>
      {invalid && <div className="af-err" role="alert">{invalid}</div>}
      {err && <div className="af-err">{err}</div>}
      <p className="af-mcard-hint">
        Costs are recorded in USD. DKK converts every cost, past and present, at this one rate
        {currency === 'DKK' && invalid === null ? ` (for example $10 shows as ${formatMoney(10, next)})` : ''}.
        Model prices below stay in USD.
      </p>
    </section>
  );
}
