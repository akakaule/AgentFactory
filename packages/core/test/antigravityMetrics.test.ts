import { describe, expect, it } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { addTaskMetrics } from '../src/ops/addTaskMetrics.js';
import { getTask } from '../src/ops/getTask.js';
import { setModelPrices } from '../src/modelPrices.js';

describe('Antigravity usage metrics', () => {
  it('prices a report that names its cached tokens from the board price table', () => {
    const db = makeTestDb();
    setModelPrices(db, { 'gemini-4-neon': { input: 2, cachedInput: 0.5, output: 10 } });
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    // 1M in (400k cached) + 100k out = 0.6*2 + 0.4*0.5 + 0.1*10 = 2.4
    addTaskMetrics(db, task.key, { model: 'gemini-4-neon', tokensIn: 1_000_000, tokensCached: 400_000, tokensOut: 100_000, reportedBy: 'antigravity:w#AF-1-a1', role: 'worker' });
    const m = getTask(db, task.key).metrics;
    expect(m.costUsd).toBeCloseTo(2.4);
    expect(m.tokenBreakdown).toEqual([
      expect.objectContaining({ agent: 'antigravity', model: 'gemini-4-neon', tokensIn: 1_000_000, tokensOut: 100_000 }),
    ]);
  });

  it('leaves an unpriced model, or a report without cached tokens, without a cost', () => {
    const db = makeTestDb();
    setModelPrices(db, { 'gemini-4-neon': { input: 2, cachedInput: 0.5, output: 10 } });
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    addTaskMetrics(db, task.key, { model: 'gemini-4-hydrogen', tokensIn: 10, tokensCached: 0, tokensOut: 1, reportedBy: 'antigravity:w' });
    addTaskMetrics(db, task.key, { model: 'gemini-4-neon', tokensIn: 10, tokensOut: 1, reportedBy: 'worker' }); // old callers: unchanged
    expect(getTask(db, task.key).metrics.costUsd).toBeNull();
  });

  it('a reported cost always wins over the table', () => {
    const db = makeTestDb();
    setModelPrices(db, { 'gemini-4-neon': { input: 2, cachedInput: 0.5, output: 10 } });
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    addTaskMetrics(db, task.key, { model: 'gemini-4-neon', tokensIn: 1_000_000, tokensCached: 0, tokensOut: 0, costUsd: 0.01, reportedBy: 'antigravity:w' });
    expect(getTask(db, task.key).metrics.costUsd).toBeCloseTo(0.01);
  });
});
