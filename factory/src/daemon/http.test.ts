import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { createApiServer, type Repositories } from './http.ts';
import type { RepositoryHealth } from '../shared/types.ts';
import { oneRepository } from '../../test/fixtures/served.ts';

async function setup(t: { after: (fn: () => unknown) => void }, withIndex = true, repos?: Repositories) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-http-'));
  const uiDir = join(dir, 'ui');
  mkdirSync(uiDir);
  if (withIndex) writeFileSync(join(uiDir, 'index.html'), '<p>INDEX</p>');
  const bus = createBus();
  const db = openDb(join(dir, 'f.db'));
  const store = createStore(db, bus);
  const served = repos ?? oneRepository(store, { root: dir, mainDir: join(dir, 'main'), config: DEFAULT_CONFIG });
  const server = createApiServer({ store, bus, uiDir, maxParallel: 3, config: DEFAULT_CONFIG, stateDir: dir, repos: () => served });
  assert.equal(server.listening, false);
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as any };
  };
  return { store, db, bus, base, call, dir };
}

/** Reads SSE frames until `n` id'd frames arrived. */
async function sse(url: string, n: number, headers: Record<string, string> = {}, onOpen?: () => unknown) {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  await onOpen?.();
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  const frames = () => text.split('\n\n').filter((f) => f.includes('id: '));
  while (frames().length < n) text += (await reader.read()).value;
  ac.abort();
  return { text, ids: frames().map((f) => Number(/id: (\d+)/.exec(f)![1])) };
}

test('health, items CRUD, PATCH CAS, validation, unknown route', async (t) => {
  const { call } = await setup(t);
  const h = await call('GET', '/api/health');
  assert.deepEqual(Object.keys(h.json).sort(), ['maxParallel', 'ok', 'pid', 'repositories', 'schemaVersion']); // no root or main (D-175)
  assert.equal(h.json.ok, true);
  assert.equal(h.json.pid, process.pid);
  assert.equal(h.json.maxParallel, 3);
  assert.ok(h.json.schemaVersion >= 1);
  assert.deepEqual(h.json.repositories, []);

  const a = await call('POST', '/api/items', { title: 'a', status: 'ready', tier: 'light' });
  assert.equal(a.status, 200);
  const b = await call('POST', '/api/items', { title: 'b', depends_on: [a.json.id] });
  const list = await call('GET', '/api/items');
  assert.deepEqual(list.json.map((i: any) => i.open_deps), [0, 1]);
  assert.equal((await call('GET', '/api/items?status=ready')).json.length, 1);
  const detail = await call('GET', `/api/items/${b.json.id}`);
  assert.equal(detail.json.deps[0].id, a.json.id);

  const p = await call('PATCH', `/api/items/${a.json.id}`, { title: 'A', status: 'active', from: 'ready' });
  assert.equal(p.json.title, 'A');
  assert.equal(p.json.status, 'active');
  const c = await call('PATCH', `/api/items/${a.json.id}`, { status: 'done', from: 'ready' });
  assert.deepEqual([c.status, c.json.error.code], [409, 'conflict']);

  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { status: 'done' })).status, 400);
  assert.equal((await call('POST', '/api/items', { title: 'x', tier: 'huge' })).json.error.code, 'bad_request');
  assert.equal((await call('GET', '/api/items?status=nope')).status, 400);
  assert.equal((await call('GET', '/api/items/999')).json.error.code, 'not_found');
  assert.equal((await call('GET', '/api/nope')).status, 404);
  const big = await call('POST', '/api/items', { title: 'x', body: 'y'.repeat(1 << 20) });
  assert.equal(big.status, 413);
});

test('batch is idempotent; cycle → 409 cycle; unknown dep → 404', async (t) => {
  const { call } = await setup(t);
  const items = [{ ref: 'p', title: 'p', source_ref: 's:p' }, { ref: 'c', title: 'c', parent_ref: 'p', depends_on_refs: ['p'], source_ref: 's:c' }];
  const r1 = await call('POST', '/api/items/batch', { items });
  assert.deepEqual(r1.json.created.sort(), ['c', 'p']);
  const r2 = await call('POST', '/api/items/batch', { items });
  assert.deepEqual(r2.json.ids, r1.json.ids);
  assert.deepEqual(r2.json.skipped.sort(), ['c', 'p']);
  assert.deepEqual(r2.json.created, []);

  const cyc = await call('POST', `/api/items/${r1.json.ids.p}/deps`, { depends_on: r1.json.ids.c });
  assert.deepEqual([cyc.status, cyc.json.error.code], [409, 'cycle']);
  assert.equal((await call('POST', `/api/items/${r1.json.ids.p}/deps`, { depends_on: 999 })).status, 404);
});

test('batch: a __proto__ ref is an ordinary ref, never a 500', async (t) => {
  const { call } = await setup(t);
  const items = [{ ref: '__proto__', title: 'p', source_ref: 's:proto' }, { ref: 'c', title: 'c', parent_ref: '__proto__' }];
  const r1 = await call('POST', '/api/items/batch', { items });
  assert.equal(r1.status, 200);
  assert.ok(Object.hasOwn(r1.json.ids, '__proto__'));
  assert.equal((await call('GET', `/api/items/${r1.json.ids.c}`)).json.item.parent_id, r1.json.ids['__proto__']);
  const r2 = await call('POST', '/api/items/batch', { items: [items[0]] });
  assert.deepEqual([r2.json.ids['__proto__'], r2.json.skipped], [r1.json.ids['__proto__'], ['__proto__']]);
});

test('DELETE dep removes the edge; missing edge → 404', async (t) => {
  const { call } = await setup(t);
  const a = await call('POST', '/api/items', { title: 'a' });
  const b = await call('POST', '/api/items', { title: 'b', depends_on: [a.json.id] });
  const url = `/api/items/${b.json.id}/deps/${a.json.id}`;
  const d = await call('DELETE', url);
  assert.deepEqual([d.status, d.json], [200, { ok: true }]);
  assert.deepEqual((await call('GET', `/api/items/${b.json.id}`)).json.deps, []);
  const again = await call('DELETE', url);
  assert.deepEqual([again.status, again.json.error.code], [404, 'not_found']);
});

test('runs and gates; deciding twice → 409', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'g' });
  const run = store.createRun({ item_id: item.id, template: 't' });
  const gate = store.openGate({ run_id: run.id, node: 'n', kind: 'k', question: 'q?' });
  assert.equal((await call('GET', `/api/runs?item=${item.id}`)).json.length, 1);
  const rd = await call('GET', `/api/runs/${run.id}`);
  assert.equal(rd.json.gates[0].id, gate.id);
  assert.deepEqual(rd.json.node_runs, []);
  assert.equal((await call('GET', '/api/gates?open=1')).json.length, 1);
  assert.equal((await call('POST', `/api/gates/${gate.id}/decision`, { action: 'forward' })).json.decision, 'approve');
  const again = await call('POST', `/api/gates/${gate.id}/decision`, { action: 'stop' });
  assert.deepEqual([again.status, again.json.error.code], [409, 'conflict']);
  assert.equal((await call('GET', '/api/gates?open=1')).json.length, 0);
  assert.ok((await call('GET', '/api/events?after=0&limit=2')).json.length === 2);
});

test('GET /api/runs/active: pending|running|paused only, with nodes, gates and item', async (t) => {
  const { call, store } = await setup(t);
  const mk = (title: string, to: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | null) => {
    const item = store.createItem({ title });
    const run = store.createRun({ item_id: item.id, template: 'change' });
    if (to) {
      store.transitionRun(run.id, 'pending', 'running');
      if (to !== 'running') store.transitionRun(run.id, 'running', to);
    }
    return { item, run };
  };
  const pending = mk('pending', null), running = mk('running', 'running'), paused = mk('paused', 'paused');
  for (const s of ['completed', 'failed', 'cancelled'] as const) mk(s, s);
  const nr = store.createNodeRun({ run_id: running.run.id, node: 'build', iteration: 1, model: null });
  const gate = store.openGate({ run_id: paused.run.id, node: 'merge_gate', kind: 'merge', question: 'Merge?' });
  const r = await call('GET', '/api/runs/active');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map((d: any) => [d.run.id, d.run.status, d.item.title]),
    [pending, running, paused].map((x) => [x.run.id, store.getRun(x.run.id).status, x.item.title]));
  assert.deepEqual(r.json[1].node_runs.map((n: any) => n.id), [nr.id]);
  assert.deepEqual(r.json[2].gates.map((g: any) => g.id), [gate.id]);
  assert.equal(r.json[0].item.id, pending.item.id);
});

test('GET /api/items/:id/brief is markdown; unknown item → 404 json', async (t) => {
  const { base, call, store } = await setup(t);
  const item = store.createItem({ title: 'briefed', body: 'BODY' });
  const res = await fetch(`${base}/api/items/${item.id}/brief`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.match(await res.text(), /^# Brief: #\d+ briefed\n[\s\S]*BODY/);
  const missing = await call('GET', '/api/items/999/brief');
  assert.deepEqual([missing.status, missing.json.error.code], [404, 'not_found']);
});

test('a review failure gate takes Rework (approve, D-119) and reject; cost and build failure gates keep their approve', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'g' });
  const run = store.createRun({ item_id: item.id, template: 'change' });
  const rework = store.openGate({ run_id: run.id, node: 'review', kind: 'failure', question: '#1 g: review failed 3 times.' });
  assert.equal((await call('POST', `/api/gates/${rework.id}/decision`, { action: 'back', note: 'one more opinion' })).json.decision, 'approve');
  const review = store.openGate({ run_id: run.id, node: 'review', kind: 'failure', question: '#1 g: review failed 3 times.' });
  assert.equal((await call('POST', `/api/gates/${review.id}/decision`, { action: 'stop', note: 'landed by hand' })).json.decision, 'reject');
  // A cost gate on the review node and a build failure gate keep their approve.
  const cost = store.openGate({ run_id: run.id, node: 'review', kind: 'failure', question: `Item #${item.id} has spent $2 (cap $2).` });
  assert.equal((await call('POST', `/api/gates/${cost.id}/decision`, { action: 'forward' })).json.decision, 'approve');
  const build = store.openGate({ run_id: run.id, node: 'build', kind: 'failure', question: '#1 g: build failed 3 times (budget 3).' });
  assert.equal((await call('POST', `/api/gates/${build.id}/decision`, { action: 'back' })).json.decision, 'approve');
});

test('learn gate: an unresolved ask, a bad number, committed without targets and back are 400; approve with route lines is 200', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'g', template: 'learn' });
  const run = store.createRun({ item_id: item.id, template: 'learn' });
  const p = (o: object) => ({ title: 't', kind: 'process', audience: 'team', targets: ['docs/a.md'], change: 'c', evidence: [{ kind: 'run', ref: '1' }], confidence: 'high', unknowns: [], ...o });
  const node = store.createNodeRun({ run_id: run.id, node: 'propose' });
  store.updateNodeRun(node.id, { output: JSON.stringify({ summary: 's', proposals: [p({}), p({}), p({ targets: [] })] }) });
  store.transitionNodeRun(node.id, 'pending', 'running');
  store.transitionNodeRun(node.id, 'running', 'completed');
  // proposal 2 is high for the proposer and low for the challenger: the ask below exists only if approval reads the challenge
  const v = (n: number, o: object = {}) => ({ n, verdict: 'support', reasons: [], missing_evidence: [], confidence: 'high', ...o });
  const challenge = store.createNodeRun({ run_id: run.id, node: 'challenge' });
  store.updateNodeRun(challenge.id, { output: JSON.stringify({ verdicts: [v(1), v(2, { confidence: 'low' }), v(3)] }) });
  store.transitionNodeRun(challenge.id, 'pending', 'running');
  store.transitionNodeRun(challenge.id, 'running', 'completed');
  const gate = store.openGate({ run_id: run.id, node: 'learn_gate', kind: 'learn', question: 'Apply learnings?' });
  const decide = (body: object) => call('POST', `/api/gates/${gate.id}/decision`, body);
  const ask = await decide({ action: 'forward', note: 'route 2 skip' });
  assert.deepEqual([ask.status, ask.json.error.code], [400, 'unresolved_route']);
  assert.match(ask.json.error.message, /proposal 3\b/);
  assert.match((await decide({ action: 'forward' })).json.error.message, /proposal 2, 3:/);
  for (const note of ['route 4 skip', 'route 2 skip\nroute 3 committed']) {
    const r = await decide({ action: 'forward', note });
    assert.deepEqual([r.status, r.json.error.code], [400, 'bad_request'], note);
  }
  const o = await decide({ action: 'back' });
  assert.deepEqual([o.status, o.json.error.code], [400, 'bad_request']);
  assert.equal(store.getGate(gate.id).decision, null);
  const ok = await decide({ action: 'forward', note: 'fine\nROUTE 2 personal\nroute 3 skip' });
  assert.equal(ok.status, 200);
  assert.equal(store.getGate(gate.id).decision, 'approve');
});

test('learn gate opened before the challenge existed: no challenge row, approve resolves routes from the proposer alone', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'g', template: 'learn' });
  const run = store.createRun({ item_id: item.id, template: 'learn' });
  const p = (o: object) => ({ title: 't', kind: 'process', audience: 'team', targets: ['docs/a.md'], change: 'c', evidence: [{ kind: 'run', ref: '1' }], confidence: 'high', unknowns: [], ...o });
  const node = store.createNodeRun({ run_id: run.id, node: 'propose' });
  store.updateNodeRun(node.id, { output: JSON.stringify({ summary: 's', proposals: [p({}), p({ confidence: 'low' })] }) });
  store.transitionNodeRun(node.id, 'pending', 'running');
  store.transitionNodeRun(node.id, 'running', 'completed');
  const gate = store.openGate({ run_id: run.id, node: 'learn_gate', kind: 'learn', question: 'Apply learnings?' });
  const decide = (body: object) => call('POST', `/api/gates/${gate.id}/decision`, body);
  const ask = await decide({ action: 'forward' });
  assert.deepEqual([ask.status, ask.json.error.code], [400, 'unresolved_route']);
  assert.match(ask.json.error.message, /proposal 2:/);
  assert.equal((await decide({ action: 'forward', note: 'route 2 skip' })).status, 200);
  assert.equal(store.getGate(gate.id).decision, 'approve');
});

test('learn gate: approving a project whose key exists is 400 project_exists and the gate stays open', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'g', template: 'learn' });
  const run = store.createRun({ item_id: item.id, template: 'learn' });
  const a = store.createItem({ title: 'a' });
  const proposal = { title: 't', kind: 'project', audience: 'team', targets: [], change: 'c', evidence: [{ kind: 'item', ref: String(a.id) }], confidence: 'high', unknowns: [], project: { key: 'ABC', name: 'Alpha', item_ids: [a.id] } };
  const node = store.createNodeRun({ run_id: run.id, node: 'propose' });
  store.updateNodeRun(node.id, { output: JSON.stringify({ summary: 's', proposals: [proposal] }) });
  store.transitionNodeRun(node.id, 'pending', 'running');
  store.transitionNodeRun(node.id, 'running', 'completed');
  store.createProject({ key: 'ABC', name: 'Existing' });
  const gate = store.openGate({ run_id: run.id, node: 'learn_gate', kind: 'learn', question: 'Apply learnings?' });
  const decide = (body: object) => call('POST', `/api/gates/${gate.id}/decision`, body);
  const dup = await decide({ action: 'forward' });
  assert.deepEqual([dup.status, dup.json.error.code], [400, 'project_exists']);
  assert.match(dup.json.error.message, /ABC/);
  assert.equal(store.getGate(gate.id).decision, null);
  assert.equal(store.getItem(a.id).project_key, null);
  assert.equal((await decide({ action: 'forward', note: 'route 1 skip' })).status, 200); // skipped: the key is not used
});

test('forward is a 400 on a build- or test-node gate even when the branch is at the tested SHA', async (t) => {
  const { call, store, dir } = await setup(t);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'x');
  git('branch', '-f', 'run-branch');
  const sha = git('rev-parse', 'run-branch');
  const item = store.createItem({ title: 'g' });
  const run = store.createRun({ item_id: item.id, template: 't' });
  store.updateRun(run.id, { branch: 'run-branch' });
  const test = store.createNodeRun({ run_id: run.id, node: 'test' });
  store.updateNodeRun(test.id, { output: JSON.stringify({ head_sha: sha }) });
  store.transitionNodeRun(test.id, 'pending', 'running');
  store.transitionNodeRun(test.id, 'running', 'completed');
  const build = store.openGate({ run_id: run.id, node: 'build', kind: 'failure', question: 'Build failed  3 times.' });
  const res = await call('POST', `/api/gates/${build.id}/decision`, { action: 'forward' });
  assert.deepEqual([res.status, res.json.error.code], [400, 'bad_request']);
  assert.equal(store.getGate(build.id).decision, null);
  const testGate = store.openGate({ run_id: run.id, node: 'test', kind: 'failure', question: 'Tests failed  3 times.' });
  const res2 = await call('POST', `/api/gates/${testGate.id}/decision`, { action: 'forward' });
  assert.deepEqual([res2.status, res2.json.error.code], [400, 'bad_request']);
  assert.match(res2.json.error.message, /available actions: back \(Rework\), stop \(Cancel item\)/);
  assert.equal(store.getGate(testGate.id).decision, null);
  const review = store.openGate({ run_id: run.id, node: 'review', kind: 'failure', question: 'Review changes  3 times.' });
  assert.equal((await call('POST', `/api/gates/${review.id}/decision`, { action: 'forward' })).status, 200);
});

test('back on a merge or plan gate needs a note, and is checked before the closed-gate 409', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'g' });
  const run = store.createRun({ item_id: item.id, template: 't' });
  const open = (node: string, kind: string, question = 'q') => store.openGate({ run_id: run.id, node, kind, question });
  for (const [node, kind, note] of [['merge_gate', 'merge', 'rename x'], ['plan_gate', 'plan', 'fewer children']]) {
    const g = open(node, kind);
    for (const body of [{ action: 'back' }, { action: 'back', note: '  \n' }]) {
      const res = await call('POST', `/api/gates/${g.id}/decision`, body);
      assert.deepEqual([res.status, res.json.error.code], [400, 'bad_request']);
      assert.match(res.json.error.message, /needs a note/);
    }
    assert.equal(store.getGate(g.id).decision, null);
    const ok = await call('POST', `/api/gates/${g.id}/decision`, { action: 'back', note });
    assert.equal(ok.status, 200);
    assert.deepEqual([store.getGate(g.id).decision, store.getGate(g.id).note], ['changes', note]);
  }
  const plan = store.listGates({ run_id: run.id }).find((g) => g.kind === 'plan')!;
  assert.equal((await call('POST', `/api/gates/${plan.id}/decision`, { action: 'back' })).status, 400); // before the 409
  assert.equal((await call('POST', `/api/gates/${plan.id}/decision`, { action: 'back', note: 'again' })).status, 409);
  assert.equal((await call('POST', `/api/gates/${plan.id}/decision`, { action: 'bogus' })).json.error.message, 'action must be forward|back|stop');
  const legacy = await call('POST', `/api/gates/${plan.id}/decision`, { decision: 'approve' });
  assert.deepEqual([legacy.status, legacy.json.error.message], [400, 'action is required: forward|back|stop']);
});

test('SSE: live frames, activity without id, replay from Last-Event-ID', async (t) => {
  const { call, base, bus } = await setup(t);
  const live = await sse(`${base}/events`, 1, {}, async () => {
    bus.publishActivity({ run_id: 1, node: 'n', text: 'hi', at: 'now' });
    await call('POST', '/api/items', { title: 'one' });
  });
  assert.match(live.text, /^retry: 3000/);
  assert.match(live.text, /event: activity\ndata: \{"run_id":1/);
  assert.match(live.text, /id: 1\nevent: item.created\ndata: /);

  for (const title of ['two', 'three']) await call('POST', '/api/items', { title });
  const replay = await sse(`${base}/events`, 3, { 'Last-Event-ID': '1' }, () => call('POST', '/api/items', { title: 'four' }));
  assert.deepEqual(replay.ids, [2, 3, 4]);
});

test('static: SPA fallback, missing asset 404, traversal guard, not-built note', async (t) => {
  const { base } = await setup(t);
  const spa = await fetch(`${base}/runs/5`);
  assert.equal(await spa.text(), '<p>INDEX</p>');
  assert.equal(spa.headers.get('cache-control'), 'no-cache');
  assert.equal((await fetch(`${base}/assets/missing.js`)).status, 404);
  for (const p of ['/../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc%2fpasswd']) {
    const r = await fetch(base + p);
    const body = await r.text();
    assert.ok(!body.includes('root:'), p);
    if (r.status === 200) assert.equal(body, '<p>INDEX</p>');
  }
  const bare = await setup(t, false);
  assert.match(await (await fetch(`${bare.base}/`)).text(), /UI not built/);
});

test('D-100: HTML answers send frame-ancestors none; /api JSON and hashed assets do not', async (t) => {
  const { base, dir } = await setup(t);
  mkdirSync(join(dir, 'ui', 'assets'));
  writeFileSync(join(dir, 'ui', 'assets', 'index-abc123.js'), 'console.log(1)');
  const csp = "frame-ancestors 'none'";
  for (const p of ['/', '/runs/5']) assert.equal((await fetch(base + p)).headers.get('content-security-policy'), csp, p);
  const bare = await setup(t, false);
  assert.equal((await fetch(`${bare.base}/`)).headers.get('content-security-policy'), csp, 'not-built page');
  assert.equal((await fetch(`${base}/api/health`)).headers.get('content-security-policy'), null);
  const asset = await fetch(`${base}/assets/index-abc123.js`);
  assert.equal(asset.headers.get('content-security-policy'), null);
  assert.equal(asset.headers.get('cache-control'), 'max-age=31536000, immutable');
});

test('an unknown template is a 400 on POST, batch and PATCH; a known one is stored', async (t) => {
  const { call } = await setup(t);
  const bad = await call('POST', '/api/items', { title: 'x', template: 'nope' });
  assert.deepEqual([bad.status, bad.json.error.code], [400, 'bad_request']);
  assert.equal((await call('POST', '/api/items/batch', { items: [{ ref: 'a', title: 'x', template: 'nope' }] })).status, 400);
  const a = await call('POST', '/api/items', { title: 'x' });
  assert.equal(a.json.template, 'change');
  const p = await call('PATCH', `/api/items/${a.json.id}`, { template: 'nope' });
  assert.deepEqual([p.status, p.json.error.code], [400, 'bad_request']);
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { template: 'change' })).json.template, 'change');
  assert.equal((await call('POST', '/api/items', { title: 'r', template: 'research' })).json.template, 'research');
});

test('mutation guard: cross-origin 403, non-JSON 415, same-origin and Origin-less JSON pass', async (t) => {
  const { base, store } = await setup(t);
  const post = (headers: Record<string, string>) => fetch(`${base}/api/items`, { method: 'POST', headers, body: JSON.stringify({ title: 'x' }) });
  const json = { 'content-type': 'application/json' };
  const evil = await post({ ...json, origin: 'http://evil.example' });
  assert.deepEqual([evil.status, ((await evil.json()) as any).error.code], [403, 'forbidden_origin']);
  assert.equal((await post({ ...json, origin: 'http://127.0.0.1:1' })).status, 403); // right host, wrong port
  const plain = await post({ 'content-type': 'text/plain' });
  assert.deepEqual([plain.status, ((await plain.json()) as any).error.code], [415, 'unsupported_media_type']);
  assert.equal((await fetch(`${base}/api/items`, { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await fetch(`${base}/api/items/1`, { method: 'DELETE' })).status, 415);
  assert.equal((await fetch(`${base}/gates`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })).status, 415); // guard runs before path dispatch
  assert.equal((await fetch(`${base}/api/items`, { method: 'OPTIONS' })).status, 404); // only POST/PATCH/DELETE are guarded
  assert.equal(store.listItems({}).length, 0);
  assert.equal((await post({ ...json, origin: base })).status, 200);
  assert.equal((await post({ ...json, origin: base.replace('127.0.0.1', 'localhost') })).status, 200);
  assert.equal((await post({ 'content-type': 'application/json; charset=utf-8' })).status, 200);
  assert.equal((await post(json)).status, 200);
  assert.equal(store.listItems({}).length, 4);
});

test('projects: create, list with counts, 400 bad key, 409 duplicate; items carry project_key/seq', async (t) => {
  const { call } = await setup(t);
  for (const key of ['fac', 'F', 'FACTORY1234', '1AB', 'F-A', 42]) {
    const r = await call('POST', '/api/projects', { key, name: 'n' });
    assert.deepEqual([r.status, r.json.error.code], [400, 'bad_request'], String(key));
  }
  assert.equal((await call('POST', '/api/projects', { key: 'FAC' })).status, 400);
  const p = await call('POST', '/api/projects', { key: 'FAC', name: 'Factory', description: 'd' });
  assert.deepEqual([p.status, p.json.key, p.json.description], [200, 'FAC', 'd']);
  const dup = await call('POST', '/api/projects', { key: 'FAC', name: 'again' });
  assert.deepEqual([dup.status, dup.json.error.code], [409, 'conflict']);
  assert.equal((await call('POST', '/api/projects', { key: 'WEB2', name: 'Web' })).status, 200);

  const a = await call('POST', '/api/items', { title: 'a', project_key: 'FAC', status: 'ready' });
  assert.deepEqual([a.json.project_key, a.json.project_seq], ['FAC', 1]);
  const b = await call('POST', '/api/items/batch', { items: [{ ref: 'x', title: 'x', project_key: 'FAC' }] });
  assert.equal((await call('GET', `/api/items/${b.json.ids.x}`)).json.item.project_seq, 2);
  assert.equal((await call('POST', '/api/items', { title: 'u', project_key: 'NOPE' })).status, 404);
  assert.equal((await call('POST', '/api/items', { title: 'u', project_key: 7 })).status, 400);
  const moved = await call('PATCH', `/api/items/${a.json.id}`, { project_key: 'WEB2' });
  assert.deepEqual([moved.json.project_key, moved.json.project_seq], ['WEB2', 1]);
  // base branch: a plain branch name or null, on create and on patch
  assert.equal((await call('POST', '/api/items', { title: 'f', base_branch: 'feat/big' })).json.base_branch, 'feat/big');
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { base_branch: 'feat/big' })).json.base_branch, 'feat/big');
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { base_branch: null })).json.base_branch, null);
  for (const bad of ['-x', 'a b', 'a..b', 7]) assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { base_branch: bad })).status, 400, String(bad));
  assert.deepEqual((await call('GET', '/api/projects')).json.map((x: any) => [x.key, x.counts]),
    [['FAC', { draft: 1 }], ['WEB2', { ready: 1 }]]);
  assert.ok((await call('GET', '/api/events')).json.some((e: any) => e.type === 'project.created' && e.data.key === 'FAC'));
});

test('artifacts: served from the blob store with MIME, nosniff and a CSP sandbox; listed on gates and runs', async (t) => {
  const { store, base, call, dir } = await setup(t);
  const item = store.createItem({ title: 'g' });
  const run = store.createRun({ item_id: item.id, template: 't' });
  const sha = (n: number) => String(n).repeat(64);
  mkdirSync(join(dir, 'artifacts', 'blobs'), { recursive: true });
  writeFileSync(join(dir, 'artifacts', 'blobs', sha(1)), '<script>1</script>');
  writeFileSync(join(dir, 'artifacts', 'blobs', sha(2)), '<svg onload="1"/>');
  const gate = store.openGate({
    run_id: run.id, node: 'n', kind: 'k', question: 'q?',
    artifacts: [
      { name: 'p.html', mime: 'text/html', size: 18, sha256: sha(1) },
      { name: 'i.svg', mime: 'image/svg+xml', size: 17, sha256: sha(2) },
      { name: 'gone.png', mime: 'image/png', size: 1, sha256: sha(3) },
    ],
  });
  store.openGate({ run_id: run.id, node: 'n2', kind: 'k', question: 'q2?' });

  const [html, svg, gone] = store.listGates({ run_id: run.id })[0].artifacts;
  const h = await fetch(`${base}/api/artifacts/${html.id}`);
  assert.equal(h.status, 200);
  assert.equal(await h.text(), '<script>1</script>');
  assert.equal(h.headers.get('content-type'), 'text/html');
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(h.headers.get('content-disposition'), 'inline; filename="p.html"');
  assert.equal(h.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(h.headers.get('content-security-policy'),
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:");

  const s = await fetch(`${base}/api/artifacts/${svg.id}`);
  assert.equal(s.headers.get('content-type'), 'image/svg+xml');
  assert.equal(s.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(s.headers.get('content-security-policy'), "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  assert.doesNotMatch(s.headers.get('content-security-policy')!, /allow-scripts/);

  const missing = await call('GET', `/api/artifacts/${gone.id}`);
  assert.deepEqual([missing.status, missing.json.error.message], [404, 'artifact not on this clone']);
  assert.equal((await call('GET', '/api/artifacts/999')).status, 404);

  const rd = await call('GET', `/api/runs/${run.id}`);
  assert.deepEqual(rd.json.gates.map((g: any) => g.artifacts.map((a: any) => a.name)), [['p.html', 'i.svg', 'gone.png'], []]);
  assert.deepEqual(rd.json.gates[0].artifacts[0], { id: html.id, gate_id: gate.id, name: 'p.html', mime: 'text/html', size: 18, sha256: sha(1) });
  const open = await call('GET', '/api/gates?open=1');
  assert.deepEqual(open.json.map((g: any) => g.artifacts.length), [3, 0]);
});

test('artifacts: a hash-named symlink in the blob store is a 404, not a read of its target', async (t) => {
  const { store, call, dir } = await setup(t);
  const run = store.createRun({ item_id: store.createItem({ title: 'g' }).id, template: 't' });
  mkdirSync(join(dir, 'artifacts', 'blobs'), { recursive: true });
  writeFileSync(join(dir, 'secret.png'), 'secret');
  symlinkSync(join(dir, 'secret.png'), join(dir, 'artifacts', 'blobs', 'a'.repeat(64)));
  const gate = store.openGate({ run_id: run.id, node: 'n', kind: 'k', question: 'q?', artifacts: [{ name: 'link.png', mime: 'image/png', size: 6, sha256: 'a'.repeat(64) }] });
  const [a] = store.listGates({ run_id: run.id }).find((g) => g.id === gate.id)!.artifacts;
  const r = await call('GET', `/api/artifacts/${a.id}`);
  assert.deepEqual([r.status, r.json.error.message], [404, 'artifact not on this clone']);
});

test('artifacts: a symlinked blobs dir is a 404, not a read of its target', async (t) => {
  const { store, call, dir } = await setup(t);
  const run = store.createRun({ item_id: store.createItem({ title: 'g' }).id, template: 't' });
  mkdirSync(join(dir, 'outside'));
  writeFileSync(join(dir, 'outside', 'a'.repeat(64)), 'secret');
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  symlinkSync(join(dir, 'outside'), join(dir, 'artifacts', 'blobs'));
  const gate = store.openGate({ run_id: run.id, node: 'n', kind: 'k', question: 'q?', artifacts: [{ name: 'x.png', mime: 'image/png', size: 6, sha256: 'a'.repeat(64) }] });
  const [a] = store.listGates({ run_id: run.id }).find((g) => g.id === gate.id)!.artifacts;
  const r = await call('GET', `/api/artifacts/${a.id}`);
  assert.deepEqual([r.status, r.json.error.message], [404, 'artifact not on this clone']);
});

test('artifacts: a symlinked store root is a 404, not a read of its target', async (t) => {
  const { store, call, dir } = await setup(t);
  const run = store.createRun({ item_id: store.createItem({ title: 'g' }).id, template: 't' });
  mkdirSync(join(dir, 'outside', 'blobs'), { recursive: true });
  writeFileSync(join(dir, 'outside', 'blobs', 'a'.repeat(64)), 'secret');
  rmSync(join(dir, 'artifacts'), { recursive: true, force: true });
  symlinkSync(join(dir, 'outside'), join(dir, 'artifacts'));
  const gate = store.openGate({ run_id: run.id, node: 'n', kind: 'k', question: 'q?', artifacts: [{ name: 'x.png', mime: 'image/png', size: 6, sha256: 'a'.repeat(64) }] });
  const [a] = store.listGates({ run_id: run.id }).find((g) => g.id === gate.id)!.artifacts;
  const r = await call('GET', `/api/artifacts/${a.id}`);
  assert.deepEqual([r.status, r.json.error.message], [404, 'artifact not on this clone']);
});

test('artifacts: a store root that is a regular file is a 404, not a 500', async (t) => {
  const { store, call, dir } = await setup(t);
  const run = store.createRun({ item_id: store.createItem({ title: 'g' }).id, template: 't' });
  rmSync(join(dir, 'artifacts'), { recursive: true, force: true });
  writeFileSync(join(dir, 'artifacts'), 'not a dir');
  const gate = store.openGate({ run_id: run.id, node: 'n', kind: 'k', question: 'q?', artifacts: [{ name: 'x.png', mime: 'image/png', size: 6, sha256: 'a'.repeat(64) }] });
  const [a] = store.listGates({ run_id: run.id }).find((g) => g.id === gate.id)!.artifacts;
  const r = await call('GET', `/api/artifacts/${a.id}`);
  assert.deepEqual([r.status, r.json.error.message], [404, 'artifact not on this clone']);
});

/** A repo whose `run-branch` is at the tested commit; returns a git runner and the commit. */
function testedRun(store: any, dir: string, testStatus: 'completed' | 'failed' = 'completed') {
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'x');
  git('branch', '-f', 'run-branch');
  const sha = git('rev-parse', 'run-branch');
  const item = store.createItem({ title: 'g' });
  const run = store.createRun({ item_id: item.id, template: 'change' });
  store.updateRun(run.id, { branch: 'run-branch' });
  const test = store.createNodeRun({ run_id: run.id, node: 'test' });
  store.updateNodeRun(test.id, { output: JSON.stringify({ head_sha: sha }) });
  store.transitionNodeRun(test.id, 'pending', 'running');
  store.transitionNodeRun(test.id, 'running', testStatus);
  return { git, sha, item, run };
}

test('D-124: an external run\'s merge gate says Request changes opens another human step; its human gate offers Collect files', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'mock', template: 'external' });
  const run = store.createRun({ item_id: item.id, template: 'external' });
  const merge = store.openGate({ run_id: run.id, node: 'merge_gate', kind: 'merge', question: 'q' });
  const human = store.openGate({ run_id: run.id, node: 'human_gate', kind: 'human', question: 'q' });
  const listed = (await call('GET', '/api/gates?open=1')).json as any[];
  const act = (id: number, d: string) => listed.find((g) => g.id === id).actions.find((a: any) => a.direction === d);
  assert.match(act(merge.id, 'back').consequence, /new human gate.*no build, test or model opinion/);
  assert.doesNotMatch(act(merge.id, 'back').consequence, /attempts? allowed/);
  assert.deepEqual(listed.find((g) => g.id === human.id).actions.map((a: any) => [a.label, a.decision]), [['Collect files', 'approve'], ['Cancel item', 'reject']]);
});

test('open gates carry actions for all six classes; closed gates carry taken', async (t) => {
  const { call, store, dir } = await setup(t);
  const { item, run } = testedRun(store, dir);
  const open = (node: string, kind: string, question = 'q') => store.openGate({ run_id: run.id, node, kind, question });
  // Two failed build iterations (limit 3 per budget) and $1.25 of spend, so the live values are not the empty-state ones.
  for (const iteration of [1, 2]) {
    const b = store.createNodeRun({ run_id: run.id, node: 'build', iteration });
    store.transitionNodeRun(b.id, 'pending', 'running');
    store.updateNodeRun(b.id, { cost_usd: iteration === 1 ? 1 : 0.25 });
    store.transitionNodeRun(b.id, 'running', 'failed');
  }
  const gates = {
    merge: open('merge_gate', 'merge'), review: open('review', 'failure'), build: open('build', 'failure'),
    cost: open('build', 'failure', `Item #${item.id} has spent $1.25 (cap $1). Continue?`), plan: open('plan_gate', 'plan'), learn: open('learn_gate', 'learn'),
  };
  const rows = (id: number, gs: any[]) => gs.find((g) => g.id === id).actions.map((a: any) => [a.direction, a.label, a.decision, a.eligible, a.noteRequired]);
  const listed = (await call('GET', '/api/gates?open=1')).json as any[];
  const fromRun = (await call('GET', `/api/runs/${run.id}`)).json.gates as any[];
  assert.deepEqual(rows(gates.merge.id, listed), [['forward', 'Merge', 'approve', true, false], ['back', 'Request changes', 'changes', true, true], ['stop', 'Cancel item', 'reject', true, false]]);
  assert.deepEqual(rows(gates.review.id, listed), [['forward', 'Open PR as-is', 'override', true, false], ['back', 'Rework', 'approve', true, false], ['stop', 'Cancel item', 'reject', true, false]]);
  assert.deepEqual(rows(gates.build.id, listed), [['back', 'Rework', 'approve', true, false], ['stop', 'Cancel item', 'reject', true, false]]);
  assert.deepEqual(rows(gates.cost.id, listed), [['forward', 'Keep spending', 'approve', true, false], ['stop', 'Cancel item', 'reject', true, false]]);
  assert.deepEqual(rows(gates.plan.id, listed), [['forward', 'Create children', 'approve', true, false], ['back', 'Re-plan', 'changes', true, true], ['stop', 'Cancel item', 'reject', true, false]]);
  assert.deepEqual(rows(gates.learn.id, listed), [['forward', 'Apply proposals', 'approve', true, false], ['stop', 'Cancel item', 'reject', true, false]]);
  assert.deepEqual(fromRun.map((g) => g.actions), listed.map((g) => g.actions)); // both endpoints, same view
  for (const g of listed) for (const a of g.actions) assert.ok(a.consequence && a.note && a.reason === undefined, `${g.id} ${a.direction}`);
  const live = (id: number, d: string) => listed.find((g) => g.id === id).actions.find((a: any) => a.direction === d).consequence;
  // limit = maxBuildAttempts (3) × (1 + approvals); 2 failed so far. Rework on a build-budget gate grants one more budget: 6 − 2.
  assert.match(live(gates.build.id, 'back'), / 4 build\/test attempts allowed after this\.$/);
  assert.match(live(gates.review.id, 'back'), / 1 build\/test attempt allowed after this\.$/); // no budget added: 3 − 2
  assert.match(live(gates.merge.id, 'back'), / 1 build\/test attempt allowed after this\.$/);
  assert.match(live(gates.cost.id, 'forward'), / Spent \$1\.25 so far; the cap after approval is \$4\.25\.$/); // spend at the gate + standard tier cap 3
  assert.doesNotMatch(live(gates.plan.id, 'back'), /build\/test attempt/);

  for (const [k, d] of [['merge', 'approve'], ['review', 'override'], ['build', 'approve'], ['cost', 'reject'], ['plan', 'changes'], ['learn', 'approve']] as const) {
    store.decideGate(gates[k].id, d, 'n');
  }
  const closed = new Map(((await call('GET', '/api/gates')).json as any[]).map((g) => [g.id, g]));
  assert.deepEqual(Object.fromEntries(Object.entries(gates).map(([k, g]) => [k, closed.get(g.id).taken])), {
    merge: { direction: 'forward', label: 'Merge' }, review: { direction: 'forward', label: 'Open PR as-is' }, build: { direction: 'back', label: 'Rework' },
    cost: { direction: 'stop', label: 'Cancel item' }, plan: { direction: 'back', label: 'Re-plan' },
    learn: { direction: 'forward', label: 'Apply proposals' },
  });
  for (const g of closed.values()) assert.equal(g.actions, undefined);
});

test('forward on a review gate is eligible only while the latest test passed on the branch tip', async (t) => {
  const { call, store, dir } = await setup(t);
  const forward = async (runId: number) => (await call('GET', `/api/runs/${runId}`)).json.gates[0].actions.find((a: any) => a.direction === 'forward');
  const ok = testedRun(store, dir);
  store.openGate({ run_id: ok.run.id, node: 'review', kind: 'failure', question: 'q' });
  assert.deepEqual([(await forward(ok.run.id)).eligible, (await forward(ok.run.id)).reason], [true, undefined]);
  ok.git('commit', '--allow-empty', '-qm', 'moved');
  ok.git('branch', '-f', 'run-branch');
  const moved = await forward(ok.run.id);
  assert.equal(moved.eligible, false);
  assert.match(moved.reason, /not the tested commit/);
  // The endpoint refuses with the same reason.
  const gate = store.listGates({ run_id: ok.run.id })[0];
  const refused = await call('POST', `/api/gates/${gate.id}/decision`, { action: 'forward' });
  assert.deepEqual([refused.status, refused.json.error.message], [400, moved.reason]);
  assert.equal(store.getGate(gate.id).decision, null);

  const failed = store.createRun({ item_id: ok.item.id, template: 'change' });
  const bad = store.createNodeRun({ run_id: failed.id, node: 'test' });
  store.transitionNodeRun(bad.id, 'pending', 'running');
  store.transitionNodeRun(bad.id, 'running', 'failed');
  store.openGate({ run_id: failed.id, node: 'review', kind: 'failure', question: 'q' });
  const f = await forward(failed.id);
  assert.equal(f.eligible, false);
  assert.match(f.reason, /passing latest test/);
});

test('decision by action maps through the table; a missing direction or note is a 400; the legacy decision body is a 400, alone or with an action', async (t) => {
  const { call, store, dir } = await setup(t);
  const { run } = testedRun(store, dir);
  const open = (node: string, kind: string, question = 'q') => store.openGate({ run_id: run.id, node, kind, question });
  const post = (id: number, body: object) => call('POST', `/api/gates/${id}/decision`, body);
  const review = open('review', 'failure');
  assert.equal((await post(review.id, { action: 'back', note: 'again' })).json.decision, 'approve');
  const merge = open('merge_gate', 'merge');
  const noNote = await post(merge.id, { action: 'back' });
  assert.deepEqual([noNote.status, noNote.json.error.message], [400, 'changes on a merge gate needs a note']);
  assert.equal(store.getGate(merge.id).decision, null);
  assert.equal((await post(merge.id, { action: 'back', note: 'rename x' })).json.decision, 'changes');
  const plan = open('plan_gate', 'plan');
  assert.equal((await post(plan.id, { action: 'back', note: 'fewer' })).json.decision, 'changes');
  const cost = open('build', 'failure', `Item #1 has spent $2 (cap $2). Continue?`);
  const none = await post(cost.id, { action: 'back' });
  assert.equal(none.status, 400);
  assert.match(none.json.error.message, /^back does not apply to a cost gate; available actions: forward \(Keep spending\), stop \(Cancel item\)$/);
  assert.equal((await post(cost.id, { action: 'forward' })).json.decision, 'approve');
  const build = open('test', 'failure');
  assert.equal((await post(build.id, { action: 'forward' })).status, 400);
  assert.equal((await post(build.id, { action: 'stop' })).json.decision, 'reject');
  const learn = open('learn_gate', 'learn');
  assert.equal((await post(learn.id, { action: 'back' })).status, 400);
  assert.equal((await post(open('plan_gate', 'plan').id, { action: 'sideways' })).status, 400);
  const g = open('plan_gate', 'plan');
  assert.equal((await post(g.id, { decision: 'reject' })).status, 400);
  const both = await post(g.id, { action: 'stop', decision: 'approve' }); // contradictory: never resolved silently
  assert.deepEqual([both.status, both.json.error.code], [400, 'bad_request']);
  assert.equal(store.getGate(g.id).decision, null);
});

test('add_to_repo (D-193): stored with forward on an Accept gate, an old research gate included; refused on any other action or gate, or when not a boolean', async (t) => {
  const { call, store, dir } = await setup(t);
  const { run } = testedRun(store, dir);
  const open = (node: string, kind: string) => store.openGate({ run_id: run.id, node, kind, question: 'q' });
  const post = (id: number, body: object) => call('POST', `/api/gates/${id}/decision`, body);
  const msg = 'add_to_repo applies only to forward (Accept or Collect files) on an Accept or human gate';
  for (const [body, gate, error] of [
    [{ action: 'back', note: 'x', add_to_repo: true }, open('accept_gate', 'accept'), msg],
    [{ action: 'forward', add_to_repo: true }, open('merge_gate', 'merge'), msg],
    [{ action: 'forward', add_to_repo: 'yes' }, open('accept_gate', 'accept'), 'add_to_repo must be a boolean'],
  ] as const) {
    const r = await post(gate.id, body);
    assert.deepEqual([r.status, r.json.error.message], [400, error]);
    assert.equal(store.getGate(gate.id).closed_at, null);
  }
  for (const [node, kind] of [['accept_gate', 'accept'], ['research_gate', 'research']]) {
    const g = open(node, kind);
    assert.deepEqual([(await post(g.id, { action: 'forward', add_to_repo: true })).json.add_to_repo, store.getGate(g.id).decision], [1, 'approve']);
  }
  const plain = open('accept_gate', 'accept');
  assert.equal((await post(plain.id, { action: 'forward', add_to_repo: false })).json.add_to_repo, 0);
});

test('branch (D-195): stored with forward on a plan gate, null as the base branch; refused on any other action or gate, or when not a branch name', async (t) => {
  const { call, store, dir } = await setup(t);
  const { run } = testedRun(store, dir);
  const open = (node: string, kind: string) => store.openGate({ run_id: run.id, node, kind, question: 'q' });
  const post = (id: number, body: object) => call('POST', `/api/gates/${id}/decision`, body);
  const msg = 'branch applies only to forward (Create children) on a plan gate';
  const name = 'branch must be a branch name such as feat/big-thing, or null for the base branch';
  for (const [body, gate, error] of [
    [{ action: 'back', note: 'x', branch: 'feat/x' }, open('plan_gate', 'plan'), msg],
    [{ action: 'forward', branch: null }, open('merge_gate', 'merge'), msg],
    [{ action: 'forward', branch: 'a..b' }, open('plan_gate', 'plan'), name],
    [{ action: 'forward', branch: 7 }, open('plan_gate', 'plan'), name],
  ] as const) {
    const r = await post(gate.id, body);
    assert.deepEqual([r.status, r.json.error.message], [400, error]);
    assert.equal(store.getGate(gate.id).closed_at, null);
  }
  for (const [branch, stored] of [['feat/x', 'feat/x'], [null, ''], [undefined, null]] as const) {
    const g = open('plan_gate', 'plan');
    assert.deepEqual([(await post(g.id, { action: 'forward', branch })).json.branch, store.getGate(g.id).decision], [stored, 'approve']);
  }
});

test('GET /api/items/:id: outputs is the item\'s committed folder on main, null without one', async (t) => {
  const { call, base, dir, store } = await setup(t);
  const a = store.createItem({ title: 'Icon options' });
  const b = store.createItem({ title: 'Other' });
  const folder = join(dir, 'main', 'docs/factory/artifacts', `${a.id}-icon-options`);
  mkdirSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'README.md'), '# Hi\n\n- one\n');
  writeFileSync(join(folder, 'sub', 'option-1.svg'), '<svg/>');
  assert.deepEqual((await call('GET', `/api/items/${a.id}`)).json.outputs, {
    dir: `docs/factory/artifacts/${a.id}-icon-options`, files: ['README.md', 'sub/option-1.svg'], more: 0, readme: '# Hi\n\n- one\n', stored: false,
  });
  assert.equal((await fetch(`${base}/api/items/${a.id}/outputs/README.md`)).status, 404); // a legacy folder is not served
  assert.equal((await call('GET', `/api/items/${b.id}`)).json.outputs, null);
  writeFileSync(join(folder, 'README.md'), 'x'.repeat(300 << 10));
  assert.equal((await call('GET', `/api/items/${a.id}`)).json.outputs.readme.length, 256 << 10);
});

test('GET /api/items/:id: outputs are not read through a symlinked artifacts root; a FIFO README is not read', async (t) => {
  const { call, dir, store } = await setup(t);
  const a = store.createItem({ title: 'Linked' });
  const outside = join(dir, 'outside');
  mkdirSync(join(outside, `${a.id}-linked`), { recursive: true });
  writeFileSync(join(outside, `${a.id}-linked`, 'README.md'), 'secret');
  mkdirSync(join(dir, 'main/docs/factory'), { recursive: true });
  const root = join(dir, 'main/docs/factory/artifacts');
  symlinkSync(outside, root);
  assert.equal((await call('GET', `/api/items/${a.id}`)).json.outputs, null);

  rmSync(root);
  const b = store.createItem({ title: 'Fifo' });
  mkdirSync(join(root, `${b.id}-fifo`), { recursive: true });
  execFileSync('mkfifo', [join(root, `${b.id}-fifo`, 'README.md')]);
  assert.equal((await call('GET', `/api/items/${b.id}`)).json.outputs.readme, null);
});

test('GET /api/items/:id (D-191): outputs are the kept folder in the state directory before a legacy committed one; GET /api/items/:id/outputs/<path> serves its listed files', async (t) => {
  const { call, base, dir, store } = await setup(t);
  const a = store.createItem({ title: 'Kept' });
  const kept = join(dir, 'outputs', String(a.id));
  mkdirSync(join(kept, 'shots'), { recursive: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
  writeFileSync(join(kept, 'README.md'), '# Kept\n');
  writeFileSync(join(kept, 'shots', 'A · 2 repositories.png'), png);
  writeFileSync(join(kept, 'page.html'), '<script>parent.x()</script>');
  writeFileSync(join(kept, 'w.svg'), '<svg/>');
  writeFileSync(join(kept, 'data.bin'), 'bin');
  writeFileSync(join(dir, 'secret.txt'), 'secret');
  symlinkSync(join(dir, 'secret.txt'), join(kept, 'leak.txt'));
  mkdirSync(join(dir, 'main/docs/factory/artifacts', `${a.id}-kept`), { recursive: true }); // the legacy folder of the same item is not used
  writeFileSync(join(dir, 'main/docs/factory/artifacts', `${a.id}-kept`, 'old.md'), '');
  assert.deepEqual((await call('GET', `/api/items/${a.id}`)).json.outputs, {
    dir: kept, files: ['README.md', 'data.bin', 'page.html', 'shots/A · 2 repositories.png', 'w.svg'], more: 0, readme: '# Kept\n', stored: true,
  });

  const get = (id: number, p: string) => fetch(`${base}/api/items/${id}/outputs/${p}`);
  const image = await get(a.id, `shots/${encodeURIComponent('A · 2 repositories.png')}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(image.headers.get('content-security-policy'), null);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  for (const [p, type] of [['page.html', 'text/html'], ['w.svg', 'image/svg+xml']]) {
    const r = await get(a.id, p);
    assert.equal(r.headers.get('content-type'), type);
    assert.match(r.headers.get('content-security-policy')!, /^sandbox(;|$)/);
  }
  const bin = await get(a.id, 'data.bin');
  assert.equal(bin.headers.get('content-type'), 'application/octet-stream');
  assert.match(bin.headers.get('content-disposition')!, /^attachment;/);
  for (const p of ['leak.txt', '..%2F..%2Fsecret.txt', '%2E%2E/secret.txt', encodeURIComponent(join(kept, 'README.md')), 'shots%2F..%2FREADME.md', 'nope.md']) {
    const r = await get(a.id, p);
    assert.equal(r.status, 404, p);
    assert.equal((await r.json() as any).error.code, 'not_found', p);
  }

  // A symlinked item folder is neither listed nor served: the item falls back to its legacy folder, here none.
  const b = store.createItem({ title: 'Linked' });
  symlinkSync(kept, join(dir, 'outputs', String(b.id)));
  assert.equal((await call('GET', `/api/items/${b.id}`)).json.outputs, null);
  assert.equal((await get(b.id, 'README.md')).status, 404);
});

const gitRepo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-reg-')));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  return { dir, git };
};

test('health lists each repository\'s main health and error; a repository that cannot be served is refused with 400 and no row; DELETE drops its context', async (t) => {
  const removed: string[] = [];
  const health: RepositoryHealth[] = [
    { name: 'a', path: '/a', main: { sha: 's', status: 'red', checked_at: 't' }, branches: [{ branch: 'feature/1-x', sha: 'f', status: 'green', checked_at: 't' }] },
    { name: 'b', path: '/b', main: null, branches: [], error: '/b is not a directory' },
  ];
  const repos: Repositories = {
    repository: () => undefined,
    repositories: () => health,
    addRepository: async () => { throw new Error('config.json: defaultTestCmd must be a string'); },
    removeRepository: (name) => { removed.push(name); },
  };
  const { call, store } = await setup(t, true, repos);
  assert.deepEqual((await call('GET', '/api/health')).json.repositories, health);
  const { dir } = gitRepo();
  const r = await call('POST', '/api/repositories', { path: dir });
  assert.deepEqual([r.status, r.json.error.code], [400, 'bad_request']);
  assert.match(r.json.error.message, /cannot serve .*: config\.json: defaultTestCmd must be a string/);
  assert.deepEqual(store.listRepositories(), []);
  store.createRepository({ name: 'gone', path: dir });
  assert.equal((await call('DELETE', '/api/repositories/gone')).status, 200);
  assert.deepEqual([removed, store.listRepositories()], [['gone'], []]);
});

test('repositories: register the main worktree by realpath, default name, list, remove; bad path or name 400, duplicate 409, unknown 404', async (t) => {
  const { call } = await setup(t);
  const { dir, git } = gitRepo();
  const plain = mkdtempSync(join(tmpdir(), 'factory-reg-plain-'));
  mkdirSync(join(dir, 'sub'));
  git('worktree', 'add', '-q', join(dir, '..', `${basename(dir)}-wt`));
  const bare = mkdtempSync(join(tmpdir(), 'factory-reg-bare-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  for (const path of ['rel/path', 42, join(dir, 'missing'), plain, bare, join(dir, 'sub'), join(dir, '..', `${basename(dir)}-wt`)]) {
    const r = await call('POST', '/api/repositories', { path });
    assert.deepEqual([r.status, r.json.error.code], [400, 'bad_request'], String(path));
  }
  for (const name of ['', '-x', '.x', 'a/b', 'a b', 'x'.repeat(65), 7]) {
    const r = await call('POST', '/api/repositories', { path: dir, name });
    assert.deepEqual([r.status, r.json.error.code], [400, 'bad_request'], String(name));
  }
  assert.deepEqual((await call('GET', '/api/repositories')).json, []);
  const link = `${dir}-link`;
  symlinkSync(dir, link);
  const ok = await call('POST', '/api/repositories', { path: link });
  assert.deepEqual([ok.status, ok.json.name, ok.json.path], [200, basename(dir), dir]);
  assert.equal((await call('POST', '/api/repositories', { path: dir, name: 'other' })).status, 409);
  const other = gitRepo().dir;
  assert.equal((await call('POST', '/api/repositories', { path: other, name: basename(dir) })).status, 409);
  const named = await call('POST', '/api/repositories', { path: other, name: 'second.repo' });
  assert.deepEqual([named.status, named.json.name], [200, 'second.repo']);
  assert.deepEqual((await call('GET', '/api/repositories')).json.map((r: any) => r.path).sort(), [dir, other].sort());
  assert.equal((await call('DELETE', '/api/repositories/%E0%A4%A')).status, 400);
  assert.deepEqual([(await call('DELETE', '/api/repositories/nope')).status, (await call('DELETE', '/api/repositories/second.repo')).status], [404, 200]);
  assert.equal((await call('GET', '/api/repositories')).json.length, 1);
});

test('items name a repository: create, batch, filter, PATCH rules, start needs one for a leaf', async (t) => {
  const { call, store } = await setup(t);
  store.createRepository({ name: 'app', path: '/w/app' });
  store.createRepository({ name: 'lib', path: '/w/lib' });

  const a = await call('POST', '/api/items', { title: 'a', repository: 'app', status: 'ready' });
  assert.equal(a.json.repository, 'app');
  assert.equal((await call('POST', '/api/items', { title: 'x', repository: 'nope' })).status, 404);
  assert.equal((await call('POST', '/api/items', { title: 'x', repository: 3 })).status, 400);
  const kid = await call('POST', '/api/items', { title: 'kid', parent_id: a.json.id });
  assert.equal(kid.json.repository, 'app');
  const b = await call('POST', '/api/items/batch', { items: [{ ref: 'p', title: 'p', repository: 'lib' }, { ref: 'c', title: 'c', parent_ref: 'p' }] });
  assert.equal((await call('POST', '/api/items/batch', { items: [{ ref: 'z', title: 'z', repository: 'nope' }] })).status, 404);

  assert.equal((await call('GET', `/api/items/${a.json.id}`)).json.item.repository, 'app');
  assert.deepEqual((await call('GET', '/api/items?repository=lib')).json.map((i: any) => i.id), [b.json.ids.p, b.json.ids.c]);
  assert.deepEqual((await call('GET', '/api/items?repository=app')).json.map((i: any) => [i.id, i.repository]), [[a.json.id, 'app'], [kid.json.id, 'app']]);

  // PATCH by name: set, clear, unknown 404; after queued, 409
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { repository: 'lib' })).json.repository, 'lib');
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { repository: null })).json.repository, null);
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { repository: 'nope' })).status, 404);

  // start: a leaf needs a repository (400 names the item); a container may have none
  const leaf = await call('POST', '/api/items', { title: 'Loner', status: 'ready' });
  const refused = await call('PATCH', `/api/items/${leaf.json.id}`, { status: 'queued', from: 'ready' });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error.message, new RegExp(`item #${leaf.json.id} Loner has no repository`));
  assert.equal(store.getItem(leaf.json.id).status, 'ready');
  assert.equal((await call('PATCH', `/api/items/${a.json.id}`, { status: 'queued', from: 'ready' })).status, 200); // a has a child and no repository of its own
  assert.equal((await call('PATCH', `/api/items/${leaf.json.id}`, { repository: 'app', status: 'queued', from: 'ready' })).json.status, 'queued'); // set in the same request
  assert.equal((await call('PATCH', `/api/items/${leaf.json.id}`, { repository: 'lib' })).status, 409);
  assert.equal((await call('PATCH', `/api/items/${leaf.json.id}`, { repository: 'nope' })).status, 404);
});

test('a leaf cannot start without a repository through create either, and a refused PATCH changes nothing', async (t) => {
  const { call, store } = await setup(t);
  store.createRepository({ name: 'lib', path: '/w/lib' });
  const before = store.listItems().length;
  assert.equal((await call('POST', '/api/items', { title: 'q', status: 'queued' })).status, 400);
  assert.equal((await call('POST', '/api/items/batch', { items: [{ ref: 'a', title: 'a' }, { ref: 'b', title: 'b', status: 'queued' }] })).status, 400);
  assert.equal(store.listItems().length, before); // rolled back
  assert.equal((await call('POST', '/api/items', { title: 'q', status: 'queued', repository: 'lib' })).status, 200);
  const d = await call('POST', '/api/items', { title: 'd' }); // draft: from 'ready' loses the CAS
  assert.equal((await call('PATCH', `/api/items/${d.json.id}`, { repository: 'lib', status: 'queued', from: 'ready' })).status, 409);
  assert.equal(store.getItem(d.json.id).repository, null);
});

test('DELETE /api/repositories/:name is 409 while an item of the repository is open', async (t) => {
  const { call, db, store } = await setup(t);
  const repo = store.createRepository({ name: 'a', path: '/r/a' });
  const item = store.createItem({ title: 't' });
  db.prepare('UPDATE work_items SET repository_id = ? WHERE id = ?').run(repo.id, item.id);
  const r = await call('DELETE', '/api/repositories/a');
  assert.deepEqual([r.status, r.json.error.code], [409, 'conflict']);
  store.transitionItem(item.id, 'draft', 'cancelled');
  assert.equal((await call('DELETE', '/api/repositories/a')).status, 200);
});

test('an open human gate takes files into the item\'s kept folder: add, replace, list, remove; nothing else gets in; approve keeps them (D-124a, D-194)', async (t) => {
  const { store, base, dir } = await setup(t);
  const item = store.createItem({ title: 'mockups', status: 'active', template: 'external' });
  const run = store.createRun({ item_id: item.id, template: 'external', attempt: 1 });
  const wt = join(dir, 'worktrees', '1-1');
  mkdirSync(wt, { recursive: true });
  store.updateRun(run.id, { worktree: wt });
  const open = (kind: string) => store.openGate({ run_id: run.id, node: kind === 'human' ? 'human_gate' : 'merge_gate', kind, question: 'q', recommendation: null });
  const gate = open('human');
  const folder = join(dir, 'outputs', String(item.id));
  const served = `/api/items/${item.id}/outputs/`;
  const url = (name: string, id = gate.id) => `${base}/api/gates/${id}/folder/${name}`;
  const put = async (u: string, body: string | Buffer<ArrayBuffer>, headers: Record<string, string> = {}) => {
    const res = await fetch(u, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', ...headers }, body });
    return { status: res.status, json: await res.json() as any };
  };
  assert.deepEqual(await (await fetch(`${base}/api/gates/${gate.id}/folder`)).json(), { dir: folder, files: [], base: served });

  const bytes = Buffer.from([0x89, 0x50, 0, 0xff, 0x0a]);
  assert.deepEqual((await put(url(encodeURIComponent('Page (final) é.png')), bytes)).json, { dir: folder, files: [{ name: 'Page (final) é.png', size: 5 }], base: served });
  assert.deepEqual(readFileSync(join(folder, 'Page (final) é.png')), bytes);
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${served}${encodeURIComponent('Page (final) é.png')}`)).arrayBuffer()), bytes); // the card shows the image from there
  await put(url('a.txt'), 'one');
  assert.equal((await put(url('a.txt'), 'three')).json.files.find((f: any) => f.name === 'a.txt').size, 5);
  const del = await fetch(url('a.txt'), { method: 'DELETE', headers: { 'content-type': 'application/json' } });
  assert.deepEqual((await del.json() as any).files.map((f: any) => f.name), ['Page (final) é.png']);

  for (const name of ['..%2Fout.txt', '..', '.git', '.gitignore', 'a%5Cb', 'a%00b', '%ZZ', 'x'.repeat(201)]) assert.ok([400, 404].includes((await put(url(name), 'x')).status), name);
  assert.equal((await put(url('big.bin'), Buffer.alloc((20 << 20) + 1)).catch(() => ({ status: 413 }))).status, 413); // the connection may drop before the reply
  assert.equal((await put(url('x.txt'), 'x', { origin: 'http://evil.example' })).status, 403);
  assert.equal((await put(url('x.txt'), 'x', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await put(url('x.txt', 999), 'x')).status, 404);

  // a symlink of the name is replaced, not written through; one in the folder's path refuses the write
  writeFileSync(join(dir, 'secret'), 'mine');
  symlinkSync(join(dir, 'secret'), join(folder, 'link.txt'));
  assert.equal((await put(url('link.txt'), 'x')).status, 200);
  assert.equal(readFileSync(join(dir, 'secret'), 'utf8'), 'mine');
  const moved = join(dir, 'outputs-real');
  cpSync(join(dir, 'outputs'), moved, { recursive: true, verbatimSymlinks: true });
  rmSync(join(dir, 'outputs'), { recursive: true });
  mkdirSync(join(dir, 'outside'));
  symlinkSync(join(dir, 'outside'), join(dir, 'outputs'));
  assert.equal((await put(url('x.txt'), 'x')).status, 409);
  assert.deepEqual(readdirSync(join(dir, 'outside')), []);
  rmSync(join(dir, 'outputs'));
  cpSync(moved, join(dir, 'outputs'), { recursive: true, verbatimSymlinks: true });

  store.decideGate(gate.id, 'approve');
  assert.equal((await put(url('late.txt'), 'x')).status, 409);
  assert.equal((await put(url('x.txt', open('merge').id), 'x')).status, 409);
  assert.deepEqual(readdirSync(folder).sort(), ['Page (final) é.png', 'link.txt']); // kept, and nothing late got in
  assert.deepEqual(readdirSync(wt), []);
  assert.ok(!readdirSync(dir).some((n) => n.startsWith('.upload-')), 'no upload left behind');

  // A gate opened before D-194 keeps the worktree folder its question names; that folder is not served.
  const old = store.createRun({ item_id: item.id, template: 'external', attempt: 2 });
  store.updateRun(old.id, { worktree: wt });
  const legacy = store.openGate({ run_id: old.id, node: 'human_gate', kind: 'human', question: `Human step for #${item.id} mockups: put the results in ${wt}/docs/factory/artifacts/${item.id}-mockups/, then approve`, recommendation: null });
  assert.deepEqual((await put(url('a.txt', legacy.id), 'old')).json, { dir: join(wt, `docs/factory/artifacts/${item.id}-mockups`), files: [{ name: 'a.txt', size: 3 }] });
});

test('a folder shaped like #188\'s, copied into the store for an item, is its outputs: listed by GET /api/items/:id and served by the file route (D-194)', async (t) => {
  const { call, base, dir, store } = await setup(t);
  const item = store.createItem({ title: 'Repositories page' });
  const src = join(dir, 'kept', '188-repositories-page');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const files: Record<string, string | Buffer> = {
    'README.md': '# Repositories page\n', 'Repositories page · desktop.png': png, 'Repositories page · mobile.html': '<!doctype html><p>mobile</p>', 'screens/Empty state (no repos).png': png,
  };
  for (const [name, data] of Object.entries(files)) { mkdirSync(join(src, name, '..'), { recursive: true }); writeFileSync(join(src, name), data); }
  cpSync(src, join(dir, 'outputs', String(item.id)), { recursive: true }); // what the README says to run: cp -r <state>/kept/188-repositories-page <state>/outputs/<id>
  const { outputs } = (await call('GET', `/api/items/${item.id}`)).json;
  assert.deepEqual([outputs.dir, outputs.files, outputs.readme, outputs.stored], [join(dir, 'outputs', String(item.id)), Object.keys(files).sort(), '# Repositories page\n', true]);
  for (const [name, data] of Object.entries(files)) {
    const r = await fetch(`${base}/api/items/${item.id}/outputs/${name.split('/').map(encodeURIComponent).join('/')}`);
    assert.equal(r.status, 200, name);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(data), name);
  }
});

test('add_to_repo (D-194): stored with forward on a human gate; refused on any other action or gate, or when not a boolean', async (t) => {
  const { call, store } = await setup(t);
  const item = store.createItem({ title: 'mockups', status: 'active', template: 'external' });
  const run = store.createRun({ item_id: item.id, template: 'external', attempt: 1 });
  const open = (node: string, kind: string) => store.openGate({ run_id: run.id, node, kind, question: 'q' });
  const post = (id: number, body: object) => call('POST', `/api/gates/${id}/decision`, body);
  const msg = 'add_to_repo applies only to forward (Accept or Collect files) on an Accept or human gate';
  for (const [body, gate, error] of [
    [{ action: 'stop', add_to_repo: true }, open('human_gate', 'human'), msg],
    [{ action: 'forward', add_to_repo: true }, open('merge_gate', 'merge'), msg],
    [{ action: 'forward', add_to_repo: 'yes' }, open('human_gate', 'human'), 'add_to_repo must be a boolean'],
  ] as const) {
    const r = await post(gate.id, body);
    assert.deepEqual([r.status, r.json.error.message], [400, error]);
    assert.equal(store.getGate(gate.id).closed_at, null);
    store.decideGate(gate.id, 'reject');
  }
  const g = open('human_gate', 'human');
  assert.deepEqual([(await post(g.id, { action: 'forward', add_to_repo: true })).json.add_to_repo, store.getGate(g.id).decision], [1, 'approve']);
  const plain = open('human_gate', 'human');
  assert.equal((await post(plain.id, { action: 'forward' })).json.add_to_repo, 0);
});
