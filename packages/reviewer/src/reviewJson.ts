export interface ExtractedJson { value: unknown; start: number; end: number; }

/** Linear-time scan for top-level JSON values; rejects array-wrapped or multiple review objects. */
export function extractReviewJson(body: string, keys: readonly string[] = ['verdict', 'findings']): ExtractedJson {
  const stack: Array<{ ch: '{' | '['; pos: number }> = [], spans: Array<{ start: number; end: number }> = [];
  let saw = false, str = false, esc = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"' || c === '\n') str = false; continue; }
    if (c === '"' && stack.length > 0) { str = true; continue; }
    if (c === '{' || c === '[') {
      saw = true;
      let j = i + 1; while (j < body.length && /\s/.test(body[j]!)) j++;
      const next = body[j] ?? '';
      if (c === '{' ? next === '"' || next === '}' : next !== '' && '{["-tfn0123456789]'.includes(next)) stack.push({ ch: c, pos: i });
    } else if ((c === '}' || c === ']') && stack.at(-1)?.ch === (c === '}' ? '{' : '[')) {
      const { pos } = stack.pop()!;
      while (spans.length && spans.at(-1)!.start > pos) spans.pop();
      spans.push({ start: pos, end: i + 1 });
    }
  }
  const hasKey = (v: unknown): boolean => v !== null && typeof v === 'object' && (Array.isArray(v) ? v.some(hasKey) : keys.some((k) => k in v));
  const hits: ExtractedJson[] = [];
  let fallback: ExtractedJson | null = null;
  for (const { start, end } of spans) {
    try {
      const value: unknown = JSON.parse(body.slice(start, end));
      if (hasKey(value)) hits.push({ value, start, end }); else fallback ??= { value, start, end };
    } catch { /* non-JSON braces in prose */ }
  }
  if (hits.length > 1) throw new Error('Reviewer produced multiple JSON objects; no verdict was recorded.');
  if (hits[0] ?? fallback) return (hits[0] ?? fallback)!;
  throw new Error(saw ? 'Reviewer produced malformed or truncated review JSON; no verdict was recorded.' : 'Reviewer produced no review JSON');
}

export const parseReviewJson = (body: string, keys?: readonly string[]): unknown => extractReviewJson(body, keys).value;
