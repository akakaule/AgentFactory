import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import type { MiddlewareHandler } from 'hono';

export type ContentEncoding = 'br' | 'gzip' | null;

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|manifest\+json)|image\/svg\+xml)/i;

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

/** Compress a buffer using the negotiated encoding (fast settings suitable for dynamic API responses). */
export function compressPayload(raw: Buffer, encoding: 'br' | 'gzip', staticAsset = false): Buffer {
  if (encoding === 'br') {
    return brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: staticAsset ? 6 : 4,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
  }
  return gzipSync(raw, { level: staticAsset ? 6 : 5 });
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

/** Append a token to a `Vary` header value without duplicating it. */
export function appendVary(existing: string | null, token: string): string {
  if (!existing) return token;
  const parts = existing.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) return existing;
  return `${existing}, ${token}`;
}

/**
 * Response compression middleware for JSON/text API routes. Skips already-encoded responses,
 * small payloads (< 1 KB), binary responses (attachments), and non-2xx/204 responses.
 */
export function apiCompressionMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    if (!res || res.status === 204 || res.status === 304 || res.status < 200 || res.status >= 300) return;
    if (res.headers.has('content-encoding')) return;
    const ct = res.headers.get('content-type') ?? '';
    if (!COMPRESSIBLE_RE.test(ct)) return;
    const enc = negotiateEncoding(c.req.header('accept-encoding'));
    if (!enc) return;
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length < MIN_COMPRESS_BYTES) {
      const headers = new Headers(res.headers);
      headers.set('content-length', String(body.length));
      c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
      return;
    }
    const compressed = compressPayload(body, enc, false);
    const headers = new Headers(res.headers);
    headers.set('content-encoding', enc);
    headers.set('content-length', String(compressed.length));
    headers.set('vary', appendVary(headers.get('vary'), 'Accept-Encoding'));
    c.res = new Response(compressed, { status: res.status, statusText: res.statusText, headers });
  };
}
