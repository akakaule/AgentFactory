import { Component, Suspense, lazy as reactLazy, useEffect, type ComponentType, type ReactNode } from 'react';

const RELOAD_KEY = 'af_view_reload';
const failed = new Set<() => void>();

export class ViewLoadError extends Error {}

/** Like React.lazy, but tags fetch failures as ViewLoadError and can be reset to retry after an outage. */
export function lazyView<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): T {
  const make = () => reactLazy(() => load().catch((e) => { failed.add(reset); throw new ViewLoadError(e instanceof Error ? e.message : String(e), { cause: e }); })) as ComponentType<any>;
  let Inner = make();
  const reset = () => { Inner = make(); };
  return ((props: Record<string, unknown>) => <Inner {...props} />) as unknown as T;
}

export function readViewRecovery(): { view: string; wsFilter: string } | null {
  try { const p = JSON.parse(sessionStorage.getItem(RELOAD_KEY) ?? 'null'); return typeof p?.view === 'string' && typeof p?.wsFilter === 'string' ? { view: p.view, wsFilter: p.wsFilter } : null; } catch { return null; }
}
function saveRecovery(view: string, wsFilter: string): boolean {
  try { sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ view, wsFilter })); return sessionStorage.getItem(RELOAD_KEY) !== null; } catch { return false; }
}
function hasUnsavedInput(): boolean {
  const sel = 'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="button"]):not([type="submit"])';
  return !!document.querySelector('[role="dialog"], form') || [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(sel)].some((el) => !el.closest('.af-search') && el.value.trim().length > 0);
}
async function boardUp(outer: AbortSignal): Promise<boolean> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  outer.addEventListener('abort', () => ctrl.abort(), { once: true });
  try {
    const [h, p] = await Promise.all([
      fetch('/health', { cache: 'no-store', signal: ctrl.signal }),
      fetch('/', { cache: 'no-store', signal: ctrl.signal }),
    ]);
    return h.ok && p.ok && (p.headers.get('content-type') ?? '').toLowerCase().includes('text/html');
  } catch { return false; } finally { clearTimeout(t); }
}
function resetFailed(): void { for (const r of failed) r(); failed.clear(); }
function Ready({ onReady }: { onReady: () => void }) { useEffect(onReady, [onReady]); return null; }

interface Props { children: ReactNode; content: string; wsFilter?: string; recoveredView?: string | null; busy?: () => boolean }

/** Holds a view loaded on demand; reloads once on a missing file after an update unless work is open or the board is away. */
export class LazyBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };
  private cancel: (() => void) | null = null;
  private reloading = false;
  private onceGuard: string | null = this.props.recoveredView ?? null;

  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidMount() { try { sessionStorage.removeItem(RELOAD_KEY); } catch { /* ignore */ } }
  override componentDidCatch(err: unknown) { if (err instanceof ViewLoadError) void this.recover(this.props.content); }
  override componentDidUpdate(before: Props) {
    if (before.content === this.props.content) return;
    this.cancel?.();
    if (this.state.failed) { resetFailed(); this.setState({ failed: false }); }
  }
  override componentWillUnmount() { this.cancel?.(); if (this.state.failed) resetFailed(); }

  private async recover(view: string) {
    this.cancel?.();
    const abort = new AbortController();
    let timer: ReturnType<typeof setInterval> | null = null;
    let probing = false;
    const retry = async () => {
      if (probing || abort.signal.aborted) return;
      probing = true; const up = await boardUp(abort.signal); probing = false;
      if (!up || abort.signal.aborted || this.props.content !== view) return;
      this.cancel?.(); resetFailed(); this.setState({ failed: false });
    };
    const onOnline = () => void retry();
    this.cancel = () => { abort.abort(); if (timer) clearInterval(timer); window.removeEventListener('online', onOnline); this.cancel = null; };
    if (await boardUp(abort.signal)) {
      if (abort.signal.aborted || this.props.content !== view || this.reloading || this.onceGuard === view) return;
      if (this.props.busy?.() || hasUnsavedInput() || !saveRecovery(view, this.props.wsFilter ?? 'all')) return;
      this.reloading = true; window.location.reload(); return;
    }
    if (abort.signal.aborted || this.props.content !== view) return;
    timer = setInterval(() => void retry(), 3000);
    window.addEventListener('online', onOnline);
  }

  private markReady = () => { if (this.onceGuard === this.props.content) this.onceGuard = null; };

  override render() {
    if (this.state.failed) {
      return (
        <div className="af-lazy" role="alert">
          <span>This part of the board could not be loaded. The board may have been updated since you opened the page.</span>
          <button className="af-mini" onClick={() => window.location.reload()}>Reload page</button>
        </div>
      );
    }
    return <Suspense fallback={<div className="af-lazy wait" role="status">Loading…</div>}>{this.props.children}<Ready key={this.props.content} onReady={this.markReady} /></Suspense>;
  }
}
