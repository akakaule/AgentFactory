import { serveStatic } from '@hono/node-server/serve-static';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono, MiddlewareHandler } from 'hono';
import { COMPRESSIBLE_CONTENT_TYPE_REGEX } from 'hono/utils/compress';
import { getMimeType } from 'hono/utils/mime';
import { compressPayload, etagMatches, negotiateEncoding } from './compress.js';

// Resolve the client dist directory relative to THIS compiled file's location.
// Compiled output lives at packages/web/server/dist/static.js
// Client bundle lives at   packages/web/client/dist/
// Relative from compiled file: ../../client/dist
//
// We use import.meta.url so the path is always correct regardless of process.cwd().
// @hono/node-server serveStatic accepts absolute paths even though the docs mention
// "relative to cwd" — the implementation uses path.join(root, filename) and
// fs.statSync, which honour absolute paths correctly.
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLIENT_DIR = join(__dirname, '../../client/dist');

// Vite's content hash: eight base64url characters before the extension. Asking for an upper-case letter,
// digit or underscore keeps plain names such as `user-document.txt` out.
const HASHED_ASSET = /^\/assets\/[\w./-]*-(?=[\w-]{0,7}[A-Z0-9_])[\w-]{8}(?:\.\w+)+$/;
const MAX_CACHED = 64; // several builds' worth; a long-lived server then starts over

interface CachedAsset { mtimeMs: number; size: number; raw: Buffer; br: Buffer | null; gzip: Buffer | null; etag: string; type: string }

/** Answers a plain GET or HEAD for a file with a content hash in its name from memory, compressed, and lets the
 *  browser keep it for good. Everything else is left to the handlers after it. */
function hashedAssets(clientDir: string): MiddlewareHandler {
  const cache = new Map<string, CachedAsset>();
  const load = (path: string): CachedAsset | null => {
    try {
      const file = realpathSync.native(join(clientDir, path));
      if (!file.startsWith(realpathSync.native(clientDir) + sep)) return null; // a link out of the folder
      const { mtimeMs, size } = statSync(file);
      const hit = cache.get(file);
      if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit;
      const raw = readFileSync(file);
      const etag = `W/"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
      const asset = { mtimeMs, size, raw, br: null, gzip: null, etag, type: getMimeType(file) ?? 'application/octet-stream' };
      if (cache.size >= MAX_CACHED) cache.clear();
      cache.set(file, asset);
      return asset;
    } catch {
      return null; // missing, or not a file
    }
  };
  return async (c, next) => {
    const plain = (c.req.method === 'GET' || c.req.method === 'HEAD') && !c.req.header('range');
    const asset = plain && HASHED_ASSET.test(c.req.path) ? load(c.req.path) : null;
    if (!asset) return next();
    const headers = new Headers({ 'content-type': asset.type, 'cache-control': 'public, max-age=31536000, immutable', etag: asset.etag });
    const compressible = asset.raw.length >= 1024 && COMPRESSIBLE_CONTENT_TYPE_REGEX.test(asset.type);
    if (compressible) headers.set('vary', 'Accept-Encoding');
    if (etagMatches(c.req.header('if-none-match'), asset.etag)) return new Response(null, { status: 304, headers });
    const encoding = compressible ? negotiateEncoding(c.req.header('accept-encoding')) : null;
    const body = encoding ? (asset[encoding] ??= compressPayload(asset.raw, encoding, true)) : asset.raw;
    if (encoding) headers.set('content-encoding', encoding);
    headers.set('content-length', String(body.length));
    return new Response(c.req.method === 'HEAD' ? null : body, { headers });
  };
}

// Mounted ONLY in the production entry (server/index.ts), AFTER the API/SSE routes,
// so /api/* and /events take precedence and everything else is served from the SPA bundle.
export function mountStatic(app: Hono, clientDir: string = DEFAULT_CLIENT_DIR): void {
  app.use('/assets/*', hashedAssets(clientDir));
  // Serve any static asset that exists in the client/dist directory.
  app.use('/*', serveStatic({ root: clientDir }));
  // Missing files under /assets/ must never receive index.html (bare /assets keeps the SPA fallback).
  app.all('/assets/*', (c, next) => (c.req.path.startsWith('/assets/') ? c.notFound() : next()));
  // SPA fallback: any unmatched request returns index.html so client-side routing works.
  app.get('*', serveStatic({ path: join(clientDir, 'index.html') }));
}
