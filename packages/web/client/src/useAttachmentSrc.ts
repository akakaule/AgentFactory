import { useEffect, useState } from 'react';
import * as apiMod from './api.js';

function safeGetToken(): string | null {
  try {
    return typeof apiMod.getToken === 'function' ? apiMod.getToken() : null;
  } catch {
    return null;
  }
}

function safeAttachmentUrl(id: number): string {
  try {
    return typeof apiMod.attachmentUrl === 'function' ? apiMod.attachmentUrl(id) : `/api/attachments/${id}`;
  } catch {
    return `/api/attachments/${id}`;
  }
}

function safeFetchAttachmentBlob(id: number): Promise<Blob> | null {
  try {
    return typeof apiMod.api?.fetchAttachmentBlob === 'function' ? apiMod.api.fetchAttachmentBlob(id) : null;
  } catch {
    return null;
  }
}

/**
 * Resolves an attachment id to an image/link URL that works in both AUTH_MODE=none and
 * AUTH_MODE=token. Without a bearer token (local none-mode or tests), returns the direct
 * `/api/attachments/:id` path with no extra fetch. With a token present, fetches the bytes
 * via the authenticated `rawFetch` helper, wraps them in an object URL, and revokes it on
 * unmount or id change so `<img src>` and `<a href>` never 401 or leak blob URLs.
 */
export function useAttachmentSrc(id: number): string | undefined {
  const token = safeGetToken();
  const direct = safeAttachmentUrl(id);
  const needsAuthFetch =
    Boolean(token) &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function';
  const [src, setSrc] = useState<string | undefined>(() => (needsAuthFetch ? undefined : direct));

  useEffect(() => {
    if (!needsAuthFetch) {
      setSrc(direct);
      return;
    }
    const req = safeFetchAttachmentBlob(id);
    if (!req) {
      setSrc(direct);
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    setSrc(undefined);
    req
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (alive) setSrc(undefined);
      });
    return () => {
      alive = false;
      if (objectUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(objectUrl);
    };
  }, [id, direct, needsAuthFetch, token]);

  return src;
}
