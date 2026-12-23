import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context, Hono } from 'hono';
import { compressPayload, etagMatches, negotiateEncoding } from './compress.js';

// Resolve the client dist directory relative to THIS compiled file's location.
// Compiled output lives at packages/web/server/dist/static.js
// Client bundle lives at   packages/web/client/dist/
// Relative from compiled file: ../../client/dist
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLIENT_DIR = join(__dirname, '../../client/dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.map']);
const MIN_COMPRESS_BYTES = 1024;
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const REVALIDATE_CACHE = 'no-cache';
// Vite's content hash: eight base64url characters before the extension. Asking for an upper-case letter,
// digit or underscore keeps plain names such as `user-document.txt` out.
const HASHED_ASSET = /^\/assets\/.*-(?=[\w-]{0,7}[A-Z0-9_])[\w-]{8}(?:\.\w+)+$/;

interface CachedStaticFile {
  mtimeMs: number;
  size: number;
  raw: Buffer;
  br: Buffer | null;
  gzip: Buffer | null;
  etag: string;
  contentType: string;
  compressible: boolean;
}

/** What `read` makes of the file at `path`, or null when there is none or when its real location is outside
 *  `root`: a link in the client folder must not serve files from elsewhere. */
function loadStaticFile(root: string, path: string, read: (fullPath: string) => CachedStaticFile | null): CachedStaticFile | null {
  try {
    const fullPath = realpathSync.native(path);
    return fullPath.startsWith(realpathSync.native(root) + sep) ? read(fullPath) : null;
  } catch {
    return null; // missing, or gone between the check and the read
  }
}

function readStaticFile(cache: Map<string, CachedStaticFile>, fullPath: string): CachedStaticFile | null {
  const st = statSync(fullPath);
  if (!st.isFile()) return null;
  const hit = cache.get(fullPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const entry = { ...newEntry(fullPath), mtimeMs: st.mtimeMs, size: st.size };
  cache.set(fullPath, entry);
  return entry;
}

function newEntry(fullPath: string): CachedStaticFile {
  const raw = readFileSync(fullPath);
  const ext = extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const compressible = COMPRESSIBLE_EXTS.has(ext) && raw.length >= MIN_COMPRESS_BYTES;
  const hash = createHash('sha1').update(raw).digest('base64url').slice(0, 16);
  return {
    mtimeMs: 0,
    size: raw.length,
    raw,
    br: null,
    gzip: null,
    etag: `W/"${hash}"`,
    contentType,
    compressible,
  };
}

function serveCachedFile(c: Context, file: CachedStaticFile, cacheControl: string): Response {
  const headers = new Headers();
  headers.set('content-type', file.contentType);
  headers.set('cache-control', cacheControl);
  headers.set('etag', file.etag);
  if (file.compressible) headers.set('vary', 'Accept-Encoding');

  if (etagMatches(c.req.header('if-none-match'), file.etag)) {
    return new Response(null, { status: 304, headers });
  }

  let body = file.raw;
  if (file.compressible) {
    const enc = negotiateEncoding(c.req.header('accept-encoding'));
    if (enc === 'br') {
      file.br ??= compressPayload(file.raw, 'br', true);
      body = file.br;
      headers.set('content-encoding', 'br');
    } else if (enc === 'gzip') {
      file.gzip ??= compressPayload(file.raw, 'gzip', true);
      body = file.gzip;
      headers.set('content-encoding', 'gzip');
    }
  }
  headers.set('content-length', String(body.length));
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
}

// Mounted ONLY in the production entry (server/index.ts), AFTER the API/SSE routes,
// so /api/* and /events take precedence and everything else is served from the SPA bundle.
export function mountStatic(app: Hono, clientDir: string = DEFAULT_CLIENT_DIR): void {
  const root = resolve(clientDir);
  const indexPath = join(root, 'index.html');
  const cache = new Map<string, CachedStaticFile>();
  let shell: CachedStaticFile | null = null;
  // The shell is small and decides which build the browser runs, so it is read every time and compared by
  // content. A changed one names new assets: drop the previous build's, so the cache holds one build.
  const loadShell = (): CachedStaticFile | null => loadStaticFile(root, indexPath, (fullPath) => {
    const file = newEntry(fullPath);
    if (file.etag === shell?.etag) return shell;
    cache.clear();
    return (shell = file);
  });

  const handle = (c: Context) => {
    let reqPath: string;
    try {
      reqPath = decodeURIComponent(c.req.path);
    } catch {
      return c.text('Bad Request', 400);
    }
    const rel = reqPath.replace(/^\/+/, '');
    const path = resolve(root, rel);
    if (rel && path !== indexPath) {
      const file = loadStaticFile(root, path, (fullPath) => readStaticFile(cache, fullPath));
      if (file) return serveCachedFile(c, file, HASHED_ASSET.test(reqPath) ? IMMUTABLE_CACHE : REVALIDATE_CACHE);
      // Missing hashed asset must 404 rather than returning HTML (prevents broken script execution).
      if (reqPath.startsWith('/assets/')) return c.notFound();
    }
    const indexFile = loadShell();
    if (!indexFile) return c.notFound();
    return serveCachedFile(c, indexFile, REVALIDATE_CACHE);
  };

  app.get('*', handle);
  app.on('HEAD', '*', handle);
}
