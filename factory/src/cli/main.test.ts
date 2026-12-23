import { execFileSync, spawn } from 'node:child_process';
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { createBus, type Bus } from '../daemon/bus.ts';
import { openDb } from '../daemon/db.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { oneRepository } from '../../test/fixtures/served.ts';
import { createApiServer } from '../daemon/http.ts';
import { createStore, type Store } from '../daemon/store.ts';
import { createClient, latestSeq, type Client } from './client.ts';
import { main } from './main.ts';
import type { MainHealth } from '../shared/types.ts';

let server: http.Server;
let store: Store;
let db: DatabaseSync;
let bus: Bus;
let port: string;
const umbrella = path.join(import.meta.dirname, '../../test/fixtures/prd/umbrella');
const ordinary = path.join(import.meta.dirname, '../../test/fixtures/prd/ordinary');
/** Tests share one database: drop the registry (and what points at it) so a test that registers repositories leaves none behind. */
const dropRepositories = () => { for (const t of ['work_items', 'runs']) db.prepare(`UPDATE ${t} SET repository_id = NULL`).run(); db.prepare('DELETE FROM repositories').run(); };

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-'));
  bus = createBus();
  db = openDb(path.join(dir, 'f.db'));
  store = createStore(db, bus);
  const served = oneRepository(store, { root: dir, mainDir: path.join(dir, 'main'), config: DEFAULT_CONFIG });
  server = createApiServer({ store, bus, uiDir: path.join(dir, 'ui'), maxParallel: 2, config: DEFAULT_CONFIG, stateDir: dir, repos: () => served });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = String((server.address() as AddressInfo).port);
});
after(() => { server.closeAllConnections(); server.close(); });
// SSE connections the daemon has accepted; a command that has connected has finished its startup snapshot
let connects = 0;
before(() => { server.on('request', (req) => { if (req.url!.startsWith('/events')) connects++; }); });
const connected = (base: number, n = 1) => until(() => connects >= base + n);

let stdout = '', stderr = '';
beforeEach(() => { stdout = ''; stderr = ''; });
// capture only while main runs; the test runner's own (Buffer) reports pass through
async function cli(args: string[]): Promise<number> {
  stdout = ''; stderr = '';
  const capture = (stream: NodeJS.WriteStream, sink: (s: string) => void) => {
    const orig = stream.write.bind(stream);
    return mock.method(stream, 'write', (s: unknown, ...a: never[]) => (typeof s === 'string' ? (sink(s), true) : orig(s as Uint8Array, ...a)));
  };
  const o = capture(process.stdout, (s) => (stdout += s));
  const e = capture(process.stderr, (s) => (stderr += s));
  try { return await main(args); } finally { o.mock.restore(); e.mock.restore(); }
}
const run = (...args: string[]) => cli([...args, '--port', port]);
const add = async (...args: string[]) => {
  stdout = '';
  assert.equal(await run('add', ...args), 0, stderr);
  return Number(stdout.trim());
};

test('add creates draft, --ready, --depends-on', async () => {
  const a = await add('--title', 'A');
  assert.equal(store.getItem(a).status, 'draft');
  const b = await add('--title', 'B', '--ready', '--depends-on', String(a), '--tier', 'light');
  assert.equal(store.getItem(b).status, 'ready');
  assert.deepEqual(store.getDeps(b).map((d) => d.id), [a]);
  assert.equal(store.getItem(await add('--title', 'R', '--template', 'research')).template, 'research');
});

test('import dry-run, real, repeat', async () => {
  const before = store.listItems().length;
  assert.equal(await run('import', umbrella, '--dry-run'), 0, stderr);
  const lines = stdout.trim().split('\n');
  assert.ok(lines.length > 1 && lines.some((l) => l.startsWith('  ')));
  assert.equal(store.listItems().length, before);
  stdout = '';
  assert.equal(await run('import', umbrella), 0, stderr);
  assert.equal(store.listItems().length - before, lines.length);
  stdout = '';
  assert.equal(await run('import', umbrella), 0);
  assert.equal(stdout.trim(), `created 0, skipped ${lines.length}`);
  assert.equal(await run('import', '/nonexistent/prd'), 1);
});

test('start leaf, container, --all, draft conflict', async () => {
  store.createRepository({ name: 'startrepo', path: '/tmp/startrepo' });
  const leaf = await add('--title', 'L', '--ready', '--repo', 'startrepo');
  assert.equal(await run('start', String(leaf)), 0);
  assert.equal(store.getItem(leaf).status, 'queued');

  const box = await add('--title', 'Box', '--type', 'group', '--ready', '--repo', 'startrepo');
  const sub = await add('--title', 'Sub', '--type', 'group', '--parent', String(box), '--ready');
  const r1 = await add('--title', 'r1', '--parent', String(sub), '--ready');
  const d1 = await add('--title', 'd1', '--parent', String(box));
  stdout = '';
  assert.equal(await run('start', String(box)), 0);
  assert.equal(stdout.trim(), 'queued 1');
  assert.equal(store.getItem(r1).status, 'queued');
  assert.equal(store.getItem(d1).status, 'draft');
  assert.equal(store.getItem(box).status, 'ready');

  stderr = '';
  assert.equal(await run('start', String(d1)), 1);
  assert.equal(stderr.trim(), `conflict: item ${d1} is draft`);

  const r2 = await add('--title', 'r2', '--parent', String(box), '--ready');
  const homeless = await add('--title', 'homeless', '--ready'); // no repository: --all refuses it by name and queues nothing
  stderr = '';
  assert.equal(await run('start', '--all'), 1);
  assert.match(stderr, /has no repository/);
  assert.equal(store.getItem(r2).status, 'ready');
  db.prepare("UPDATE work_items SET repository_id = ? WHERE status = 'ready' AND repository_id IS NULL").run(store.getRepositoryByName('startrepo').id);
  assert.equal(await run('start', '--all'), 0);
  assert.equal(store.getItem(r2).status, 'queued');
  assert.equal(store.listItems({ status: 'ready' }).filter((i) => store.listItems({ parent_id: i.id }).length === 0).length, 0);
  assert.equal(store.getItem(box).status, 'ready');
  assert.equal(store.getItem(sub).status, 'ready');
  assert.equal(store.getItem(homeless).status, 'queued');
  dropRepositories();
});

const openGate = async (title: string, node: string, kind: string, question = 'ok?') => {
  const item = await add('--title', title);
  const r = store.createRun({ item_id: item, template: 'change' });
  return { item, gate: store.openGate({ run_id: r.id, node, kind, question }) };
};

test('forward, back and stop store the decision their gate class maps them to; a second decision conflicts', async () => {
  const review = (await openGate('FB1', 'review', 'failure')).gate;
  assert.equal(await run('back', String(review.id)), 0, stderr);
  assert.equal(stdout.trim(), `gate ${review.id}: Rework (back)`);
  assert.equal(store.getGate(review.id).decision, 'approve');

  const merge = (await openGate('FB2', 'merge_gate', 'merge')).gate;
  assert.equal(await run('forward', String(merge.id), '--note', 'ok'), 0, stderr);
  assert.equal(stdout.trim(), `gate ${merge.id}: Merge (forward)`);
  assert.deepEqual([store.getGate(merge.id).decision, store.getGate(merge.id).note], ['approve', 'ok']);
  assert.equal(await run('forward', String(merge.id)), 1);
  assert.match(stderr, /^conflict:/);

  const changes = (await openGate('FB3', 'merge_gate', 'merge')).gate;
  assert.equal(await run('back', String(changes.id)), 1);
  assert.match(stderr, /needs a note/);
  assert.equal(await run('back', String(changes.id), '--note', 'x'), 0, stderr);
  assert.equal(stdout.trim(), `gate ${changes.id}: Request changes (back)`);
  assert.deepEqual([store.getGate(changes.id).decision, store.getGate(changes.id).note], ['changes', 'x']);

  const stop = (await openGate('FB4', 'merge_gate', 'merge')).gate;
  assert.equal(await run('stop', String(stop.id)), 0, stderr);
  assert.equal(stdout.trim(), `gate ${stop.id}: Cancel item (stop)`);
  assert.equal(store.getGate(stop.id).decision, 'reject');
});

test('a learn gate prints its actions in status and show, and its verbs name the action', async () => {
  const { item, gate } = await openGate('LG', 'learn_gate', 'learn', 'Apply learnings?');
  for (const args of [['status'], ['show', String(item)]]) {
    assert.equal(await run(...args), 0, stderr);
    const lines = stdout.split('\n');
    const after = lines.slice(lines.findIndex((l) => l.includes(`gate #${gate.id} `)) + 1);
    assert.match(after[0], /^    forward  Apply proposals: .*\(note → The route lines/);
    assert.match(after[1], /^    stop  Cancel item: Applies nothing: run cancelled, item back to ready/);
  }
  assert.equal(await run('back', String(gate.id)), 1);
  assert.match(stderr, /^bad_request: back does not apply to a learn gate; available actions: forward \(Apply proposals\), stop \(Cancel item\)/);
  assert.equal(await run('stop', String(gate.id)), 0, stderr);
  assert.equal(stdout.trim(), `gate ${gate.id}: Cancel item (stop)`);
});

test('a direction the gate class lacks exits 1 with the API message listing what it has', async () => {
  const { gate } = await openGate('FB5', 'build', 'failure', `Item #1 has spent $2 (cap $2).`);
  assert.equal(await run('back', String(gate.id)), 1);
  assert.equal(stderr.trim(), 'bad_request: back does not apply to a cost gate; available actions: forward (Keep spending), stop (Cancel item)');
  assert.equal(store.getGate(gate.id).decision, null);
});

test('approve, reject and override are unknown commands', async () => {
  for (const cmd of ['approve', 'reject', 'override']) {
    assert.equal(await run(cmd, '1'), 64);
    assert.match(stderr, new RegExp(`unknown command ${cmd}`));
  }
  assert.equal(await cli(['--help']), 0);
  assert.doesNotMatch(stdout, /approve|reject|override/);
});

test('status and show list each open gate\'s actions with consequences; an ineligible forward says why', async () => {
  const { item, gate: merge } = await openGate('AC1', 'merge_gate', 'merge');
  const review = store.openGate({ run_id: merge.run_id, node: 'review', kind: 'failure', question: 'review?' });
  for (const args of [['status'], ['show', String(item)]]) {
    assert.equal(await run(...args), 0, stderr);
    const lines = stdout.split('\n');
    const at = (id: number) => lines.slice(lines.findIndex((l) => l.includes(`gate #${id} `)) + 1);
    const m = at(merge.id).filter((l) => l.startsWith('    ') && !l.includes('pr:')).slice(0, 3);
    assert.match(m[0], /^    forward  Merge: Squash merge .* \(note → A PR comment, posted before the merge\.\)$/);
    assert.match(m[1], /^    back  Request changes: .*\d+ build\/test attempts? allowed after this\. \(note → .*\)$/);
    assert.match(m[2], /^    stop  Cancel item: .*\(note → /);
    const r = at(review.id).slice(0, 3);
    assert.match(r[0], /^    forward unavailable: override needs a passing latest test/);
    assert.match(r[1], /^    back  Rework: /);
    assert.match(r[2], /^    stop  Cancel item: /);
  }
  stdout = '';
  assert.equal(await run('status', '--json'), 0, stderr);
  const g = JSON.parse(stdout).gates.find((x: { id: number }) => x.id === review.id);
  assert.deepEqual(g.actions.map((a: { direction: string; eligible: boolean }) => [a.direction, a.eligible]), [['forward', false], ['back', true], ['stop', true]]);
  store.decideGate(merge.id, 'approve');
  store.decideGate(review.id, 'reject');
});

test('forward --add-to-repo goes forward on an Accept or human gate with Add to the repository; without it, or on another gate, it is not set (D-193, D-194)', async () => {
  const add = (await openGate('AR1', 'accept_gate', 'accept')).gate;
  assert.equal(await run('forward', String(add.id), '--add-to-repo'), 0, stderr);
  assert.equal(stdout.trim(), `gate ${add.id}: Accept (forward)`);
  assert.deepEqual([store.getGate(add.id).decision, store.getGate(add.id).add_to_repo], ['approve', 1]);
  const human = (await openGate('AH1', 'human_gate', 'human')).gate;
  stdout = '';
  assert.equal(await run('forward', String(human.id), '--add-to-repo'), 0, stderr);
  assert.equal(stdout.trim(), `gate ${human.id}: Collect files (forward)`);
  assert.deepEqual([store.getGate(human.id).decision, store.getGate(human.id).add_to_repo], ['approve', 1]);
  const keep = (await openGate('AR2', 'accept_gate', 'accept')).gate;
  assert.equal(await run('forward', String(keep.id)), 0, stderr);
  assert.equal(store.getGate(keep.id).add_to_repo, 0);
  const merge = (await openGate('AR3', 'merge_gate', 'merge')).gate;
  assert.equal(await run('forward', String(merge.id), '--add-to-repo'), 1);
  assert.match(stderr, /^bad_request: add_to_repo applies only to forward \(Accept or Collect files\) on an Accept or human gate/);
  store.decideGate(merge.id, 'reject');
});

test('forward --branch B or --base on a plan gate names where the children land (D-195); both together is a usage error', async () => {
  const named = (await openGate('PB1', 'plan_gate', 'plan')).gate;
  assert.equal(await run('forward', String(named.id), '--branch', 'feat/x'), 0, stderr);
  assert.equal(stdout.trim(), `gate ${named.id}: Create children (forward)`);
  assert.deepEqual([store.getGate(named.id).decision, store.getGate(named.id).branch], ['approve', 'feat/x']);
  const base = (await openGate('PB2', 'plan_gate', 'plan')).gate;
  assert.equal(await run('forward', String(base.id), '--base'), 0, stderr);
  assert.equal(store.getGate(base.id).branch, '');
  const both = (await openGate('PB3', 'plan_gate', 'plan')).gate;
  assert.equal(await run('forward', String(both.id), '--base', '--branch', 'feat/x'), 64);
  assert.equal(await run('forward', String(both.id), '--branch', 'a..b'), 64);
  assert.equal(store.getGate(both.id).closed_at, null);
  store.decideGate(both.id, 'reject');
});

test('status and show list Accept, Revise and Discard for a research gate (D-179)', async () => {
  const { item, gate } = await openGate('RG1', 'research_gate', 'research');
  for (const args of [['status'], ['show', String(item)]]) {
    assert.equal(await run(...args), 0, stderr);
    const lines = stdout.split('\n');
    const a = lines.slice(lines.findIndex((l) => l.includes(`gate #${gate.id} `)) + 1).filter((l) => l.startsWith('    ')).slice(0, 3);
    assert.match(a[0], /^    forward  Accept: Keeps the run's artifact folder/);
    assert.match(a[1], /^    back  Revise: .*\d+ build\/test attempts? allowed after this\. \(note → Builder and reviewer prompts\.\)$/);
    assert.match(a[2], /^    stop  Discard: /);
  }
  store.decideGate(gate.id, 'reject');
});

test('undep removes a dependency; missing edge exits 1', async () => {
  const a = await add('--title', 'UA');
  const b = await add('--title', 'UB', '--depends-on', String(a));
  assert.deepEqual(store.getDeps(b).map((d) => d.id), [a]);
  assert.equal(await run('undep', String(b), String(a)), 0, stderr);
  assert.equal(stdout.trim(), `removed dep ${b} -> ${a}`);
  assert.deepEqual(store.getDeps(b), []);
  assert.equal(await run('undep', String(b), String(a)), 1);
  assert.match(stderr, /^not_found: dependency/);
});

test('status --json and show --json keys; show 999', async () => {
  assert.equal(await run('status', '--json'), 0, stderr);
  assert.deepEqual(Object.keys(JSON.parse(stdout)).sort(), ['active', 'counts', 'gates', 'repositories', 'waiting']);
  stdout = '';
  assert.equal(await run('show', '1', '--json'), 0, stderr);
  assert.deepEqual(Object.keys(JSON.parse(stdout)).sort(), ['base', 'children', 'dependents', 'deps', 'item', 'outputs', 'runs']);
  assert.equal(await run('status'), 0);
  assert.equal(await run('show', '1'), 0);
  assert.equal(await run('show', '999'), 1);
  assert.match(stderr, /^not_found:/);
});

test('a research run shows build as research and test as document; a change run and the stored names in --json are unchanged', async () => {
  const item = await add('--title', 'RS');
  const r = store.createRun({ item_id: item, template: 'research' });
  store.createNodeRun({ run_id: r.id, node: 'build' });
  store.createNodeRun({ run_id: r.id, node: 'test' });
  assert.equal(await run('show', String(item)), 0, stderr);
  assert.match(stdout, /^  research#1 \w+/m);
  assert.match(stdout, /^  document#1 \w+/m);
  assert.doesNotMatch(stdout, /^  (build|test)#/m);
  assert.equal(await run('show', String(item), '--json'), 0, stderr);
  assert.match(stdout, /"node":"build"/);
  const change = await add('--title', 'CH');
  store.createNodeRun({ run_id: store.createRun({ item_id: change, template: 'change' }).id, node: 'build' });
  assert.equal(await run('show', String(change)), 0, stderr);
  assert.match(stdout, /^  build#1 \w+/m);
});

test('brief prints the item brief; bad id exits 1 or 64', async () => {
  const id = await add('--title', 'briefable', '--body', 'BRIEF BODY');
  assert.equal(await run('brief', String(id)), 0, stderr);
  assert.match(stdout, new RegExp(`^# Brief: #${id} briefable\\n[\\s\\S]*\\nBRIEF BODY\\n\`\`\`\\n$`));
  assert.equal(await run('brief', '999'), 1);
  assert.match(stderr, /^not_found:/);
  assert.equal(await run('brief'), 64);
});

test('unreachable daemon exits 2', async () => {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const free = String((s.address() as AddressInfo).port);
  await new Promise((r) => s.close(r));
  assert.equal(await cli(['status', '--port', free]), 2);
  assert.equal(stderr, 'factory daemon is not running — start it with: factory daemon\n');
});

test('usage errors exit 64; --help exits 0', async () => {
  for (const args of [['bogus'], ['start'], ['add'], ['add', '--title', 'x', '--tier', 'huge'], ['show', 'abc'], ['status', '--nope'], ['start', '1', '--all']]) {
    assert.equal(await run(...args), 64, args.join(' '));
  }
  assert.equal(await cli([]), 64);
  assert.equal(await cli(['--help']), 0);
  assert.match(stdout, /node <factory-checkout>\/factory\/src\/cli\/main\.ts/);
});

test('stdout closed early exits 0 without an unhandled error', async () => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'main.ts'), 'import', umbrella, '--dry-run', '--port', port], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr += d));
  child.stdout.destroy();
  const { promise, resolve } = Promise.withResolvers<number | null>();
  child.once('close', (code) => resolve(code));
  const code = await promise;
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
});

test('project add, projects, add --project; show prints KEY-n', async () => {
  assert.equal(await run('project', 'add', 'CLI', '--name', 'CLI project', '--description', 'd'), 0, stderr);
  assert.equal(stdout.trim(), 'CLI');
  assert.equal(await run('project', 'add', 'CLI', '--name', 'again'), 1);
  assert.match(stderr, /^conflict:/);
  assert.equal(await run('project', 'add', 'cli', '--name', 'x'), 1);
  assert.match(stderr, /^bad_request:/);
  for (const args of [['project', 'add', 'CLX'], ['project', 'CLX', '--name', 'x'], ['project', 'add', '--name', 'x']]) {
    assert.equal(await run(...args), 64, args.join(' '));
  }
  const a = await add('--title', 'PA', '--project', 'CLI');
  const kid = await add('--title', 'PK', '--parent', String(a));
  assert.deepEqual([store.getItem(a).project_seq, store.getItem(kid).project_key, store.getItem(kid).project_seq], [1, 'CLI', 2]);
  assert.equal(await run('add', '--title', 'PX', '--project', 'NOPE'), 1);
  assert.equal(await run('projects'), 0, stderr);
  assert.match(stdout, /^CLI CLI project {2}draft: 2$/m);
  assert.equal(await run('show', String(a)), 0, stderr);
  assert.match(stdout, new RegExp(`^#${a} CLI-1 task PA \\[draft\\]$`, 'm'));
  assert.match(stdout, new RegExp(`^ {2}#${kid} CLI-2 PK \\[draft\\]$`, 'm'));
  store.transitionItem(kid, 'draft', 'active');
  assert.equal(await run('status'), 0, stderr);
  assert.match(stdout, new RegExp(`^ {2}#${kid} CLI-2 PK run -$`, 'm'));
});

test('move: into, between and out of projects; children stay; unknown project refused', async () => {
  await run('project', 'add', 'MVA', '--name', 'a'); await run('project', 'add', 'MVB', '--name', 'b');
  const a = await add('--title', 'MA');
  const kid = await add('--title', 'MK', '--parent', String(a));
  assert.equal(await run('move', String(a), '--project', 'MVA'), 0, stderr);
  assert.match(stdout, new RegExp(`^#${a}: no project -> MVA-1\\n1 children stay in their projects\n$`));
  assert.equal(store.getItem(kid).project_key, null);
  const late = await add('--title', 'ML', '--parent', String(a)); // created after the move: inherits MVA
  assert.equal(store.getItem(late).project_key, 'MVA');
  assert.equal(await run('move', String(a), '--project', 'MVB'), 0, stderr);
  assert.match(stdout, /MVA-1 -> MVB-1 \(MVA-1 is retired/);
  assert.equal(store.getItem(late).project_key, 'MVA');
  assert.equal(await run('move', String(a), '--project', 'MVB'), 0, stderr);
  assert.match(stdout, /already in MVB-1/);
  assert.equal(await run('show', String(a)), 0, stderr);
  assert.match(stdout, new RegExp(`^#${a} MVB-1 `, 'm'));
  assert.equal(await run('move', String(a), '--project', 'NOPE'), 1);
  assert.match(stderr, /^not_found:/);
  assert.equal(store.getItem(a).project_key, 'MVB');
  assert.equal(await run('move', String(a), '--none'), 0, stderr);
  assert.match(stdout, /MVB-1 -> no project/);
  assert.deepEqual([store.getItem(a).project_key, store.getItem(a).project_seq], [null, null]);
  assert.equal(store.getItem(late).project_key, 'MVA');
  assert.equal(await run('move', '99999', '--none'), 1);
  for (const args of [['move', String(a)], ['move', String(a), '--none', '--project', 'MVA'], ['move', '--none']]) assert.equal(await run(...args), 64, args.join(' '));
});

const until = async (cond: () => boolean) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(cond(), `timed out; stdout: ${stdout}`); };
const sigint = () => void process.emit('SIGINT');

test('wait returns 3 at once for an already-open gate in scope', async () => {
  const parent = await add('--title', 'WP');
  const child = await add('--title', 'WC', '--parent', String(parent));
  const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'merge', question: 'ship?', recommendation: 'approve' });
  assert.equal(await run('wait', String(parent)), 3, stderr);
  assert.match(stdout, new RegExp(`^gate #${g.id} merge on #${child}: ship\\?\\n {2}recommendation: approve\\n$`));
});

test('wait returns 3 when a gate opens later on a child created after start', async () => {
  const parent = await add('--title', 'WLP');
  const base = connects;
  const p = run('wait', String(parent), '--timeout', '10');
  await connected(base);
  const child = store.createItem({ title: 'late child', parent_id: parent }).id;
  const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'ok?' });
  assert.equal(await p, 3, stderr);
  assert.match(stdout, new RegExp(`^gate #${g.id} plan on #${child}: ok\\?\\n$`));
});

test('wait returns 0 when the item is done, 5 when cancelled, 4 on timeout', async () => {
  const id = await add('--title', 'WD');
  const base = connects;
  const p = run('wait', String(id), '--timeout', '10');
  await connected(base);
  store.transitionItem(id, 'draft', 'done');
  assert.equal(await p, 0, stderr);
  assert.equal(await run('wait', String(id)), 0);
  const c = await add('--title', 'WX');
  store.transitionItem(c, 'draft', 'cancelled');
  assert.equal(await run('wait', String(c)), 5);
  const t = await add('--title', 'WT');
  assert.equal(await run('wait', String(t), '--timeout', '1'), 4);
  assert.match(stderr, /timed out/);
  assert.equal(await run('wait'), 64);
  assert.equal(await run('wait', '1', '--timeout', 'x'), 64);
});

test('status labels a research node as research; --json keeps the stored node and its keys', async () => {
  const item = await add('--title', 'RST');
  const r = store.createRun({ item_id: item, template: 'research' });
  store.transitionNodeRun(store.createNodeRun({ run_id: r.id, node: 'build' }).id, 'pending', 'running');
  store.transitionItem(item, 'draft', 'active');
  assert.equal(await run('status'), 0, stderr);
  assert.match(stdout.split('\n').find((l) => l.includes(`run ${r.id} `)) ?? '', / node research$/);
  assert.equal(await run('status', '--json'), 0, stderr);
  const a = JSON.parse(stdout).active.find((x: { run_id: number }) => x.run_id === r.id);
  assert.deepEqual(Object.keys(a).sort(), ['id', 'node', 'pr_url', 'project_key', 'project_seq', 'run_id', 'title']);
  assert.equal(a.node, 'build');
});

test('watch labels research nodes, also for a run created before the watch started', async () => {
  const item = await add('--title', 'WR');
  const r = store.createRun({ item_id: item, template: 'research' });
  const base = connects;
  const p = run('watch', String(item));
  await connected(base);
  store.createNodeRun({ run_id: r.id, node: 'build' });
  store.createNodeRun({ run_id: r.id, node: 'test' });
  await until(() => stdout.includes(`run ${r.id} document node.updated`));
  sigint();
  assert.equal(await p, 0, stderr);
  assert.match(stdout, new RegExp(`run ${r.id} research node\\.updated`));
});

test('watch shows the stored node name while a run lookup fails, and keeps streaming', async () => {
  const px = await faultyProxy();
  try {
    const item = await add('--title', 'WF');
    const r = store.createRun({ item_id: item, template: 'research' });
    px.fault.before = (url) => (url.startsWith('/api/runs/') ? 503 : undefined);
    const base = connects;
    const w = cli(['watch', '--port', px.port]);
    await connected(base);
    store.createNodeRun({ run_id: r.id, node: 'build' });
    await until(() => stdout.includes(`run ${r.id} build node.updated`));
    px.fault.before = () => undefined;
    store.createNodeRun({ run_id: r.id, node: 'test' });
    await until(() => stdout.includes(`run ${r.id} document node.updated`));
    sigint();
    assert.equal(await w, 0, stderr);
  } finally { px.close(); }
});

test('watch <id> ignores unrelated items and follows a child created after start', async () => {
  const parent = await add('--title', 'WaP');
  const other = await add('--title', 'WaO');
  const base = connects;
  const p = run('watch', String(parent));
  await connected(base);
  store.transitionItem(other, 'draft', 'ready');
  const child = store.createItem({ title: 'late', parent_id: parent }).id;
  store.transitionItem(child, 'draft', 'ready');
  await until(() => /item\.updated draft -> ready/.test(stdout));
  sigint();
  assert.equal(await p, 0, stderr);
  const lines = stdout.trim().split('\n');
  assert.deepEqual(lines.map((l) => l.split(' ')[1]), [`#${child}`, `#${child}`]);
  assert.match(lines[0], /^\d\d:\d\d:\d\d #\d+ - - item\.created late draft$/);
  assert.match(lines[1], /item\.updated draft -> ready$/);
});

const states = () => [...stdout.matchAll(/\x1b\]7501;state=(\w+):app=factory\x1b\\/g)].map((m) => m[1]);
test('watch --report-status writes herdr state on a terminal, once per change', async () => {
  const parent = await add('--title', 'HP');
  const child = await add('--title', 'HC', '--parent', String(parent));
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    const base = connects;
    const p = run('watch', String(parent), '--report-status');
    await connected(base);
    const r = store.createRun({ item_id: child, template: 't' });
    const g = store.openGate({ run_id: r.id, node: 'n', kind: 'plan', question: 'ok?' });
    await until(() => states().includes('blocked'));
    store.decideGate(g.id, 'approve');
    await until(() => states().includes('working'));
    sigint();
    assert.equal(await p, 0, stderr);
    assert.deepEqual(states(), ['idle', 'blocked', 'working']);
  } finally {
    Object.defineProperty(process.stdout, 'isTTY', tty ?? { value: undefined, configurable: true });
  }
});

test('watch --report-status writes no herdr bytes to a pipe', async () => {
  const parent = await add('--title', 'HPP');
  const child = await add('--title', 'HPC', '--parent', String(parent));
  const base = connects;
  const p = run('watch', String(parent), '--report-status');
  await connected(base);
  const r = store.createRun({ item_id: child, template: 't' });
  store.openGate({ run_id: r.id, node: 'n', kind: 'plan', question: 'ok?' });
  await until(() => /gate\.opened/.test(stdout));
  sigint();
  assert.equal(await p, 0, stderr);
  assert.equal(stdout.includes('\x1b]7501'), false);
});

test('watch --report-status sees a watched open gate past the 100 open gates of other items', async () => {
  const parent = await add('--title', 'HCP');
  const child = await add('--title', 'HCC', '--parent', String(parent));
  const other = await add('--title', 'HCO');
  const o = store.createRun({ item_id: other, template: 't' });
  const unrelated = Array.from({ length: 100 }, (_, i) => store.openGate({ run_id: o.id, node: 'n', kind: 'plan', question: `u${i}` }));
  const r = store.createRun({ item_id: child, template: 't' });
  const g = store.openGate({ run_id: r.id, node: 'n', kind: 'plan', question: 'ok?' });
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    const p = run('watch', String(parent), '--report-status');
    await until(() => states().includes('blocked'));
    sigint();
    assert.equal(await p, 0, stderr);
    assert.deepEqual(states(), ['blocked']);
  } finally {
    for (const u of [...unrelated, g]) store.decideGate(u.id, 'approve');
    Object.defineProperty(process.stdout, 'isTTY', tty ?? { value: undefined, configurable: true });
  }
});

test('watch <id> --report-status keeps a red main while health reports none, and clears on main.green even then', async () => {
  const parent = await add('--title', 'HMP');
  // a second daemon view over the same store; its health reports no main (D-175 moved it per repository), so the persisted transitions decide
  const served = { root: os.tmpdir(), mainDir: os.tmpdir(), config: DEFAULT_CONFIG };
  const repos = { ...oneRepository(store, served), repositories: () => [{ name: 'hm', path: '/tmp/hm', main: null, branches: [] }] }; // registered, not yet checked
  const px = createApiServer({ store, bus, uiDir: os.tmpdir(), maxParallel: 1, config: DEFAULT_CONFIG, stateDir: os.tmpdir(), repos: () => repos });
  await new Promise<void>((r) => px.listen(0, '127.0.0.1', r));
  const pp = String((px.address() as AddressInfo).port);
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    const p = cli(['watch', String(parent), '--report-status', '--port', pp]);
    await until(() => states().includes('idle'));
    store.recordEvent('main.red', { repository: 'hm', sha: 'r' });
    await until(() => states().includes('error'));
    store.createItem({ title: 'HMC1', parent_id: parent });
    await until(() => stdout.includes('HMC1'));
    store.createItem({ title: 'HMC2', parent_id: parent }); // handled after HMC1's refresh, so its line means HMC1 was refreshed
    await until(() => stdout.includes('HMC2'));
    assert.deepEqual(states(), ['idle', 'error']);
    store.recordEvent('main.green', { repository: 'hm', sha: 'g' }); // health still answers `main: null`: the persisted transition decides
    await until(() => states().length === 3);
    sigint();
    assert.equal(await p, 0, stderr);
    assert.deepEqual(states(), ['idle', 'error', 'idle']);
  } finally {
    px.closeAllConnections();
    px.close();
    Object.defineProperty(process.stdout, 'isTTY', tty ?? { value: undefined, configurable: true });
  }
});

/** A daemon view over the shared store whose health reports `main` for the repositories `sa` (red, with a green feature branch) and `sb` (not yet checked). */
async function healthDaemon() {
  const served = { root: os.tmpdir(), mainDir: os.tmpdir(), config: DEFAULT_CONFIG };
  const repositories = () => [
    { name: 'sa', path: '/tmp/sa', main: { sha: 'abc1234def', status: 'red' as const, checked_at: '' }, branches: [{ branch: 'feature/1-x', sha: 'f', status: 'green' as const, checked_at: '' }] },
    { name: 'sb', path: '/tmp/sb', main: null, branches: [], error: 'config\nbroken' },
  ];
  const px = createApiServer({ store, bus, uiDir: os.tmpdir(), maxParallel: 1, config: DEFAULT_CONFIG, stateDir: os.tmpdir(), repos: () => ({ ...oneRepository(store, served), repositories }) });
  await new Promise<void>((r) => px.listen(0, '127.0.0.1', r));
  return { px, pp: String((px.address() as AddressInfo).port) };
}

test('status prints a main line per repository; --repo keeps that repository\'s items, gates and health, and an unknown one is an error', async () => {
  store.createRepository({ name: 'sa', path: '/tmp/sa' });
  store.createRepository({ name: 'sb', path: '/tmp/sb' });
  const { px, pp } = await healthDaemon();
  try {
    const a = await add('--title', 'SAI', '--repo', 'sa');
    const b = await add('--title', 'SBI', '--repo', 'sb');
    const ga = store.openGate({ run_id: store.createRun({ item_id: a, template: 'change' }).id, node: 'n', kind: 'plan', question: 'qa?' });
    const gb = store.openGate({ run_id: store.createRun({ item_id: b, template: 'change' }).id, node: 'n', kind: 'plan', question: 'qb?' });
    assert.equal(await cli(['status', '--port', pp]), 0, stderr);
    assert.match(stdout, /^sa main: red\nsa feature\/1-x: green\nsb main: unchecked \(down: config\\nbroken\)\n/);
    assert.match(stdout, /qa\?/); assert.match(stdout, /qb\?/);
    assert.equal(await cli(['status', '--repo', 'sb', '--port', pp]), 0, stderr);
    assert.match(stdout, /^sb main: unchecked/); assert.doesNotMatch(stdout, /sa main/);
    assert.match(stdout, /qb\?/); assert.doesNotMatch(stdout, /qa\?/);
    assert.equal(await cli(['status', '--repo', 'sa', '--json', '--port', pp]), 0, stderr);
    const j = JSON.parse(stdout);
    assert.deepEqual(j.repositories.map((r: { name: string }) => r.name), ['sa']);
    assert.deepEqual(j.gates.map((g: { id: number }) => g.id), [ga.id]);
    assert.equal(await cli(['status', '--repo', 'nope', '--port', pp]), 1);
    assert.match(stderr, /^not_found: no repository named nope/);
    store.decideGate(ga.id, 'approve'); store.decideGate(gb.id, 'approve');
  } finally { px.closeAllConnections(); px.close(); dropRepositories(); }
});

test('watch --repo shows the events of that repository\'s items, and its main events only', async () => {
  store.createRepository({ name: 'wa', path: '/tmp/wa' });
  store.createRepository({ name: 'wb', path: '/tmp/wb' });
  try {
    stderr = '';
    assert.equal(await run('watch', '--repo', 'nope'), 1);
    assert.match(stderr, /^not_found: no repository named nope/);
    const moved = await add('--title', 'moved', '--repo', 'wb');
    const base = connects;
    const p = run('watch', '--repo', 'wa', '--json');
    await connected(base);
    const inA = store.createItem({ title: 'in a', repository_id: store.getRepositoryByName('wa').id }).id; // (`add` would reset the captured stdout)
    store.createItem({ title: 'in b', repository_id: store.getRepositoryByName('wb').id });
    store.recordEvent('main.red', { repository: 'wb', sha: 'b' });
    store.recordEvent('main.red', { repository: 'wa', sha: 'a' });
    store.updateItem(moved, { repository_id: store.getRepositoryByName('wa').id }); // an item that changes repository enters the view from then on
    store.updateItem(moved, { title: 'moved now' });
    await until(() => stdout.includes('moved now'));
    sigint();
    assert.equal(await p, 0, stderr);
    const seen = stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(seen.map((e) => [e.type, e.item_id, e.data.repository ?? e.data.title ?? 'repository_id']), [
      ['item.created', inA, 'wa'], ['main.red', null, 'wa'], ['item.updated', moved, 'repository_id'], ['item.updated', moved, 'moved now'],
    ]);
  } finally { dropRepositories(); }
});

test('watch <id> --repo keeps that repository\'s main events beside the id scope', async () => {
  store.createRepository({ name: 'wa', path: '/tmp/wa' });
  store.createRepository({ name: 'wb', path: '/tmp/wb' });
  try {
    const parent = store.createItem({ title: 'scoped', repository_id: store.getRepositoryByName('wa').id }).id;
    const base = connects;
    const p = run('watch', String(parent), '--repo', 'wa', '--json');
    await connected(base);
    store.recordEvent('main.red', { repository: 'wb', sha: 'b' });
    store.recordEvent('main.red', { repository: 'wa', sha: 'a' });
    store.createItem({ title: 'scoped child', parent_id: parent });
    await until(() => stdout.includes('scoped child'));
    sigint();
    assert.equal(await p, 0, stderr);
    assert.deepEqual(stdout.trim().split('\n').map((l) => { const e = JSON.parse(l); return [e.type, e.data.repository]; }), [['main.red', 'wa'], ['item.created', 'wa']]);
  } finally { dropRepositories(); }
});

test('status and watch without --port use the user config\'s port from either repository checkout and from outside any', async () => {
  const real = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  const checkout = () => { const d = real('factory-cli-co-'); execFileSync('git', ['init', '-q', d]); return d; };
  const [a, b, outside] = [checkout(), checkout(), real('factory-cli-out-')];
  store.createRepository({ name: 'ca', path: a });
  store.createRepository({ name: 'cb', path: b });
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-xdg-'));
  fs.mkdirSync(path.join(cfg, 'corgeek.net/software-factory'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'corgeek.net/software-factory/config.json'), JSON.stringify({ port: Number(port) }));
  const saved = { xdg: process.env.XDG_CONFIG_HOME, cwd: process.cwd() };
  process.env.XDG_CONFIG_HOME = cfg;
  try {
    for (const dir of [a, b, outside]) {
      process.chdir(dir);
      assert.equal(await cli(['status']), 0, stderr);
      assert.match(stdout, /^ca main: unchecked\ncb main: unchecked\n/);
      assert.equal(await cli(['status', '--repo', 'cb']), 0, stderr);
      assert.match(stdout, /^cb main: unchecked\n/);
      const base = connects;
      const p = cli(['watch', '--repo', 'ca']);
      await connected(base);
      sigint();
      assert.equal(await p, 0, stderr);
    }
  } finally {
    process.chdir(saved.cwd);
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.xdg;
    dropRepositories();
  }
});

test('watch resumes after a dropped connection without duplicate or missing seqs', async () => {
  const start = await latestSeq(createClient(Number(port)));
  const base = connects;
  const p = run('watch', '--json');
  await connected(base);
  const seqs = () => stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).seq as number);
  store.createItem({ title: 'r1' });
  await until(() => seqs().length >= 1);
  server.closeAllConnections();
  store.createItem({ title: 'r2' });
  store.createItem({ title: 'r3' });
  await until(() => seqs().length >= 3);
  store.createItem({ title: 'r4' });
  await until(() => seqs().length >= 4);
  sigint();
  assert.equal(await p, 0, stderr);
  assert.ok(connects >= base + 2, 'the stream reconnected');
  const emitted = store.listEvents({ after: start }).map((e) => e.seq);
  assert.equal(emitted.length, 4);
  assert.deepEqual(seqs(), emitted);
});

test('wait returns 0 or 5 when a descendant finishes while the root stays active, and 3 wins over a finished item', async () => {
  const root = await add('--title', 'DR');
  const a = await add('--title', 'DA', '--parent', String(root));
  const b = await add('--title', 'DB', '--parent', String(root));
  const p = run('wait', String(root), '--timeout', '10');
  await new Promise((r) => setTimeout(r, 200));
  store.transitionItem(a, 'draft', 'cancelled');
  assert.equal(await p, 5, stderr);
  assert.match(stdout, new RegExp(`^#${a} cancelled\n$`));
  store.transitionItem(b, 'draft', 'done');
  assert.equal(await run('wait', String(root)), 5); // the snapshot sees a descendant already finished
  const g = store.openGate({ run_id: store.createRun({ item_id: b, template: 't' }).id, node: 'n', kind: 'merge', question: 'late?' });
  assert.equal(await run('wait', String(root)), 3);
  assert.match(stdout, new RegExp(`^gate #${g.id} merge on #${b}: late\\?\n$`));
});

test('wait finds an old open gate in scope past the 100-gate cap of /api/gates', async () => {
  const root = await add('--title', 'CapR');
  const g = store.openGate({ run_id: store.createRun({ item_id: root, template: 't' }).id, node: 'n', kind: 'plan', question: 'old?' });
  const other = await add('--title', 'CapO');
  const oRun = store.createRun({ item_id: other, template: 't' }).id;
  for (let i = 0; i < 100; i++) store.openGate({ run_id: oRun, node: 'n', kind: 'plan', question: `u${i}` });
  assert.equal(await run('wait', String(root)), 3, stderr);
  assert.match(stdout, new RegExp(`^gate #${g.id} plan on #${root}: old\\?\n$`));
});

test('wait and watch place a grandchild whose parent is created after it in one batch', async () => {
  const root = await add('--title', 'BR');
  const w = run('watch', String(root), '--json');
  const p = run('wait', String(root), '--timeout', '10');
  await new Promise((r) => setTimeout(r, 200));
  const res = store.createItemsBatch([{ ref: 'g', parent_ref: 'c', title: 'grand' }, { ref: 'c', title: 'child' }], root);
  const grand = res.ids.g;
  store.openGate({ run_id: store.createRun({ item_id: grand, template: 't' }).id, node: 'n', kind: 'plan', question: 'deep?' });
  assert.equal(await p, 3);
  assert.match(stdout, new RegExp(`on #${grand}: deep\\?`));
  await until(() => stdout.split('\n').filter((l) => l.includes('"item.created"')).length >= 2);
  sigint();
  assert.equal(await w, 0);
  assert.deepEqual(stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).filter((e) => e.type === 'item.created').map((e) => e.item_id), [grand, res.ids.c]);
});

test('watch prints one physical line per event; wait rejects a timeout that overflows a timer', async () => {
  const root = await add('--title', 'NL');
  const w = run('watch', String(root));
  await new Promise((r) => setTimeout(r, 200));
  store.createItem({ title: 'x\ny\u001b[31m', parent_id: root });
  await until(() => stdout.includes('item.created'));
  sigint();
  assert.equal(await w, 0);
  assert.equal(stdout.trim().split('\n').length, 1);
  assert.match(stdout, /x\\ny\\u001b\[31m/);
  assert.equal(await run('wait', String(root), '--timeout', '2147484'), 64);
});

test('a permanent SSE HTTP error is an API error (exit 1), not a retry loop', async () => {
  const s = http.createServer((req, res) => {
    res.statusCode = req.url!.startsWith('/api/events') ? 200 : 404;
    res.setHeader('content-type', 'application/json');
    res.end(req.url!.startsWith('/api/events') ? '[]' : '{"error":{"code":"not_found","message":"no"}}');
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = String((s.address() as AddressInfo).port);
  try {
    assert.equal(await cli(['watch', '--port', p]), 1);
    assert.equal(await cli(['wait', '1', '--timeout', '5', '--port', p]), 1);
  } finally { s.close(); }
});

/**
 * Forwards to the test daemon and kills the next `fail` connections whose path starts with `prefix`: before any response, or
 * (`partial`) after a 200 header and half a JSON body. `before` runs on every request ahead of forwarding it.
 */
async function faultyProxy() {
  const fault = { prefix: '', fail: 0, hits: 0, partial: false, cut: 0, delay: 0, before: (_url: string): number | void => {} };
  // `holdAfter`: once an SSE frame matches it is sent, every later frame waits for `release()`.
  const hold: { re?: RegExp; held?: string[]; res?: http.ServerResponse } = {};
  const release = () => { hold.re = undefined; for (const b of hold.held ?? []) hold.res?.write(b); hold.held = undefined; };
  const px = http.createServer(async (req, res) => {
    if (fault.delay && req.url!.startsWith('/api/items/')) await new Promise((r) => setTimeout(r, fault.delay)); // slow item lookups
    const status = fault.before(req.url!);
    if (status) { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{"error":{"code":"unavailable","message":"no"}}'); return; }
    if (fault.fail > 0 && req.url!.startsWith(fault.prefix)) {
      fault.fail--; fault.hits++;
      if (!fault.partial) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"item', () => req.socket.destroy());
      return;
    }
    // `agent: false`: a new upstream connection per request. A test that blocks the event loop for longer than the daemon's keep-alive
    // timeout (5 s; a slow CI runner creating thousands of items) would otherwise reuse a socket the daemon has closed and see a reset.
    const up = http.request({ host: '127.0.0.1', port: Number(port), path: req.url, method: req.method, headers: req.headers, agent: false }, (r) => {
      if (fault.cut > 0 && req.method === 'PATCH') { // the daemon applied it; the client gets a 200 and half a body
        fault.cut--; r.resume();
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
        res.write('{"item', () => req.socket.destroy());
        return;
      }
      res.writeHead(r.statusCode!, r.headers);
      if (!hold.re || !req.url!.startsWith('/events')) return void r.pipe(res);
      hold.res = res; hold.held = undefined;
      let buf = '';
      r.on('data', (c: Buffer) => {
        const blocks = (buf += c).split('\n\n');
        buf = blocks.pop()!;
        for (const b of blocks) {
          if (hold.held) hold.held.push(b + '\n\n');
          else { res.write(b + '\n\n'); if (hold.re?.test(b)) hold.held = []; }
        }
      });
    });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  await new Promise<void>((r) => px.listen(0, '127.0.0.1', r));
  return { fault, port: String((px.address() as AddressInfo).port), hold, release, close: () => { px.closeAllConnections(); px.close(); } };
}

test('watch and wait survive a dropped connection during an in-stream item or run lookup', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'FR');
    const w = cli(['watch', String(root), '--json', '--port', px.port]);
    const p = cli(['wait', String(root), '--timeout', '20', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.prefix = '/api/items/'; px.fault.fail = 2; // the ancestry lookup of the grandchild's parent, which is created after it, in both commands
    const child = store.createItemsBatch([{ ref: 'g', parent_ref: 'c', title: 'fc' }, { ref: 'c', title: 'fcc' }], root).ids.g;
    await until(() => px.fault.hits >= 2);
    store.createItem({ title: 'fc2', parent_id: root });
    px.fault.prefix = '/api/runs/'; px.fault.fail = 1;
    const run = store.createRun({ item_id: child, template: 't' });
    const g = store.openGate({ run_id: run.id, node: 'n', kind: 'plan', question: 'drop?' });
    assert.equal(await p, 3);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${child}: drop\\?`));
    assert.equal(px.fault.hits, 3);
    await until(() => stdout.includes('"fc2"'));
    sigint();
    assert.equal(await w, 0);
    const types = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).map((e) => `${e.type}:${e.item_id}`);
    assert.ok(types.includes(`item.created:${child}`)); // the grandchild's creation (its parent lookup failed, so it is deferred and may come out after later events) is not lost
    assert.equal(new Set(types).size, types.length);
  } finally { px.close(); }
});

test('an unrelated parent cycle does not trap watch or wait', async () => {
  const root = await add('--title', 'CyR');
  const w = run('watch', String(root));
  const p = run('wait', String(root), '--timeout', '10');
  await new Promise((r) => setTimeout(r, 200));
  store.createItemsBatch([{ ref: 'a', parent_ref: 'b', title: 'cyA' }, { ref: 'b', parent_ref: 'a', title: 'cyB' }, { ref: 's', parent_ref: 's', title: 'cyS' }]);
  const child = store.createItem({ title: 'after cycle', parent_id: root }).id;
  store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'cycle?' });
  assert.equal(await p, 3, stderr);
  sigint();
  assert.equal(await w, 0);
  assert.ok(stdout.includes('after cycle') && !stdout.includes('cyA') && !stdout.includes('cyS'));
});

test('wait returns 3 when a gate opened on the root between snapshot reads while a child finished', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'RaceR');
    const child = await add('--title', 'RaceC', '--parent', String(root));
    let fired = false;
    px.fault.before = (url) => { // after the root snapshot (no runs yet), before the child's
      if (fired || url !== `/api/items/${child}`) return;
      fired = true;
      store.openGate({ run_id: store.createRun({ item_id: root, template: 't' }).id, node: 'n', kind: 'merge', question: 'race?' });
      store.transitionItem(child, 'draft', 'done');
    };
    assert.equal(await cli(['wait', String(root), '--timeout', '10', '--port', px.port]), 3, stderr);
    assert.ok(fired);
    assert.match(stdout, new RegExp(`^gate #\\d+ merge on #${root}: race\\?\n$`));
  } finally { px.close(); }
});

test('wait returns 3 when a gate opens on one run and another run\'s gate closes between the run reads', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'RunRaceR');
    const child = await add('--title', 'RunRaceC', '--parent', String(root));
    const a = store.createRun({ item_id: root, template: 't' });
    const b = store.createRun({ item_id: child, template: 't' });
    const old = store.openGate({ run_id: b.id, node: 'n', kind: 'plan', question: 'old?' });
    store.transitionItem(child, 'draft', 'done');
    let fired = false;
    px.fault.before = (url) => { // run A was read with no gate; B is about to be read
      if (fired || url !== `/api/runs/${b.id}`) return;
      fired = true;
      store.openGate({ run_id: a.id, node: 'n', kind: 'merge', question: 'new?' });
      store.decideGate(old.id, 'approve');
    };
    assert.equal(await cli(['wait', String(root), '--timeout', '10', '--port', px.port]), 3, stderr);
    assert.ok(fired);
    assert.match(stdout, new RegExp(`^gate #\\d+ merge on #${root}: new\\?\n$`));
  } finally { px.close(); }
});

test('a dropped connection or truncated body is exit 2 at startup and a retry in-stream', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'TrR');
    for (const partial of [false, true]) {
      px.fault.partial = partial; px.fault.prefix = '/api/events'; px.fault.fail = 1;
      assert.equal(await cli(['wait', String(root), '--timeout', '5', '--port', px.port]), 2);
      assert.match(stderr, /not running/);
    }
    px.fault.partial = true; px.fault.fail = 0;
    const p = cli(['wait', String(root), '--timeout', '20', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.prefix = '/api/items/'; px.fault.fail = 2; // the child's ancestry lookup answers a header and half a body
    const child = store.createItem({ title: 'trunc', parent_id: root }).id;
    await until(() => px.fault.hits >= 2);
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'cut?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${child}: cut\\?`));
  } finally { px.close(); }
});

test('a mutation whose response body is cut after HTTP 200 still reports success', async () => {
  const px = await faultyProxy();
  try {
    px.fault.partial = true; px.fault.prefix = '/api/items/'; px.fault.fail = 1;
    assert.equal(await cli(['undep', '1', '2', '--port', px.port]), 0, stderr);
    assert.match(stdout, /removed dep 1 -> 2/);
    assert.equal(px.fault.hits, 1);
  } finally { px.close(); }
});

test('move whose response body is cut after HTTP 200 still succeeds, reading the label back or saying it could not', async () => {
  await run('project', 'add', 'MVC', '--name', 'c');
  const a = await add('--title', 'MC');
  const px = await faultyProxy();
  try {
    for (const [getsCut, expected] of [[0, /^#\d+: no project -> MVC-1\n$/], [1, /moved; the new label could not be read/]] as const) {
      px.fault.cut = 1;
      // the read-back is the first GET after the PATCH: cut it too in the second round
      px.fault.before = (url) => { if (getsCut && px.fault.cut === 0 && url === `/api/items/${a}`) { px.fault.partial = true; px.fault.prefix = '/api/items/'; px.fault.fail = 1; px.fault.before = () => {}; } };
      assert.equal(await cli(['move', String(a), '--project', 'MVC', '--port', px.port]), 0, stderr);
      assert.match(stdout, expected);
      assert.equal(store.getItem(a).project_key, 'MVC');
      await run('move', String(a), '--none');
    }
  } finally { px.close(); }
});

test('wait returns 3 when the terminal event of a child precedes the root gate opened in the same transaction', async () => {
  const root = await add('--title', 'TxR');
  const child = await add('--title', 'TxC', '--parent', String(root));
  const rootRun = store.createRun({ item_id: root, template: 't' }).id;
  const p = run('wait', String(root), '--timeout', '10');
  await new Promise((r) => setTimeout(r, 200));
  const g = store.atomic(() => { store.transitionItem(child, 'draft', 'done'); return store.openGate({ run_id: rootRun, node: 'n', kind: 'merge', question: 'same txn?' }); });
  assert.equal(await p, 3, stderr);
  assert.match(stdout, new RegExp(`^gate #${g.id} merge on #${root}: same txn\\?\n$`));
});

test('wait returns 3 when one transaction finishes a child, creates the root run and opens its gate', async () => {
  const root = await add('--title', 'Tx2R');
  const child = await add('--title', 'Tx2C', '--parent', String(root));
  const p = run('wait', String(root), '--timeout', '10');
  await new Promise((r) => setTimeout(r, 200));
  const g = store.atomic(() => {
    store.transitionItem(child, 'draft', 'done');
    return store.openGate({ run_id: store.createRun({ item_id: root, template: 't' }).id, node: 'n', kind: 'merge', question: 'new run?' });
  });
  assert.equal(await p, 3, stderr);
  assert.match(stdout, new RegExp(`^gate #${g.id} merge on #${root}: new run\\?\n$`));
});

test('wait returns 3 when a child finishes and a new child opens a gate in one transaction, with the later frames held back', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'NcR');
    const a = await add('--title', 'NcA', '--parent', String(root));
    px.hold.re = /event: item\.updated/; // the terminal frame arrives; the creation of the new child and its gate do not
    const base = connects;
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await connected(base);
    const { b, g } = store.atomic(() => {
      store.transitionItem(a, 'draft', 'done');
      const b = store.createItem({ title: 'NcB', parent_id: root }).id;
      return { b, g: store.openGate({ run_id: store.createRun({ item_id: b, template: 't' }).id, node: 'n', kind: 'merge', question: 'new child?' }) };
    });
    try { assert.equal(await p, 3, stderr); } finally { px.release(); }
    assert.match(stdout, new RegExp(`^gate #${g.id} merge on #${b}: new child\\?\n$`));
  } finally { px.close(); }
});

test('wait prints and returns the gate when another read fails permanently while the stream unwinds', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'PfR');
    const child = await add('--title', 'PfC', '--parent', String(root));
    let gr = 0, reads = 0;
    px.fault.before = (url) => (url === `/api/runs/${gr}` && ++reads > 1 ? 404 : undefined); // the first read of the run answers, the next fails
    const base = connects;
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await connected(base);
    const g = store.atomic(() => {
      store.transitionItem(child, 'draft', 'done');
      gr = store.createRun({ item_id: child, template: 't' }).id;
      return store.openGate({ run_id: gr, node: 'n', kind: 'plan', question: 'both?' });
    });
    assert.equal(await p, 3, stderr);
    assert.equal(stdout, `gate #${g.id} plan on #${child}: both?\n`);
  } finally { px.close(); }
});

test('an out-of-range --port is a usage error, not an unreachable daemon', async () => {
  assert.equal(await cli(['status', '--port', '99999']), 64);
  assert.match(stderr, /--port must be at most 65535/);
});

test('wait returns 3 when startup replay sees a closed gate and a newer open gate on the same run', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'ClR');
    const child = await add('--title', 'ClC', '--parent', String(root));
    let fired = false;
    let g2 = 0;
    px.fault.before = (url) => { // after the root snapshot, before the child's
      if (fired || url !== `/api/items/${child}`) return;
      fired = true;
      const r = store.createRun({ item_id: root, template: 't' }).id;
      const g1 = store.openGate({ run_id: r, node: 'n', kind: 'plan', question: 'first?' });
      store.decideGate(g1.id, 'approve');
      g2 = store.openGate({ run_id: r, node: 'n', kind: 'merge', question: 'second?' }).id;
      store.transitionItem(child, 'draft', 'done');
    };
    assert.equal(await cli(['wait', String(root), '--timeout', '10', '--port', px.port]), 3, stderr);
    assert.match(stdout, new RegExp(`^gate #${g2} merge on #${root}: second\\?\n$`));
  } finally { px.close(); }
});

test('wait reports a gate that was open at start although replaying an unrelated item\'s event cannot resolve it', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'StR');
    const other = await add('--title', 'StO');
    const g = store.openGate({ run_id: store.createRun({ item_id: root, template: 't' }).id, node: 'n', kind: 'plan', question: 'stalled?' });
    let fired = false;
    px.fault.before = (url) => {
      if (!fired && url === `/api/items/${root}`) { fired = true; store.transitionItem(other, 'draft', 'ready'); } // an event after the start seq
      if (fired && url === `/api/items/${other}`) return 503;
    };
    assert.equal(await cli(['wait', String(root), '--timeout', '10', '--port', px.port]), 3, stderr);
    assert.match(stdout, new RegExp(`^gate #${g.id} plan on #${root}: stalled\\?\n$`));
  } finally { px.close(); }
});

test('an unrelated root created after start needs no lookup, even while lookups of it fail', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'UrR');
    const w = cli(['watch', String(root), '--json', '--port', px.port]);
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    const other = store.createItem({ title: 'stranger' }).id;
    px.fault.before = (url) => (url === `/api/items/${other}` ? 503 : undefined);
    const child = store.createItem({ title: 'kid', parent_id: root }).id;
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'unrelated?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${child}: unrelated\\?`));
    await until(() => stdout.includes('"gate.opened"'));
    sigint();
    assert.equal(await w, 0);
    const created = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).filter((e) => e.type === 'item.created').map((e) => e.item_id);
    assert.deepEqual(created, [child]);
  } finally { px.close(); }
});

test('wait re-reads the gates on every pass: a gate opening during the final pass is not missed', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'FpR');
    const child = await add('--title', 'FpC', '--parent', String(root));
    const a = store.createRun({ item_id: root, template: 't' });
    const b = store.createRun({ item_id: child, template: 't' });
    store.transitionItem(child, 'draft', 'done');
    let hits = 0;
    let want = 0;
    px.fault.before = (url) => { // run A is read first; each read of B is followed by a gate opening on A
      if (url !== `/api/runs/${b.id}`) return;
      hits++;
      if (hits === 1) store.decideGate(store.openGate({ run_id: a.id, node: 'n', kind: 'plan', question: 'g1?' }).id, 'approve');
      if (hits === 2) want = store.openGate({ run_id: a.id, node: 'n', kind: 'merge', question: 'g2?' }).id;
    };
    assert.equal(await cli(['wait', String(root), '--timeout', '10', '--port', px.port]), 3, stderr);
    assert.ok(want && hits === 2, `hits ${hits}`);
    assert.match(stdout, new RegExp(`^gate #${want} merge on #${root}: g2\\?\n$`));
  } finally { px.close(); }
});

test('unrelated writes do not keep wait from reporting a gate or a finished item', async () => {
  const root = await add('--title', 'NoiseR');
  const child = await add('--title', 'NoiseC', '--parent', String(root));
  const noise = setInterval(() => { store.createItem({ title: 'noise' }); }, 2);
  try {
    const p = run('wait', String(root), '--timeout', '10');
    await new Promise((r) => setTimeout(r, 200));
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'noisy?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`^gate #${g.id} plan on #${child}: noisy\\?\n$`));
    const d = await add('--title', 'NoiseD');
    const p2 = run('wait', String(d), '--timeout', '10');
    await new Promise((r) => setTimeout(r, 200));
    store.transitionItem(d, 'draft', 'done');
    assert.equal(await p2, 0, stderr);
  } finally { clearInterval(noise); }
});

test('wait reports an in-scope gate from the run it names, without replaying the event log', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'ImR');
    const child = await add('--title', 'ImC', '--parent', String(root));
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.before = (url) => (url.startsWith('/api/events') ? 503 : undefined); // any replay now fails
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'now?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`^gate #${g.id} plan on #${child}: now\\?\n$`));
  } finally { px.close(); }
});

test('an update of an unrelated existing item needs no lookup, even while lookups of it fail', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'UuR');
    const other = await add('--title', 'UuO');
    px.fault.before = (url) => (url === `/api/items/${other}` ? 503 : undefined);
    const w = cli(['watch', String(root), '--json', '--port', px.port]);
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    store.transitionItem(other, 'draft', 'ready');
    const child = store.createItem({ title: 'uukid', parent_id: root }).id;
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'skip?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${child}: skip\\?`));
    await until(() => stdout.includes('"gate.opened"'));
    sigint();
    assert.equal(await w, 0);
  } finally { px.close(); }
});

test('wait reports a gate that opens on the root after a child finished and thousands of unrelated events', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'WmR');
    const child = await add('--title', 'WmC', '--parent', String(root));
    let fired = false;
    px.fault.before = (url) => { // the root snapshot (no runs) is read; the child's is about to be
      if (fired || url !== `/api/items/${child}`) return;
      fired = true;
      store.transitionItem(child, 'draft', 'done');
      for (let i = 0; i < 5100; i++) store.createItem({ title: 'noise' });
      store.openGate({ run_id: store.createRun({ item_id: root, template: 't' }).id, node: 'n', kind: 'merge', question: 'late?' });
    };
    assert.equal(await cli(['wait', String(root), '--timeout', '30', '--port', px.port]), 3, stderr);
    assert.match(stdout, new RegExp(`^gate #\\d+ merge on #${root}: late\\?\n$`));
  } finally { px.close(); }
});

test('latestSeq finds the head with single-event probes; wait replays in small pages', async () => {
  const api = createClient(Number(port));
  for (const n of [0, 1, 2, 3, 7]) {
    for (let i = 0; i < n; i++) store.createItem({ title: 'head' });
    const all = store.listEvents({ limit: 1_000_000 });
    assert.equal(await latestSeq(api), all[all.length - 1].seq);
  }
  const px = await faultyProxy();
  try {
    const d = await add('--title', 'Probe');
    store.transitionItem(d, 'draft', 'done');
    const urls: string[] = [];
    px.fault.before = (url) => { if (url.startsWith('/api/events?')) urls.push(url); };
    assert.equal(await cli(['wait', String(d), '--timeout', '10', '--port', px.port]), 0, stderr);
    assert.ok(urls.length > 0 && urls.every((u) => Number(/limit=(\d+)/.exec(u)![1]) <= 50), urls.join(' '));
  } finally { px.close(); }
});

test('latestSeq bisects sparse sequences past 2^31 without a negative probe', async () => {
  const seqs = [5, 2 ** 30 + 3, 2 ** 31 + 11, 2 ** 32 + 1, 2 ** 32 + 9];
  const api = { get: async (p: string) => {
    const after = Number(/after=(\d+)/.exec(p)![1]);
    assert.ok(after >= 0, p);
    return seqs.filter((s) => s > after).slice(0, 1).map((seq) => ({ seq }));
  } } as unknown as Client;
  assert.equal(await latestSeq(api), 2 ** 32 + 9);
});

test('wait reports an open gate on the root although a later descendant request fails', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'EaR');
    const child = await add('--title', 'EaC', '--parent', String(root));
    const g = store.openGate({ run_id: store.createRun({ item_id: root, template: 't' }).id, node: 'n', kind: 'plan', question: 'first?' });
    px.fault.before = (url) => (url === `/api/items/${child}` ? 503 : undefined);
    assert.equal(await cli(['wait', String(root), '--timeout', '10', '--port', px.port]), 3, stderr);
    assert.match(stdout, new RegExp(`^gate #${g.id} plan on #${root}: first\\?\n$`));
  } finally { px.close(); }
});

test('a child created under an unrelated parent whose lookup fails does not stall watch or wait', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'DfR');
    const other = await add('--title', 'DfO');
    px.fault.before = (url) => (url === `/api/items/${other}` ? 503 : undefined);
    const w = cli(['watch', String(root), '--json', '--port', px.port]);
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    const stranger = store.createItem({ title: 'stranger kid', parent_id: other }).id; // unplaceable now: held
    const child = store.createItem({ title: 'kid', parent_id: root }).id;
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'deferred?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${child}: deferred\\?`));
    await until(() => stdout.includes('"gate.opened"'));
    sigint();
    assert.equal(await w, 0);
    const created = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).filter((e) => e.type === 'item.created').map((e) => e.item_id);
    assert.deepEqual(created, [child]);
    assert.ok(!created.includes(stranger));
  } finally { px.close(); }
});

test('wait finds a grandchild gate when its parent\'s creation places it, although its own lookup keeps failing and a sibling finished', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'RcR');
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.before = (url) => (url.startsWith('/api/items/') ? 503 : undefined); // no lookup ever succeeds: only the creation frames can place the grandchild
    const ids = store.createItemsBatch([{ ref: 'g', parent_ref: 'c', title: 'rg' }, { ref: 'c', title: 'rc' }, { ref: 's', title: 'rs' }], root).ids;
    const g = store.openGate({ run_id: store.createRun({ item_id: ids.g, template: 't' }).id, node: 'n', kind: 'plan', question: 'held?' });
    store.transitionItem(ids.s, 'draft', 'done');
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${ids.g}: held\\?`));
  } finally { px.close(); }
});

test('watch --activity emits the activity of a deferred descendant once its scope is known', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'AcR');
    const w = cli(['watch', String(root), '--activity', '--json', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.before = (url) => (url.startsWith('/api/items/') ? 503 : undefined);
    const base = await latestSeq(createClient(Number(port)));
    const [G, C, R, at] = [900001, 900002, 900003, new Date().toISOString()];
    // synthetic frames (bus only, not persisted): the grandchild and its run come before its parent's creation
    bus.publish({ seq: base + 1, item_id: G, run_id: null, node: null, type: 'item.created', data: { title: 'ag', parent_id: C }, at });
    bus.publish({ seq: base + 2, item_id: G, run_id: R, node: 'n', type: 'run.created', data: {}, at });
    await new Promise((r) => setTimeout(r, 100));
    bus.publishActivity({ run_id: R, node: 'n', text: 'early', at });
    bus.publishActivity({ run_id: R + 1, node: 'n', text: 'stranger', at });
    await new Promise((r) => setTimeout(r, 100));
    bus.publish({ seq: base + 3, item_id: C, run_id: null, node: null, type: 'item.created', data: { title: 'ac', parent_id: root }, at });
    bus.publishActivity({ run_id: R, node: 'n', text: 'late', at });
    await until(() => stdout.includes('"late"'));
    sigint();
    assert.equal(await w, 0, stderr);
    const got = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).map((e) => (e.type === 'activity' ? e.text : `${e.type}:${e.item_id}`));
    assert.deepEqual(got.slice(-5), [`item.created:${G}`, 'run.created:' + G, 'early', `item.created:${C}`, 'late']);
  } finally { px.close(); }
});

test('slow ancestry lookups of several unrelated creations run in the background, so they cannot hold back an in-scope gate', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'DlR');
    const u1 = await add('--title', 'u1');
    const u2 = await add('--title', 'u2');
    const p = cli(['wait', String(root), '--timeout', '3', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.delay = 4000; // every item lookup outlasts the whole timeout; one inline wait each would already add up past it
    store.createItem({ title: 'k1', parent_id: u1 });
    store.createItem({ title: 'k2', parent_id: u2 });
    const child = store.createItem({ title: 'dk', parent_id: root }).id;
    const g = store.openGate({ run_id: store.createRun({ item_id: child, template: 't' }).id, node: 'n', kind: 'plan', question: 'quick?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`gate #${g.id} plan on #${child}: quick\\?`));
  } finally { px.close(); }
});

test('wait keeps reading the stream while a closed gate\'s run read fails: a newer open gate on another run is reported', async () => {
  const px = await faultyProxy();
  try {
    const root = await add('--title', 'SbR');
    const c1 = await add('--title', 'SbC1', '--parent', String(root));
    const c2 = await add('--title', 'SbC2', '--parent', String(root));
    const p = cli(['wait', String(root), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    const a = store.createRun({ item_id: c1, template: 't' }).id;
    const b = store.createRun({ item_id: c2, template: 't' }).id;
    await new Promise((r) => setTimeout(r, 200));
    px.fault.before = (url) => (url === `/api/runs/${a}` ? 503 : undefined);
    store.decideGate(store.openGate({ run_id: a, node: 'n', kind: 'plan', question: 'old?' }).id, 'approve');
    await new Promise((r) => setTimeout(r, 300));
    const g = store.openGate({ run_id: b, node: 'n', kind: 'merge', question: 'new?' });
    assert.equal(await p, 3, stderr);
    assert.match(stdout, new RegExp(`^gate #${g.id} merge on #${c2}: new\\?\n$`));
  } finally { px.close(); }
});

test('wait reports a live done item although /api/events fails once the stream is up', async () => {
  const px = await faultyProxy();
  try {
    const id = await add('--title', 'DnR');
    const p = cli(['wait', String(id), '--timeout', '10', '--port', px.port]);
    await new Promise((r) => setTimeout(r, 300));
    px.fault.before = (url) => (url.startsWith('/api/events') ? 503 : undefined);
    store.transitionItem(id, 'draft', 'done');
    assert.equal(await p, 0, stderr);
  } finally { px.close(); }
});

test('Ctrl-C ends a real watch process whose stdout pipe is full and unread', async () => {
  const base = await latestSeq(createClient(Number(port)));
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'main.ts'), 'watch', '--json', '--port', port], { stdio: ['ignore', 'pipe', 'pipe'] }); // stdout is never read
  const exited = new Promise<number | null>((r) => child.once('close', r));
  try {
    await new Promise((r) => setTimeout(r, 1000));
    const at = new Date().toISOString();
    for (let i = 1; i <= 40; i++) bus.publish({ seq: base + i, item_id: null, run_id: null, node: null, type: 'main.green', data: { sha: 'x'.repeat(20000) }, at }); // ~800 KB: far past pipe and stream buffers
    await new Promise((r) => setTimeout(r, 1000));
    child.kill('SIGINT');
    const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r('hung'), 5000))]);
    assert.equal(code, 0);
  } finally { child.kill('SIGKILL'); }
});

test('watch stops reading frames while stdout is backed up; SIGINT ends the wait for drain', async () => {
  const root = await add('--title', 'BpR');
  const lines: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  const o = mock.method(process.stdout, 'write', (s: unknown, ...a: never[]) => (typeof s === 'string' ? (lines.push(s), false) : orig(s as Uint8Array, ...a)));
  try {
    const w = main(['watch', String(root), '--port', port]);
    await new Promise((r) => setTimeout(r, 200));
    for (let i = 0; i < 3; i++) store.createItem({ title: `bp${i}`, parent_id: root });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(lines.length, 1, lines.join(''));
    process.stdout.emit('drain');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(lines.length, 2, lines.join(''));
    sigint(); // while waiting for the next drain
    assert.equal(await w, 0);
  } finally { o.mock.restore(); }
});

test('edit changes the title or body of a draft or ready item, from a flag or a file; refuses once work has started', async () => {
  const id = await add('--title', 'Old title', '--body', 'old body');
  assert.equal(await run('edit', String(id), '--title', '  New title  ', '--body', 'new body'), 0, stderr);
  assert.equal(stdout, `#${id}: title and body updated\n`);
  assert.deepEqual([store.getItem(id).title, store.getItem(id).body], ['New title', 'new body']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-'));
  fs.writeFileSync(path.join(dir, 'body.md'), '# From a file\n\ntext\n');
  assert.equal(await run('edit', String(id), '--body-file', path.join(dir, 'body.md')), 0, stderr);
  assert.deepEqual([store.getItem(id).title, store.getItem(id).body], ['New title', '# From a file\n\ntext\n']);
  assert.equal(await run('edit', String(id)), 64);
  assert.equal(await run('edit', String(id), '--title', ' '), 64);
  assert.equal(await run('edit', String(id), '--body', 'a', '--body-file', path.join(dir, 'body.md')), 64);
  store.transitionItem(id, 'draft', 'ready');
  assert.equal(await run('edit', String(id), '--title', 'Ready title'), 0, stderr);
  store.transitionItem(id, 'ready', 'queued');
  assert.equal(await run('edit', String(id), '--title', 'Too late'), 1);
  assert.match(stderr, /is queued; an item's text can be edited only while it is draft or ready/);
  assert.equal(store.getItem(id).title, 'Ready title');
});

/** A PATH holding git and stub `gh` (logged in) and `omp`, so `repo add`'s required machine checks pass. */
function stubPath(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-path-')));
  const realGit = process.env.PATH!.split(path.delimiter).map((d) => path.join(d, 'git')).find((f) => fs.existsSync(f))!;
  fs.symlinkSync(realGit, path.join(dir, 'git'));
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\ncase "$*" in api*) echo "[]";; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'omp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return dir;
}

test('repo add registers a repository once and refuses one whose prerequisites fail; list; remove refuses while an item is open', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-repo-')));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-plain-'));
  const savedPath = process.env.PATH;
  const savedCwd = process.cwd();
  process.env.PATH = stubPath();
  try {
    // no origin: required checks fail, nothing is registered
    assert.equal(await run('repo', 'add', dir), 1);
    assert.match(stderr, /MISSING +origin/);
    assert.equal(await run('repo', 'add', plain), 1);
    assert.match(stderr, /MISSING +git repo/);
    assert.deepEqual(store.listRepositories(), []);

    git('remote', 'add', 'origin', 'https://github.com/o/r.git');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.equal(await run('repo', 'add', dir), 1);
    assert.match(stderr, /MISSING +test command/);
    assert.equal(await run('repo', 'add', dir, '--name', 'cli-repo', '--test-cmd', 'true'), 0, stderr);
    assert.equal(stdout.trim(), `added cli-repo ${dir} (test command: true)`);
    assert.equal(await run('repo', 'add', dir, '--name', 'again'), 1);
    assert.match(stderr, /^conflict:/);
    assert.equal(await run('repo', 'add', dir, '--name', 'cli-repo'), 0, stderr);
    assert.equal(await run('repo', 'add', dir, '--name', 'bad name'), 1);
    assert.match(stderr, /^bad_request:/);
    assert.equal(store.listRepositories().length, 1);

    process.chdir(dir); // no path: this repository, which is already registered
    assert.equal(await run('repo', 'add'), 0, stderr);
    assert.match(stdout, /already registered as cli-repo/);
  } finally { process.chdir(savedCwd); process.env.PATH = savedPath; }

  assert.equal(await run('repo', 'list'), 0, stderr);
  assert.match(stdout, new RegExp(`^cli-repo ${dir}$`, 'm'));
  assert.equal(await run('repo', 'list', '--json'), 0, stderr);
  assert.deepEqual(JSON.parse(stdout).map((r: { name: string; path: string }) => [r.name, r.path]), [['cli-repo', dir]]);

  const item = store.createItem({ title: 'open one' });
  const repoId = store.getRepositoryByName('cli-repo').id;
  db.prepare('UPDATE work_items SET repository_id = ? WHERE id = ?').run(repoId, item.id);
  assert.equal(await run('repo', 'remove', 'cli-repo'), 1);
  assert.match(stderr, new RegExp(`^conflict: .*#${item.id}`));
  store.transitionItem(item.id, 'draft', 'cancelled');
  assert.equal(await run('repo', 'remove', 'cli-repo'), 0, stderr);
  assert.equal(stdout.trim(), 'removed cli-repo');
  assert.equal(await run('repo', 'remove', 'cli-repo'), 1);
  assert.match(stderr, /^not_found:/);
  assert.equal(await run('repo', 'list'), 0);
  assert.equal(stdout.trim(), 'no repositories');
});

test('items take a repository: add --repo, the default from the directory, a child inherits; repo <id> --name|--none; show; import --repo; start needs one for a leaf', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-here-')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  store.createRepository({ name: 'here', path: dir });
  store.createRepository({ name: 'elsewhere', path: path.join(dir, 'nowhere') });
  const repo = (id: number) => store.getItem(id).repository;
  const savedCwd = process.cwd();
  try {
    assert.equal(repo(await add('--title', 'outside any repository')), null);
    process.chdir(sub); // a subdirectory of a registered repository's main worktree
    const top = await add('--title', 'top');
    assert.equal(repo(top), 'here');
    assert.equal(repo(await add('--title', 'explicit', '--repo', 'elsewhere')), 'elsewhere');
    assert.equal(repo(await add('--title', 'kid', '--parent', String(top))), 'here');
    const other = await add('--title', 'other', '--repo', 'elsewhere');
    assert.equal(repo(await add('--title', 'kid2', '--parent', String(other))), 'elsewhere'); // the default never overrides the parent's
    assert.equal(await run('add', '--title', 'x', '--repo', 'nope'), 1);
    assert.match(stderr, /^not_found:/);

    // import: --repo or the directory's repository for the batch
    assert.equal(await run('import', ordinary, '--repo', 'elsewhere'), 0, stderr);
    const imported = store.listItems().filter((i) => i.source_ref?.startsWith('prd:ordinary'));
    assert.ok(imported.length > 1 && imported.every((i) => i.repository === 'elsewhere'));

    // repo <id> --name | --none, and show
    const id = await add('--title', 'movable', '--ready', '--repo', 'elsewhere');
    assert.equal(await run('repo', String(id), '--name', 'here'), 0, stderr);
    assert.equal(stdout.trim(), `#${id}: repository here`);
    assert.equal(repo(id), 'here');
    assert.equal(await run('show', String(id)), 0);
    assert.match(stdout, /repository: here/);
    assert.equal(await run('repo', String(id), '--none'), 0, stderr);
    assert.equal(stdout.trim(), `#${id}: no repository`);
    assert.equal(repo(id), null);

    // a leaf without one is refused by start, naming it, and nothing is queued
    assert.equal(await run('start', String(id)), 1);
    assert.match(stderr, new RegExp(`^bad_request: item #${id} movable has no repository`));
    assert.equal(store.getItem(id).status, 'ready');
    assert.equal(await run('repo', String(id), '--name', 'nope'), 1);
    assert.match(stderr, /^not_found:/);
    assert.equal(await run('repo', String(id), '--name', 'here'), 0);
    assert.equal(await run('start', String(id)), 0, stderr);
    assert.equal(await run('repo', String(id), '--name', 'elsewhere'), 1);
    assert.match(stderr, /^conflict: .*queued/);
    assert.equal(repo(id), 'here');
  } finally { process.chdir(savedCwd); dropRepositories(); }
});

test('repo usage errors exit 64', async () => {
  for (const args of [['repo', '5'], ['repo', '5', '--name', 'a', '--none'], ['repo', '5', 'x', '--none'], ['repo', 'list', '--none'], ['repo'], ['repo', 'bogus'], ['repo', 'add', 'a', 'b', '--name', 'x'], ['repo', 'add', 'a', 'b', '--test-cmd', 'x'], ['repo', 'add', '--test-cmd', ' '], ['repo', 'add', '--architecture-doc', 'a.md', '--no-architecture-doc'], ['repo', 'add', '--base-branch=-x'], ['repo', 'list', '--dry-run'], ['repo', 'list', 'x'], ['repo', 'remove'], ['repo', 'remove', 'a', 'b'], ['repo', 'list', '--name', 'x'], ['repo', 'add', '--json']]) {
    assert.equal(await run(...args), 64, args.join(' '));
  }
});

test('repo commands without --port use the port of the user config', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-xdg-'));
  fs.mkdirSync(path.join(cfg, 'corgeek.net/software-factory'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'corgeek.net/software-factory/config.json'), JSON.stringify({ port: Number(port) }));
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = cfg;
  try {
    assert.equal(await cli(['repo', 'list', '--json']), 0, stderr);
    assert.ok(Array.isArray(JSON.parse(stdout)));
    assert.equal(await cli(['repo', 'remove', 'no-such-repo']), 1);
    assert.match(stderr, /^not_found:/); // reached the daemon on the configured port
  } finally { if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved; }
});
