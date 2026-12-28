import { describe, it, expect } from 'vitest';
import { POST_MERGE_CHECK_PUBLICATION_MS, expectedRevisionOf, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import { syncOutbound, type AdoSyncContext } from '../src/adoSync.js';
import { makeAzdoWorkItems } from '../src/providers/azdoWorkItems.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { ADO_ORIGIN, GH_ORIGIN, makeConfig, makeCore, makeDeps } from './helpers.js';

/**
 * The ado-bridge backlog loop, ported into the watcher: a workspace whose origin is Azure DevOps
 * and whose `adoSync` settings are enabled gets its matching work items claimed and imported as
 * `AB#<id>:` tasks, and its board state written back to the items.
 */

const ORG = 'https://dev.azure.com/acme';
const PROJ = `${ORG}/Widgets/_apis/wit`;
const ME = 'agent@acme.com';

interface Item { id: number; rev: number; fields: Record<string, unknown> }
interface Call { method: string; url: string; body: unknown }
type Op = { op: string; path: string; value: unknown };

/** An in-memory Azure DevOps work-item store speaking the REST shapes the sync uses. */
function fakeAdo(items: Item[], opts: { wiqlIds?: number[]; onPatch?: (id: number, ops: Op[]) => Partial<FetchResponse> | undefined; status?: number } = {}) {
  const store = new Map(items.map((i) => [i.id, i]));
  const calls: Call[] = [];
  const fetchJson = (async (url, init) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) as unknown : undefined;
    calls.push({ method, url, body });
    if (opts.status) return { status: opts.status, headers: { 'retry-after': '120' }, body: null };
    if (method === 'GET' && url === `${ORG}/_apis/connectionData`) {
      return { status: 200, headers: {}, body: { authenticatedUser: { properties: { Account: { $value: ME } } } } };
    }
    if (method === 'POST' && url === `${PROJ}/wiql?api-version=7.1`) {
      const ids = opts.wiqlIds ?? [...store.keys()];
      return { status: 200, headers: {}, body: { workItems: ids.map((id) => ({ id })) } };
    }
    if (method === 'POST' && url === `${PROJ}/workitemsbatch?api-version=7.1`) {
      const ids = (body as { ids: number[] }).ids;
      return { status: 200, headers: {}, body: { value: ids.map((id) => store.get(id)).filter(Boolean).map((i) => structuredClone(i)) } };
    }
    const m = /\/wit\/workitems\/(\d+)\?api-version=7\.1$/.exec(url);
    if (method === 'PATCH' && m) {
      const id = Number(m[1]);
      const ops = body as Op[];
      const forced = opts.onPatch?.(id, ops);
      if (forced) return { status: 200, headers: {}, body: null, ...forced };
      const item = store.get(id)!;
      for (const op of ops) {
        if (op.op === 'test' && op.path === '/rev' && op.value !== item.rev) {
          return { status: 412, headers: {}, body: { message: 'TF26071: This work item has been changed by someone else' } };
        }
      }
      for (const op of ops) if (op.op === 'add') item.fields[op.path.replace('/fields/', '')] = op.value;
      item.rev++;
      return { status: 200, headers: {}, body: structuredClone(item) };
    }
    throw new Error(`fakeAdo: unrouted ${method} ${url}`);
  }) as FetchJson;
  return { fetchJson, calls, store, patches: () => calls.filter((c) => c.method === 'PATCH') };
}

const story = (id: number, over: Record<string, unknown> = {}): Item => ({
  id, rev: 1,
  fields: { 'System.Title': `Story ${id}`, 'System.Description': `<div>Do <b>thing</b> ${id}</div>`, 'System.State': 'New', 'System.Tags': '', ...over },
});

function enabledCore(settings: Record<string, unknown> = {}): Core {
  const core = makeCore(ADO_ORIGIN);
  core.updateWorkspace('default', { adoSync: { enabled: true, ...settings } });
  return core;
}
const adoDeps = (core: Core, fetchJson: FetchJson, over: Parameters<typeof makeDeps>[2] = {}) =>
  makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN, ...over });
const tick = (core: Core, fetchJson: FetchJson, config = makeConfig(), over: Parameters<typeof makeDeps>[2] = {}) =>
  new Watcher(config, adoDeps(core, fetchJson, over)).tick();
const abTasks = (core: Core) => core.listTasks({ workspace: 'default' }).filter((t) => t.title.startsWith('AB#'));

describe('watcher — Azure DevOps work-item import (inbound)', () => {
  it('claims a new item, imports it as a queued spec-stage task, and tags it back', async () => {
    const core = enabledCore();
    const ado = fakeAdo([story(42)]);
    await tick(core, ado.fetchJson);

    const [t] = abTasks(core);
    expect(t).toMatchObject({ title: 'AB#42: Story 42', status: 'queued', stage: 'description' });
    const d = core.getTask(t!.key);
    expect(d.spec).toBe('ADO Work Item: AB#42 - https://dev.azure.com/acme/Widgets/_workitems/edit/42\n\nDo thing 42');
    expect(d.links).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'url', label: 'AB#42', url: 'https://dev.azure.com/acme/Widgets/_workitems/edit/42' })]));

    const query = (ado.calls.find((c) => c.url.includes('/wiql'))!.body as { query: string }).query;
    expect(query).toContain(`[System.AssignedTo] = '${ME}'`); // PAT owner from connectionData
    const [claim, mark] = ado.patches();
    expect(claim!.body).toEqual([
      { op: 'test', path: '/rev', value: 1 },
      { op: 'add', path: '/fields/System.AssignedTo', value: ME },
      { op: 'add', path: '/fields/System.State', value: 'Active' },
    ]);
    expect(mark!.body).toEqual(expect.arrayContaining([{ op: 'test', path: '/rev', value: 2 }]));
    const item = ado.store.get(42)!;
    expect(item.fields['System.State']).toBe('Active');
    expect(item.fields['System.Tags']).toBe(`agentfactory; AF:${t!.key}`);
    expect(String(item.fields['System.History'])).toContain(`Imported to AgentFactory as <b>${t!.key}</b>`);
  });

  const refusing = () => { throw new Error('board unreachable'); };
  const broken: Array<[string, (core: Core) => Partial<Core>]> = [
    ['the list of early drafts', () => ({ listEarlyPrWork: refusing })],
    ['the credential for an early draft', (core) => ({
      listEarlyPrWork: () => [{ action: 'open', key: 'AF-1', workspace: 'widgets', repoPath: 'C:/clones/widgets', branch: 'feature/af-1', submissionId: 1 }],
      getWorkspacePat: (name) => (name === 'widgets' ? refusing() : core.getWorkspacePat(name)),
    })],
  ];
  it.each(broken)('still imports in the same tick when %s cannot be read', async (_what, fault) => {
    const core = enabledCore();
    core.createWorkspace({ name: 'widgets', repoPath: 'C:/clones/widgets' });
    core.updateWorkspace('widgets', { draftAtReview: true });
    const ado = fakeAdo([story(42)]);
    const errors: string[] = [];
    await tick({ ...core, ...fault(core) }, ado.fetchJson, makeConfig({ workspaces: ['default', 'widgets'] }), {
      resolveOrigin: (path) => (path === 'C:/clones/widgets' ? GH_ORIGIN : ADO_ORIGIN),
      console: { log: () => {}, warn: () => {}, error: (...m: unknown[]) => errors.push(m.join(' ')) },
    });
    expect(abTasks(core).map((t) => t.title)).toEqual(['AB#42: Story 42']);
    expect(errors).toEqual([expect.stringContaining('board unreachable')]);
  });

  it('uses assignTo when set (no identity lookup) and enters at implementation with the item\'s acceptance criteria', async () => {
    const core = enabledCore({ assignTo: 'bot@acme.com', stage: 'implementation' });
    const ado = fakeAdo([story(7, { 'Microsoft.VSTS.Common.AcceptanceCriteria': '<ul><li>works</li></ul>' })]);
    await tick(core, ado.fetchJson);

    expect(ado.calls.some((c) => c.url.includes('connectionData'))).toBe(false);
    const [t] = abTasks(core);
    expect(t).toMatchObject({ stage: 'implementation', status: 'queued' });
    expect(core.getTask(t!.key).acceptanceCriteria).toBe('- works');
    expect(ado.store.get(7)!.fields['System.AssignedTo']).toBe('bot@acme.com');
  });

  it('autoQueue off leaves imported tasks in backlog', async () => {
    const core = enabledCore({ autoQueue: false });
    await tick(core, fakeAdo([story(42)]).fetchJson);
    expect(abTasks(core)[0]!.status).toBe('backlog');
  });

  it('never duplicates a task the PowerShell bridge already imported, and re-queues it from backlog', async () => {
    const core = enabledCore();
    const old = core.createTask({ title: 'AB#42: Story 42', spec: 's', stage: 'description' });
    const ado = fakeAdo([story(42, { 'System.AssignedTo': { uniqueName: ME }, 'System.State': 'Active' })]);
    await tick(core, ado.fetchJson);

    expect(abTasks(core)).toHaveLength(1);
    expect(core.getTask(old.key).status).toBe('queued');
    // already claimed by us (recovery clause) → no claim PATCH, only the tag-back
    expect(ado.patches()).toHaveLength(1);
    expect(ado.store.get(42)!.fields['System.Tags']).toBe(`agentfactory; AF:${old.key}`);
  });

  it('skips an item whose claim lost a race (rev changed) without importing it', async () => {
    const core = enabledCore();
    const ado = fakeAdo([story(42)], { onPatch: () => ({ status: 412, body: { message: 'TF26071' } }) });
    await tick(core, ado.fetchJson);
    expect(abTasks(core)).toHaveLength(0);
  });

  it('caps imports per tick and picks the rest up next tick', async () => {
    const core = enabledCore({ maxImportsPerTick: 1 });
    const ado = fakeAdo([story(1), story(2)]);
    const w = new Watcher(makeConfig(), adoDeps(core, ado.fetchJson));
    await w.tick();
    expect(abTasks(core).map((t) => t.title)).toEqual(['AB#1: Story 1']);
    await w.tick();
    expect(abTasks(core)).toHaveLength(2);
  });

  it('a failure on one item does not stop the others', async () => {
    const core = enabledCore();
    const ado = fakeAdo([story(1), story(2)], { onPatch: (id, ops) => (id === 1 && ops.some((o) => o.path === '/fields/System.Tags') ? { status: 500 } : undefined) });
    await tick(core, ado.fetchJson);
    expect(abTasks(core)).toHaveLength(2);
    expect(ado.store.get(2)!.fields['System.Tags']).toContain('agentfactory');
  });
});

describe('watcher — Azure DevOps write-back (outbound)', () => {
  function imported(core: Core, id: number) {
    return core.importTask({
      workspace: 'default', title: `AB#${id}: Story ${id}`, spec: 's', acceptanceCriteria: 'a', stage: 'implementation',
      dedupPrefix: `AB#${id}:`, note: 'test', queue: true,
    }).task.key;
  }
  const toReview = (core: Core, key: string) => {
    core.claimNextTask({ taskKey: key, claimedBy: 'w' });
    core.submitResult(key, { summary: 'Shipped <the> export\nwith tests' });
  };

  it('implementation in review → reviewState, done → closeState with the result summary', async () => {
    const core = enabledCore();
    const reviewKey = imported(core, 10);
    toReview(core, reviewKey);
    const doneKey = imported(core, 11);
    toReview(core, doneKey);
    core.updateStatus(doneKey, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(doneKey).submission!.id });
    const ado = fakeAdo(
      [story(10, { 'System.State': 'Active', 'System.Tags': 'agentfactory' }), story(11, { 'System.State': 'Resolved', 'System.Tags': 'agentfactory' })],
      { wiqlIds: [] },
    );
    await tick(core, ado.fetchJson);

    expect(ado.store.get(10)!.fields['System.State']).toBe('Resolved');
    expect(String(ado.store.get(10)!.fields['System.History'])).toContain(`<b>${reviewKey}</b> submitted for review`);
    expect(ado.store.get(11)!.fields['System.State']).toBe('Closed');
    expect(String(ado.store.get(11)!.fields['System.History'])).toContain('Shipped &lt;the&gt; export<br/>with tests');
  });

  it('prefers stakeholderSummary over technical resultSummary in the done write-back comment', async () => {
    const core = enabledCore();
    const doneKey = imported(core, 15);
    core.claimNextTask({ taskKey: doneKey, claimedBy: 'w' });
    core.submitResult(doneKey, {
      summary: 'Added dbo.StagingMember.CivilStatusFromDate and StagingCsvParser tests',
      stakeholderSummary: 'Importen understøtter nu feltet for civilstandsdato.\nIngen manuel opsætning kræves.',
    });
    core.updateStatus(doneKey, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(doneKey).submission!.id });

    const ado = fakeAdo([story(15, { 'System.State': 'Resolved', 'System.Tags': 'agentfactory' })], { wiqlIds: [] });
    await tick(core, ado.fetchJson);

    const history = String(ado.store.get(15)!.fields['System.History']);
    expect(ado.store.get(15)!.fields['System.State']).toBe('Closed');
    expect(history).toContain('Importen understøtter nu feltet for civilstandsdato.<br/>Ingen manuel opsætning kræves.');
    expect(history).not.toContain('dbo.StagingMember');
  });

  it('leaves items it did not put in a managed state, and items already at the target', async () => {
    const core = enabledCore();
    const a = imported(core, 10);
    toReview(core, a);
    core.updateStatus(a, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(a).submission!.id });
    const b = imported(core, 11);
    toReview(core, b);
    core.updateStatus(b, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(b).submission!.id });
    const ado = fakeAdo([story(10, { 'System.State': 'Removed' }), story(11, { 'System.State': 'Closed' })], { wiqlIds: [] });
    await tick(core, ado.fetchJson);
    expect(ado.patches()).toHaveLength(0);
  });

  it('a doc-stage review never flips the item', async () => {
    const core = enabledCore();
    const key = core.importTask({ workspace: 'default', title: 'AB#12: S', spec: 's', stage: 'description', dedupPrefix: 'AB#12:', note: 'n', queue: true }).task.key;
    core.claimNextTask({ taskKey: key, claimedBy: 'w' });
    core.submitResult(key, { summary: 'spec', spec: 'the spec', acceptanceCriteria: 'ac' });
    const ado = fakeAdo([story(12, { 'System.State': 'Active' })], { wiqlIds: [] });
    await tick(core, ado.fetchJson);
    expect(ado.patches()).toHaveLength(0);
  });

  it('reviewState blank turns the in-review reflection off', async () => {
    const core = enabledCore({ reviewState: '' });
    toReview(core, imported(core, 10));
    const ado = fakeAdo([story(10, { 'System.State': 'Active' })], { wiqlIds: [] });
    await tick(core, ado.fetchJson);
    expect(ado.patches()).toHaveLength(0);
  });

  it('tracks settled done work items so subsequent ticks do not re-POST workitemsbatch for historical done tasks', async () => {
    const core = enabledCore();
    const done1 = imported(core, 21);
    toReview(core, done1);
    core.updateStatus(done1, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(done1).submission!.id });
    const done2 = imported(core, 22);
    toReview(core, done2);
    core.updateStatus(done2, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(done2).submission!.id });

    const ado = fakeAdo(
      [story(21, { 'System.State': 'Resolved' }), story(22, { 'System.State': 'Closed' })],
      { wiqlIds: [] },
    );
    const w = new Watcher(makeConfig(), adoDeps(core, ado.fetchJson));
    await w.tick();
    const batchCallsAfterFirst = ado.calls.filter((c) => c.url.includes('/workitemsbatch')).length;
    expect(batchCallsAfterFirst).toBe(1);
    expect(ado.store.get(21)!.fields['System.State']).toBe('Closed');

    // Second and third ticks must NOT call workitemsbatch again for already-settled done tasks
    await w.tick();
    await w.tick();
    expect(ado.calls.filter((c) => c.url.includes('/workitemsbatch'))).toHaveLength(1);

    // If a task is reopened and completed again (updatedAt changes), syncOutbound checks it again
    await new Promise((r) => setTimeout(r, 15));
    ado.store.get(21)!.fields['System.State'] = 'Active';
    core.updateStatus(done1, 'queued', 'human');
    toReview(core, done1);
    core.updateStatus(done1, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(done1).submission!.id });
    await w.tick();
    expect(ado.calls.filter((c) => c.url.includes('/workitemsbatch'))).toHaveLength(2);
    expect(ado.store.get(21)!.fields['System.State']).toBe('Closed');
  });

  it('does not overwrite a manual state move between batch and patch, and leaves it alone next poll', async () => {
    const core = enabledCore();
    const doneKey = imported(core, 40);
    toReview(core, doneKey);
    core.updateStatus(doneKey, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(doneKey).submission!.id });

    const wi = story(40, { 'System.State': 'Resolved', 'System.Tags': 'agentfactory' });
    let raced = false;
    const ado = fakeAdo([wi], {
      wiqlIds: [],
      onPatch: () => {
        if (!raced) {
          raced = true;
          wi.rev++;
          wi.fields['System.State'] = 'Removed';
        }
        return undefined;
      },
    });
    const logs: string[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const w = new Watcher(makeConfig(), adoDeps(core, ado.fetchJson, {
      now: () => 1_000_000,
      console: { log: (m: string) => logs.push(m), warn: (m: string) => warnings.push(m), error: (m: string) => errors.push(m) },
    }));

    await w.tick();
    expect(ado.patches()).toHaveLength(1);
    expect((ado.patches()[0]!.body as Op[])[0]).toEqual({ op: 'test', path: '/rev', value: 1 });
    expect(ado.store.get(40)!.fields['System.State']).toBe('Removed');
    expect(ado.store.get(40)!.fields['System.History']).toBeUndefined();
    expect(ado.store.get(40)!.rev).toBe(2);
    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(0);
    expect(logs.join('\n')).toMatch(/AB#40:.*changed meanwhile/i);

    // Next poll (same clock: workspace was neither paused nor backed off, and task was not settled)
    await w.tick();
    expect(ado.calls.filter((c) => c.url.includes('/workitemsbatch'))).toHaveLength(2);
    expect(ado.patches()).toHaveLength(1);
    expect(ado.store.get(40)!.fields['System.State']).toBe('Removed');
    expect(ado.store.get(40)!.fields['System.History']).toBeUndefined();

    // Now settled after observing the manual move
    await w.tick();
    expect(ado.calls.filter((c) => c.url.includes('/workitemsbatch'))).toHaveLength(2);
  });

  it('retries write-back once on the next poll when only another field changed between batch and patch', async () => {
    const core = enabledCore();
    const doneKey = imported(core, 41);
    toReview(core, doneKey);
    core.updateStatus(doneKey, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(doneKey).submission!.id });

    const wi = story(41, { 'System.State': 'Resolved', 'System.Tags': 'agentfactory' });
    let raced = false;
    const ado = fakeAdo([wi], {
      wiqlIds: [],
      onPatch: () => {
        if (!raced) {
          raced = true;
          wi.rev++;
          wi.fields['System.Title'] = 'Edited by hand';
        }
        return undefined;
      },
    });
    const logs: string[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const w = new Watcher(makeConfig(), adoDeps(core, ado.fetchJson, {
      now: () => 1_000_000,
      console: { log: (m: string) => logs.push(m), warn: (m: string) => warnings.push(m), error: (m: string) => errors.push(m) },
    }));

    await w.tick();
    expect(ado.patches()).toHaveLength(1);
    expect((ado.patches()[0]!.body as Op[])[0]).toEqual({ op: 'test', path: '/rev', value: 1 });
    expect(ado.store.get(41)!.fields['System.State']).toBe('Resolved');
    expect(ado.store.get(41)!.fields['System.Title']).toBe('Edited by hand');
    expect(ado.store.get(41)!.fields['System.History']).toBeUndefined();
    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(0);
    expect(logs.join('\n')).toMatch(/AB#41:.*changed meanwhile/i);

    // Next poll reads rev 2 (state still Resolved) and writes Closed once
    await w.tick();
    expect(ado.calls.filter((c) => c.url.includes('/workitemsbatch'))).toHaveLength(2);
    expect(ado.patches()).toHaveLength(2);
    expect((ado.patches()[1]!.body as Op[])[0]).toEqual({ op: 'test', path: '/rev', value: 2 });
    expect(ado.store.get(41)!.fields['System.State']).toBe('Closed');
    expect(ado.store.get(41)!.fields['System.Title']).toBe('Edited by hand');
    expect(String(ado.store.get(41)!.fields['System.History'])).toContain(`<b>${doneKey}</b> completed`);

    // Settled after the successful write-back: no further batch or patch
    await w.tick();
    expect(ado.calls.filter((c) => c.url.includes('/workitemsbatch'))).toHaveLength(2);
    expect(ado.patches()).toHaveLength(2);
  });

  describe('acceptanceTest: a tester closes the item', () => {
    const PR = 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7';
    /** Approved, then its PR seen merged with the given merge-commit checks ⇒ done. */
    function merged(core: Core, id: number, checksState: 'none' | 'pending'): string {
      const key = imported(core, id);
      toReview(core, key);
      core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
      core.recordDeliveryCheck(key, { prUrl: PR, prId: '7', prState: 'merged', checksState, checksTarget: 'merge_commit' });
      expect(core.getTask(key).status).toBe('done');
      return key;
    }
    const outbound = (core: Core, ado: ReturnType<typeof fakeAdo>, over: Partial<AdoSyncContext> = {}) => syncOutbound({
      core, api: makeAzdoWorkItems({ fetchJson: ado.fetchJson, pat: 'pat', apiVersion: '7.1' }), workspace: 'default',
      project: { organization: 'acme', project: 'Widgets' }, settings: core.listWorkspaces()[0]!.adoSync!, assignee: ME,
      log: () => {}, postMergeChecks: true, now: () => Date.now(), ...over,
    });
    const stateOf = (ado: ReturnType<typeof fakeAdo>, id: number) => ado.store.get(id)!.fields['System.State'];

    it('writes nothing at review, reviewState once the task is done, and never closeState', async () => {
      const core = enabledCore({ acceptanceTest: true });
      const reviewKey = imported(core, 10);
      toReview(core, reviewKey);
      const doneKey = imported(core, 11);
      toReview(core, doneKey);
      core.updateStatus(doneKey, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(doneKey).submission!.id });
      const ado = fakeAdo([story(10, { 'System.State': 'Active' }), story(11, { 'System.State': 'Active' })], { wiqlIds: [] });
      const w = new Watcher(makeConfig(), adoDeps(core, ado.fetchJson));
      await w.tick();

      expect(stateOf(ado, 10)).toBe('Active');
      expect(stateOf(ado, 11)).toBe('Resolved');
      const history = String(ado.store.get(11)!.fields['System.History']);
      expect(history).toContain(`<b>${doneKey}</b> is ready for acceptance test`);
      expect(history).toContain('Shipped &lt;the&gt; export<br/>with tests');

      await w.tick();
      expect(ado.patches()).toHaveLength(1);
      expect(stateOf(ado, 11)).toBe('Resolved');
    });

    it('holds a merged task until a pipeline shows on the merge commit', async () => {
      const core = enabledCore({ acceptanceTest: true });
      const key = merged(core, 30, 'none');
      const ado = fakeAdo([story(30, { 'System.State': 'Active' })]);
      await outbound(core, ado);
      expect(ado.calls).toHaveLength(0);

      core.recordDeliveryCheck(key, { prUrl: PR, prId: '7', prState: 'merged', checksState: 'pending', checksTarget: 'merge_commit',
        checks: [{ name: 'CI', state: 'pending', url: null }] });
      await outbound(core, ado);
      expect(stateOf(ado, 30)).toBe('Resolved');
      expect(String(ado.store.get(30)!.fields['System.History'])).toContain(PR);
    });

    it('a pipeline already running at the merge is not held', async () => {
      const core = enabledCore({ acceptanceTest: true });
      merged(core, 31, 'pending');
      const ado = fakeAdo([story(31, { 'System.State': 'Active' })]);
      await outbound(core, ado);
      expect(stateOf(ado, 31)).toBe('Resolved');
    });

    it('stops waiting once the publication window has passed without a pipeline', async () => {
      const core = enabledCore({ acceptanceTest: true });
      merged(core, 32, 'none');
      const ado = fakeAdo([story(32, { 'System.State': 'Active' })]);
      await outbound(core, ado, { now: () => Date.now() + POST_MERGE_CHECK_PUBLICATION_MS + 1000 });
      expect(stateOf(ado, 32)).toBe('Resolved');
    });

    it('does not wait when the watcher reads no merge-commit checks', async () => {
      const core = enabledCore({ acceptanceTest: true });
      merged(core, 33, 'none');
      const ado = fakeAdo([story(33, { 'System.State': 'Active' })]);
      await outbound(core, ado, { postMergeChecks: false });
      expect(stateOf(ado, 33)).toBe('Resolved');
    });

    it('without acceptanceTest a merged task is closed straight away', async () => {
      const core = enabledCore();
      merged(core, 34, 'none');
      const ado = fakeAdo([story(34, { 'System.State': 'Resolved' })]);
      await outbound(core, ado);
      expect(stateOf(ado, 34)).toBe('Closed');
    });
  });
});

describe('watcher — Azure DevOps sync gating and errors', () => {
  it('does nothing for a workspace without the import enabled', async () => {
    const core = makeCore(ADO_ORIGIN);
    const ado = fakeAdo([story(42)]);
    await tick(core, ado.fetchJson);
    expect(ado.calls).toHaveLength(0);
  });

  it('skips (and warns once) when the origin is not Azure DevOps', async () => {
    const core = enabledCore();
    const ado = fakeAdo([story(42)]);
    const warnings: string[] = [];
    const w = new Watcher(makeConfig(), adoDeps(core, ado.fetchJson, { resolveOrigin: () => GH_ORIGIN, console: { log: () => {}, error: () => {}, warn: (m: string) => warnings.push(m) } }));
    await w.tick();
    await w.tick();
    expect(ado.calls).toHaveLength(0);
    expect(warnings.filter((m) => m.includes('Azure DevOps'))).toHaveLength(1);
  });

  it('syncWorkItems: false turns the import off watcher-wide', async () => {
    const core = enabledCore();
    const ado = fakeAdo([story(42)]);
    await tick(core, ado.fetchJson, makeConfig({ syncWorkItems: false }));
    expect(ado.calls).toHaveLength(0);
  });

  it('a 429 pauses all polling; an auth failure names the missing scope and backs off', async () => {
    const core = enabledCore();
    const limited = fakeAdo([story(42)], { status: 429 });
    let now = 1_000_000;
    const w = new Watcher(makeConfig(), adoDeps(core, limited.fetchJson, { now: () => now }));
    await w.tick();
    const n = limited.calls.length;
    now += 60_000; // still inside retry-after (120 s)
    await w.tick();
    expect(limited.calls.length).toBe(n);

    const warnings: string[] = [];
    const denied = fakeAdo([story(42)], { status: 401 });
    await tick(enabledCore(), denied.fetchJson, makeConfig(), { console: { log: () => {}, error: () => {}, warn: (m: string) => warnings.push(m) } });
    expect(warnings.join('\n')).toMatch(/Work Items \(Read & write\)/);
  });
});
