import { Component, Suspense, type ReactNode } from 'react';

/**
 * Holds content that is loaded on demand: a loading note while its file is on the way, and a notice with a
 * reload action when it cannot be loaded or shown. Without it React would remove the whole board.
 * `content` names what is inside; when it changes, a failure is forgotten.
 * `floating` is for drawers and dialogs, which have no place of their own in the page.
 */
export class LazyBoundary extends Component<{ children: ReactNode; content?: string; floating?: boolean }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  override componentDidUpdate(before: { content?: string }) {
    if (this.state.failed && before.content !== this.props.content) this.setState({ failed: false });
  }

  override render() {
    const place = this.props.floating ? ' floating' : '';
    if (this.state.failed) {
      return (
        <div className={`af-lazy${place}`} role="alert">
          <span>This part of the board could not be loaded. The board may have been updated since you opened the page.</span>
          <button className="af-mini" onClick={() => window.location.reload()}>Reload page</button>
        </div>
      );
    }
    return <Suspense fallback={<div className={`af-lazy wait${place}`} role="status">Loading…</div>}>{this.props.children}</Suspense>;
  }
}
