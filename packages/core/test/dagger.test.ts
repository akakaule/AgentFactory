import { describe, it, expect } from 'vitest';
import { isDaggerCommand, findProvenVerification, LOCAL_CI_STATUS_CONTEXT } from '../src/dagger.js';
import type { EvidenceItem } from '../src/types.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

describe('isDaggerCommand', () => {
  it('detects bare, flagged, and path-qualified dagger invocations', () => {
    expect(isDaggerCommand('dagger call ci')).toBe(true);
    expect(isDaggerCommand('  dagger --progress=plain call ci')).toBe(true);
    expect(isDaggerCommand('dagger.exe check')).toBe(true);
    expect(isDaggerCommand('/usr/local/bin/dagger call test')).toBe(true);
    expect(isDaggerCommand('"C:\\Program Files\\Dagger\\dagger.exe" --progress=plain call ci')).toBe(true);
    expect(isDaggerCommand("'C:/tools/dagger.exe' call ci")).toBe(true);
  });

  it('rejects non-dagger commands and empty inputs', () => {
    expect(isDaggerCommand(null)).toBe(false);
    expect(isDaggerCommand(undefined)).toBe(false);
    expect(isDaggerCommand('')).toBe(false);
    expect(isDaggerCommand('   ')).toBe(false);
    expect(isDaggerCommand('npm test && npm run build')).toBe(false);
    expect(isDaggerCommand('echo dagger call ci')).toBe(false);
    expect(isDaggerCommand('my-dagger call ci')).toBe(false);
  });
});

describe('findProvenVerification', () => {
  const item = (over: Partial<EvidenceItem> = {}): EvidenceItem => ({
    source: 'runner',
    state: 'passed',
    headSha: HEAD,
    at: '2026-12-11T10:00:00.000Z',
    label: 'dagger --progress=plain call ci',
    ...over,
  });

  it('returns the newest passing runner verification matching the exact headSha (case-insensitive)', () => {
    const older = item({ at: '2026-12-11T09:00:00.000Z', label: 'dagger call build' });
    const newer = item({ at: '2026-12-11T10:00:00.000Z', headSha: HEAD.toUpperCase(), label: 'dagger call ci' });
    expect(findProvenVerification({ evidence: [older, newer] }, HEAD)).toEqual(newer);
  });

  it('never accepts self-reported, provider, stale, failed, or mismatched-SHA evidence', () => {
    const nonProven: EvidenceItem[] = [
      item({ source: 'reported', state: 'unverified', headSha: null }),
      item({ source: 'reported', state: 'passed', headSha: HEAD }),
      item({ source: 'provider', state: 'passed', headSha: HEAD }),
      item({ source: 'runner', state: 'stale', headSha: HEAD }),
      item({ source: 'runner', state: 'failed', headSha: HEAD }),
      item({ source: 'runner', state: 'errored', headSha: HEAD }),
      item({ source: 'runner', state: 'timed_out', headSha: HEAD }),
      item({ source: 'runner', state: 'passed', headSha: OTHER }),
      item({ source: 'runner', state: 'passed', headSha: null }),
    ];
    expect(findProvenVerification({ evidence: nonProven }, HEAD)).toBeNull();
    expect(findProvenVerification({ evidence: [item()] }, null)).toBeNull();
    expect(findProvenVerification({}, HEAD)).toBeNull();
  });

  it('requires the recorded command to match expectedCommand when provided', () => {
    const buildOnly = item({ label: 'npm run build' });
    const fullCi = item({ label: 'dagger --progress=plain call ci' });
    expect(findProvenVerification({ evidence: [buildOnly] }, HEAD, 'dagger --progress=plain call ci')).toBeNull();
    expect(findProvenVerification({ evidence: [buildOnly, fullCi] }, HEAD, '  dagger --progress=plain call ci  ')).toEqual(fullCi);
    expect(findProvenVerification({ evidence: [fullCi] }, HEAD, null)).toBeNull();
    expect(findProvenVerification({ evidence: [fullCi] }, HEAD, '   ')).toBeNull();
  });

  it('exposes the canonical local CI status context', () => {
    expect(LOCAL_CI_STATUS_CONTEXT).toBe('agentfactory/local-ci');
  });
});
