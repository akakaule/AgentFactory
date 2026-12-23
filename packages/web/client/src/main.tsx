import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/shell.css';
import './styles/board.css';
import './styles/detail.css';
import './styles/list.css';
import './styles/live.css';
import './styles/analytics.css';
import './styles/intake.css';
import './styles/review.css';
import './styles/needs-you.css';
import './styles/workspaces.css';
import './styles/mobile.css';
import { App } from './App.js';
import { reloadOnceForNewBuild } from './chunkReload.js';

window.addEventListener('vite:preloadError', (e: Event) => reloadOnceForNewBuild(e));

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Register the service worker only in production builds — a SW in dev caches modules and
// causes the stale-build confusion this project has hit before. The SW itself is network-first.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
