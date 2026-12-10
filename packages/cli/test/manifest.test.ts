import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadManifest, resolveRunPlan, saveManifest } from '../src/manifest.js';

describe('manifest', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('auto-discovers supervisors from existing *.config.json when agentfactory.json is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-manifest-'));
    temps.push(dir);
    writeFileSync(join(dir, 'dispatcher.config.json'), '{"db":"./agentfactory.db"}\n', 'utf8');
    writeFileSync(join(dir, 'watcher.config.json'), '{"db":"./agentfactory.db"}\n', 'utf8');

    const loaded = loadManifest(dir, {});
    expect(loaded.exists).toBe(false);
    expect(loaded.manifest.port).toBe(8787);
    expect(loaded.manifest.authMode).toBe('none');
    expect(loaded.manifest.services.web.enabled).toBe(true);
    expect(loaded.manifest.services.dispatcher.enabled).toBe(true);
    expect(loaded.manifest.services.reviewer.enabled).toBe(false);
    expect(loaded.manifest.services.watcher.enabled).toBe(true);
    expect(loaded.manifest.services.intake.enabled).toBe(false);
  });

  it('round-trips agentfactory.json and respects env overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-manifest-'));
    temps.push(dir);

    saveManifest(dir, {
      version: 1,
      db: './custom.db',
      port: 8790,
      authMode: 'none',
      dev: false,
      services: {
        web: { enabled: true },
        dispatcher: { enabled: true, config: 'dispatcher.config.json' },
        reviewer: { enabled: false, config: 'reviewer.config.json' },
        watcher: { enabled: false, config: 'watcher.config.json' },
        intake: { enabled: false, config: 'intake.config.json' },
      },
    });

    const loaded = loadManifest(dir, { PORT: '9100', AUTH_MODE: 'token' });
    expect(loaded.exists).toBe(true);
    expect(loaded.manifest.port).toBe(9100);
    expect(loaded.manifest.authMode).toBe('token');
    expect(loaded.manifest.db).toBe('./custom.db');
  });

  it('applies --only, --skip, and keeps web ordered first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-manifest-'));
    temps.push(dir);
    const { manifest } = loadManifest(dir, {});

    const plan = resolveRunPlan(dir, manifest, {
      only: ['reviewer', 'web', 'dispatcher'],
      skip: ['reviewer'],
      port: 8899,
      db: './data/af.db',
      authMode: 'token',
    });

    expect(plan.services).toEqual(['web', 'dispatcher']);
    expect(plan.port).toBe(8899);
    expect(plan.authMode).toBe('token');
    expect(plan.dbPath).toBe(resolve(dir, './data/af.db'));
  });
});
