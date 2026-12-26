export interface ExtractedJson { value: unknown; start: number; end: number; }

const LINE_START = /[ \t]*(\{\s*(?:"|$)|\[\s*[\{\]])/y;
const MALFORMED = 'Reviewer produced malformed or truncated review JSON; no verdict was recorded.';

function readBracketed(s: string, start: number): number {
  let depth = 0, str = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1;
  }
  return -1;
}

/** Extract one top-level JSON object from a reviewer/ballot answer (fail-closed, linear scan). */
export function extractReviewJson(body: string, keys: readonly string[] = ['verdict', 'findings']): ExtractedJson {
  let sawLine = false, hit: ExtractedJson | null = null, fallback: ExtractedJson | null = null;
  for (let pos = 0; pos < body.length; ) {
    LINE_START.lastIndex = pos;
    const m = LINE_START.exec(body);
    if (!m) { const nl = body.indexOf('\n', pos); pos = nl === -1 ? body.length : nl + 1; continue; }
    sawLine = true;
    const start = pos + m[0].length - m[1]!.length, end = readBracketed(body, start);
    if (end === -1) throw new Error(MALFORMED);
    let value: unknown;
    try { value = JSON.parse(body.slice(start, end)); } catch { throw new Error(MALFORMED); }
    if (Array.isArray(value)) throw new Error('review JSON must be an object');
    if (value && typeof value === 'object' && keys.some((k) => k in value)) {
      if (/\[\s*$/.test(body.slice(0, start)) || /^\s*[,\]]/.test(body.slice(end))) throw new Error('review JSON must be an object');
      if (hit) throw new Error('Reviewer produced multiple JSON objects; no verdict was recorded.');
      hit = { value, start, end };
    } else fallback ??= { value, start, end };
    pos = end;
  }
  if (sawLine) return (hit ?? fallback)!;
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error(body.includes('{') || body.includes('[') ? MALFORMED : 'Reviewer produced no review JSON');
  if (/\[\s*$/.test(body.slice(0, start))) throw new Error('review JSON must be an object');
  try { return { value: JSON.parse(body.slice(start, end + 1)), start, end: end + 1 }; } catch { throw new Error(MALFORMED); }
}

export const parseReviewJson = (body: string, keys?: readonly string[]): unknown => extractReviewJson(body, keys).value;
