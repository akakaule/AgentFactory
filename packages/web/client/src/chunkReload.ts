const KEY = 'af_chunk_reload';
const QUIET_MS = 60_000;

/**
 * A tab left open across a rebuild asks for files the new build no longer has. Reloading brings the new
 * page, so do that by itself, but only once a minute: when the reload did not help, LazyBoundary's notice
 * takes over. Vite fires the event for every dynamic import that fails; preventDefault() claims it.
 */
export function reloadOnceForNewBuild(event: Event, reload: () => void = () => window.location.reload()): void {
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < QUIET_MS) return;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    return; // without storage there is no telling whether this page was just reloaded
  }
  event.preventDefault();
  reload();
}
