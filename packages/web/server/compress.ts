import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';

export type ContentEncoding = 'br' | 'gzip' | null;

/** Pick the best supported encoding from an `Accept-Encoding` header (prefers br, then gzip). */
export function negotiateEncoding(acceptEncoding: string | undefined | null): ContentEncoding {
  if (!acceptEncoding) return null;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of acceptEncoding.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName?.trim().toLowerCase();
    if (name !== 'br' && name !== 'gzip') continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(p.trim());
      if (m?.[1]) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (name === 'br') brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return null;
}

/** Compress a buffer. Synchronous, so it is only for bytes that are kept and sent again: the cached task
 *  list and the static files. Every database write drops the list, so it gets the quickest level; the static
 *  files are compressed once. */
export function compressPayload(raw: Buffer, encoding: 'br' | 'gzip', staticAsset = false): Buffer {
  if (encoding === 'br') {
    return brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: staticAsset ? 6 : 1,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
  }
  return gzipSync(raw, { level: staticAsset ? 6 : 1 });
}

/** Check whether an `If-None-Match` header matches a given ETag (weak comparison per RFC 9110). */
export function etagMatches(ifNoneMatch: string | undefined | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const norm = (t: string) => t.trim().replace(/^W\//i, '');
  const target = norm(etag);
  return trimmed.split(',').some((candidate) => norm(candidate) === target);
}
