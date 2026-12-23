// Dev seed server for UI browser checks: node factory/test/ui-seed.ts [--port 7317] [--activity-ms 250] [--main-red]
// Two repositories (D-175): msnow-skills (main green) and gate-render (main unchecked; red with --main-red).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../src/daemon/db.ts';
import { createBus } from '../src/daemon/bus.ts';
import { createStore } from '../src/daemon/store.ts';
import { DEFAULT_CONFIG } from '../src/shared/config.ts';
import { oneRepository } from './fixtures/served.ts';
import { outputDir } from '../src/daemon/artifacts.ts';
import { createApiServer } from '../src/daemon/http.ts';
import { knownIn, learnMarkdown, type Challenge, type Learn } from '../src/daemon/template-learn.ts';
import { planMarkdown } from '../src/daemon/template-plan.ts';
import type { BatchItem, BatchResult, MainHealth, NodeStatus, RunStatus, Template } from '../src/shared/types.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '7317' }, 'activity-ms': { type: 'string', default: '250' }, 'main-red': { type: 'boolean', default: false } } });
const port = Number(values.port), activityMs = Number(values['activity-ms']);

const dir = mkdtempSync(join(tmpdir(), 'factory-ui-seed-'));
const db = openDb(join(dir, 'factory.db'));
const bus = createBus();
const store = createStore(db, bus);
const mains: Record<string, MainHealth | null> = {
  'msnow-skills': { sha: '0123456789ab', status: 'green', checked_at: new Date().toISOString() },
  'gate-render': values['main-red'] ? { sha: 'deadbeefcafe', status: 'red', checked_at: new Date().toISOString() } : null,
};
for (const name of Object.keys(mains)) store.createRepository({ name, path: `/tmp/seed-${name}` });
// The eligible review-budget gate needs its run branch at the tested commit: a throwaway repo stands in for the daemon's root.
const repo = join(dir, 'repo');
const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'seed', GIT_AUTHOR_EMAIL: 'seed@example.com', GIT_COMMITTER_NAME: 'seed', GIT_COMMITTER_EMAIL: 'seed@example.com' } }).trim();
execFileSync('git', ['init', '-q', repo]);
sh('commit', '-q', '--allow-empty', '-m', 'seed');
const tipSha = sh('rev-parse', 'HEAD');
const served = oneRepository(store, { root: repo, mainDir: join(dir, 'main'), config: DEFAULT_CONFIG });
const repos = { ...served, repositories: () => served.repositories().map((r) => ({ ...r, main: mains[r.name] ?? null })) };
const server = createApiServer({ store, bus, uiDir: join(import.meta.dirname, '../ui/dist'), maxParallel: 2, config: DEFAULT_CONFIG, stateDir: dir, repos: () => repos });
await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
const base = `http://127.0.0.1:${port}`;

// Two projects; children inherit their parent's. `t5` (Docs) moves to OPS under a DEMO group, and `b1` has no project.
for (const p of [{ key: 'DEMO', name: 'Demo app', description: 'The demo product: PRD, views and sync' }, { key: 'OPS', name: 'Operations', description: 'Docs and recurring reviews' }]) store.createProject(p);

// The API takes a repository by name; children inherit their parent's. `t5`, `tl`, `b1`, `bl` and `q2` land in gate-render, the rest in msnow-skills.
type SeedItem = BatchItem & { repository?: string };
const items: SeedItem[] = [
  { ref: 'prd', type: 'prd', title: 'Demo PRD', status: 'active', project_key: 'DEMO', repository: 'msnow-skills' },
  { ref: 'grp', parent_ref: 'prd', type: 'group', title: 'Views', status: 'active' },
  { ref: 't1', parent_ref: 'grp', type: 'task', title: 'Scaffold', status: 'done' },
  { ref: 't2', parent_ref: 'grp', type: 'task', title: 'Items view', status: 'active', depends_on_refs: ['t1'],
    body: 'Do:\n\n- render the item list\n- link each row to its detail page\n\n## Done when\n\n- the list renders every seeded item.' },
  { ref: 't3', parent_ref: 'grp', type: 'task', title: 'Runs view', status: 'queued', depends_on_refs: ['t2'],
    body: '**Do:**\n\n- list runs with their status\n\n**Out of scope:** run detail.\n\n**Done when:**\n\n- every seeded run appears with its status.' },
  { ref: 't4', parent_ref: 'grp', type: 'task', title: 'Flaky test', status: 'blocked', depends_on_refs: ['t1'] },
  { ref: 't5', parent_ref: 'grp', type: 'task', title: 'Docs', status: 'active', depends_on_refs: ['t1'], project_key: 'OPS', repository: 'gate-render' },
  { ref: 'tp', parent_ref: 'prd', type: 'feature', title: 'Offline sync', status: 'blocked', template: 'plan' },
  { ref: 'tl', type: 'feature', title: 'Review recent runs', status: 'blocked', template: 'learn', project_key: 'OPS', repository: 'gate-render', body: 'What keeps failing in our runs?' },
  { ref: 'tla', parent_ref: 'tl', type: 'learning', title: 'Learn: Pin the clock in time-dependent tests', status: 'ready' },
  { ref: 'tlb', parent_ref: 'tl', type: 'learning', title: 'Learn: Run docs-only changes without the full suite', status: 'ready' },
  { ref: 'rv', parent_ref: 'grp', type: 'task', title: 'Search box', status: 'blocked', depends_on_refs: ['t1'] },
  { ref: 'cg', parent_ref: 'grp', type: 'task', title: 'Export CSV', status: 'blocked', depends_on_refs: ['t1'] },
  { ref: 'rs', title: 'Icon options', status: 'done', template: 'research', repository: 'msnow-skills', body: 'Compare icon directions for the app.' },
  { ref: 'q2', type: 'task', title: 'Render the gate preview', status: 'queued', repository: 'gate-render', priority: 1 },
  { ref: 'b1', type: 'bug', title: 'Sidebar flickers on resize', status: 'draft', repository: 'gate-render',
    body: 'Steps:\n\n    1. open the UI\n    2. resize the window\n\nExpected: no flicker.\n\n  Actual: the sidebar redraws twice.' },
  // Sections view (D-165): a next-bucket section in DEMO and a backlog section with children and no project.
  { ref: 'nx', type: 'feature', title: 'Keyboard shortcuts', status: 'ready', project_key: 'DEMO', repository: 'msnow-skills' },
  { ref: 'nxa', parent_ref: 'nx', type: 'task', title: 'Shortcut map', status: 'ready' },
  { ref: 'nxb', parent_ref: 'nx', type: 'task', title: 'Help overlay', status: 'draft' },
  { ref: 'bl', type: 'feature', title: 'Dark mode', status: 'draft', repository: 'gate-render' },
  { ref: 'bla', parent_ref: 'bl', type: 'task', title: 'Theme tokens', status: 'draft' },
  { ref: 'blb', parent_ref: 'bl', type: 'task', title: 'Header toggle', status: 'draft' },
];
const res = await fetch(`${base}/api/items/batch`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }),
});
if (!res.ok) throw new Error(`batch failed: ${res.status} ${await res.text()}`);
const { ids } = (await res.json()) as BatchResult;

// D-192: `t1` keeps a folder (D-191); `rs` keeps the committed one below: a README with a relative image and link, a PNG, a name with spaces and `·`, and a remote image that must not load.
const png = (w: number, h: number, rgb: [number, number, number]) => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.writeUInt8(8, 8); ihdr.writeUInt8(2, 9);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array(h).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
};
const kept = outputDir(dir, ids.t1);
mkdirSync(join(kept, 'raw'), { recursive: true });
writeFileSync(join(kept, 'README.md'), '# Scaffold notes\n\n![the chosen direction](shot.png)\n\n![remote](https://example.test/tracker.png)\n\nRaw numbers: [survey · v2.csv](<raw/survey · v2.csv>), and the [mock](mock.html).\n');
writeFileSync(join(kept, 'shot.png'), png(240, 120, [40, 120, 200]));
writeFileSync(join(kept, 'mock.html'), '<h1>mock</h1>');
writeFileSync(join(kept, 'raw', 'survey · v2.csv'), 'a,b\n1,2\n');

const now = () => new Date().toISOString();
const pr = (n: number) => ({ pr_number: n, pr_url: `https://github.com/corgeeks/msnow-skills/pull/${n}` });

// Seeded runs started 2 min ago; each node starts 1s after the previous one ended, so the trace waterfall has visible order.
let cursor = 0;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function run(itemId: number, status: RunStatus, patch: Parameters<typeof store.updateRun>[1] = {}, template: Template = 'change') {
  const r = store.createRun({ item_id: itemId, template });
  cursor = 120_000;
  store.transitionRun(r.id, 'pending', 'running');
  patch = { ...patch, started_at: ago(cursor) };
  if (status !== 'running') {
    store.transitionRun(r.id, 'running', status);
    if (status !== 'paused') patch = { ...patch, ended_at: now() };
  }
  if (Object.keys(patch).length) store.updateRun(r.id, patch);
  return r.id;
}
function node(runId: number, name: string, status: NodeStatus, iteration = 1, extra: { model?: string; cost_usd?: number; secs?: number } = {}) {
  const n = store.createNodeRun({ run_id: runId, node: name, iteration, model: extra.model ?? null });
  store.transitionNodeRun(n.id, 'pending', 'running');
  store.updateNodeRun(n.id, { started_at: ago(cursor) });
  if (status !== 'running') {
    store.transitionNodeRun(n.id, 'running', status);
    cursor -= (extra.secs ?? 10) * 1000;
    store.updateNodeRun(n.id, { ended_at: ago(cursor) });
    cursor -= 1000;
  }
  if (extra.cost_usd) store.updateNodeRun(n.id, { cost_usd: extra.cost_usd });
  return n.id;
}

const R1 = run(ids.t1, 'completed', { ...pr(11), branch: `factory/${ids.t1}-1` });
for (const n of ['build', 'test', 'review', 'pr']) node(R1, n, 'completed');
const g1 = store.openGate({ run_id: R1, node: 'merge_gate', kind: 'merge', question: 'Merge PR #11?' }).id;
store.decideGate(g1, 'approve', 'lgtm');

const R2 = run(ids.t2, 'running', { ...pr(12), branch: `factory/${ids.t2}-1` });
node(R2, 'build', 'completed', 1, { model: 'anthropic/claude-sonnet-5-5', cost_usd: 0.3, secs: 40 });
node(R2, 'test', 'failed', 1, { secs: 20 });
const liveNode = node(R2, 'build', 'running', 2, { model: 'anthropic/claude-sonnet-5-5' });

const R3 = run(ids.t4, 'paused', { branch: `factory/${ids.t4}-1` });
for (const i of [1, 2, 3]) node(R3, 'build', 'failed', i);
const g3 = store.openGate({
  run_id: R3, node: 'build', kind: 'failure',
  question: `#${ids.t4} Flaky test: build failed 3 times (budget 3).`,
  recommendation: 'Cancel item — latest build output:\n\n```\nerror: expected 2 * 3 to be `6`\n  at clock_test.ts:12 #flaky\nthe test depends on wall-clock time; mock the clock first.\n```\n\ninspect worktree `/tmp/factory/worktrees/6-1`',
}).id;

// An open merge gate as the daemon leaves it: run paused, merge_gate node still running, item active.
const R4 = run(ids.t5, 'paused', { ...pr(14), branch: `factory/${ids.t5}-1` });
for (const n of ['build', 'test', 'review', 'pr']) node(R4, n, 'completed');
node(R4, 'merge_gate', 'running');
const g4 = store.openGate({ run_id: R4, node: 'merge_gate', kind: 'merge', question: `Merge PR #14 (https://github.com/corgeeks/msnow-skills/pull/14) for #${ids.t5} Docs?`, recommendation: 'Approve: docs only.' }).id;

const planFlow = [
  '```mermaid',
  'flowchart LR',
  '  store["store.ts: itemCostUsd"] --> route["GET /api/items/:id/cost"]',
  '  route --> cli["factory cost CLI"]',
  '  route --> ui["items view: Spend row"]',
  '```',
].join('\n');

const R5 = run(ids.tp, 'paused', {}, 'plan');
node(R5, 'plan', 'completed', 1, { model: 'anthropic/claude-opus-5-5', cost_usd: 0.42 });
node(R5, 'plan_gate', 'running');
const g5 = store.openGate({
  run_id: R5, node: 'plan_gate', kind: 'plan',
  question: `Plan for #${ids.tp} Offline sync: 4 children.`,
  recommendation: planMarkdown({
    summary: 'Expose per-item spend. Four PRs: the store query first, then the HTTP route, then the CLI command and the UI row, which both read the route. Nothing here changes caps or gates.',
    children: [
      { title: 'Sum run cost per item in the store', tier: 'light', template: 'change', depends_on: [],
        body: 'Do:\n\n- add `itemCostUsd(itemId)` to `store.ts`: sum of `runs.cost_usd` over the item\'s runs, in micro-dollars like the cap check\n- unit test: two runs, one failed, sum includes both\n\nOut of scope: caps, gate logic, UI.\n\nDone when: `npm test --prefix factory` passes with the new test.' },
      { title: 'Expose item spend over HTTP', tier: 'light', template: 'change', depends_on: [0],
        body: 'Do:\n\n- `GET /api/items/:id/cost` returns `{ cost_usd, cap_usd }` using `itemCostUsd` and `config.caps.itemCostUsd`\n- 404 for an unknown item, same shape as `GET /api/items/:id`\n\nOut of scope: writing the cap over HTTP.\n\nDone when: an http test asserts the body and the 404.' },
      { title: 'Add `factory cost <id>` to the CLI', tier: 'light', template: 'change', depends_on: [1],
        body: 'Do:\n\n- new subcommand in `src/cli/main.ts` that calls the route and prints `spent / cap` in dollars\n- exit 1 with the server error message on a non-2xx response\n\nOut of scope: JSON output, sorting.\n\nDone when: the cli test covers the printed line and the exit code.' },
      { title: 'Show spend on the item detail page', tier: 'standard', template: 'change', depends_on: [1],
        body: 'Do:\n\n- add a `Spend` row to the item header `dl` in `items.$id.tsx`, fetched with `useResource`\n- show `—` while loading or on error, `$x.xx of $y.yy` otherwise\n- refetch on `run.updated`, like the runs table\n\nOut of scope: a spend chart or per-run breakdown.\n\nDone when: `npm run build:ui --prefix factory` passes and the row renders for an item with runs.' },
    ],
  }) + '\n\n' + planFlow,
}).id;

// Review failure gate whose latest test failed: Override is offered but the daemon refuses it (error-path demo).
const R6 = run(ids.t3, 'paused', { branch: `factory/${ids.t3}-1` });
node(R6, 'build', 'completed');
node(R6, 'test', 'failed');
const g6 = store.openGate({ run_id: R6, node: 'review', kind: 'failure', question: `#${ids.t3} Runs view: review requested changes 2 times (budget 2).` }).id;

// Review-budget gate whose latest test passed on the run branch tip: Open PR as-is is eligible.
const R10 = run(ids.rv, 'paused', { branch: `factory/${ids.rv}-1`, head_sha: tipSha });
sh('branch', `factory/${ids.rv}-1`, tipSha);
node(R10, 'build', 'completed');
store.updateNodeRun(node(R10, 'test', 'completed'), { output: JSON.stringify({ head_sha: tipSha }) });
node(R10, 'review', 'completed');
const g10 = store.openGate({ run_id: R10, node: 'review', kind: 'failure', question: `#${ids.rv} Search box: review requested changes 2 times (budget 2).` }).id;

// Cost gate: the item's spend reached its cap before a build session.
const R11 = run(ids.cg, 'paused', { branch: `factory/${ids.cg}-1` });
node(R11, 'build', 'completed', 1, { model: 'anthropic/claude-sonnet-5-5', cost_usd: 3.2 });
const g11 = store.openGate({ run_id: R11, node: 'build', kind: 'failure', question: `Item #${ids.cg} has spent $3.2 (cap $${DEFAULT_CONFIG.caps.itemCostUsd[store.getItem(ids.cg).tier ?? 'standard']}).`, recommendation: 'no review findings — inspect worktree `/tmp/factory/worktrees/13-1`' }).id;

// Learn run paused at an open learn gate: committed, personal, ask, refuted and project proposals. Approving needs `route 3 ...` in the note.
const proposal = (title: string, over: Record<string, unknown>) => ({
  title, kind: 'convention', audience: 'team', targets: ['docs/factory/architecture.md'], change: `Record the rule: ${title.toLowerCase()}.`,
  evidence: [{ kind: 'run', ref: String(R3), quote: 'Build failed 3 times on the same flaky test' }], confidence: 'high', unknowns: [], ...over,
});
const learnOut = {
  summary: 'Five proposals from the last runs: flaky wall-clock tests, a personal habit, an unproven guess, a refuted idea and a project for the loose items.',
  proposals: [
    proposal('Mock the clock in time-dependent tests', {}),
    proposal('Prefer small PRs when reviewing', { kind: 'preference', audience: 'me', targets: [], unknowns: ['whether this holds for docs'] }),
    proposal('Retry flaky builds once', { kind: 'process', targets: [], confidence: 'medium', evidence: [{ kind: 'source', ref: 'https://example.com/flaky-tests' }] }),
    proposal('Skip the review node for docs', { kind: 'template', targets: ['factory/src/daemon/template-change.ts'], evidence: [{ kind: 'gate', ref: String(g4), quote: 'Approve: docs only.' }] }),
    proposal('Group the loose runs and docs items', {
      kind: 'project', targets: [], evidence: [{ kind: 'item', ref: String(ids.t3) }],
      project: { key: 'LOOSE', name: 'Loose ends', description: 'Unassigned runs and docs items', item_ids: [ids.t3, ids.t4, ids.t5] },
    }),
  ],
};
const challengeOut = {
  verdicts: [
    { n: 1, verdict: 'support', reasons: ['the retro shows three identical failures'], missing_evidence: [], confidence: 'high' },
    { n: 2, verdict: 'support', reasons: ['matches the gate notes'], missing_evidence: [], confidence: 'high' },
    { n: 3, verdict: 'weaken', reasons: ['one sample'], missing_evidence: ['a second flaky run'], confidence: 'medium' },
    { n: 4, verdict: 'refute', reasons: ['review caught a bug in a docs change'], missing_evidence: ['docs-only review stats'], confidence: 'low' },
    { n: 5, verdict: 'support', reasons: ['all three share the UI scope'], missing_evidence: [], confidence: 'medium' },
  ],
};
// Same learn item, two runs: a completed earlier one whose `Learn:` children are the seeded `tla`/`tlb`, then a paused one at an open gate.
const R8 = run(ids.tl, 'completed', {}, 'learn');
for (const n of ['propose', 'challenge', 'learn_gate', 'retro']) node(R8, n, 'completed');
const g8 = store.openGate({ run_id: R8, node: 'learn_gate', kind: 'learn', question: `Apply learnings for #${ids.tl} Review recent runs (2 proposals)?` }).id;
store.decideGate(g8, 'approve', 'route 1 committed\nroute 2 committed');

const R7 = run(ids.tl, 'paused', {}, 'learn');
store.updateNodeRun(node(R7, 'propose', 'completed', 1, { model: 'anthropic/claude-opus-5-5', cost_usd: 0.6 }), { output: JSON.stringify(learnOut) });
store.updateNodeRun(node(R7, 'challenge', 'completed', 1, { model: 'openai/gpt-5', cost_usd: 0.3 }), { output: JSON.stringify(challengeOut) });
node(R7, 'learn_gate', 'running');
const g7 = store.openGate({
  run_id: R7, node: 'learn_gate', kind: 'learn',
  question: `Apply learnings for #${ids.tl} Review recent runs (5 proposals)?`,
  recommendation: learnMarkdown(learnOut as Learn, challengeOut as Challenge, knownIn(store), (id) => store.getItem(id).title),
}).id;

// Stalled: a paused run of an already-done item, no open gate, no running node (the #110 shape).
const R9 = run(ids.t1, 'paused', { branch: `factory/${ids.t1}-2` });
node(R9, 'build', 'completed');

console.log(JSON.stringify({ ...ids, R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11, g1, g3, g4, g5, g6, g7, g8, g10, g11 }));

// A done research item with a committed artifact folder on "main" (D-120) and a completed run with a PR.
run(ids.rs, 'completed', { ...pr(15), branch: `factory/${ids.rs}-1` }, 'research');
const artifacts = join(dir, 'main', 'docs/factory/artifacts', `${ids.rs}-icon-options`);
mkdirSync(artifacts, { recursive: true });
writeFileSync(join(artifacts, 'README.md'), '# Icon options\n\nTwo directions were compared:\n\n- **option 1**: a rounded outline\n- option 2: a filled glyph\n');
writeFileSync(join(artifacts, 'option-1.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="none" stroke="black"/></svg>\n');

let n = 0;
const timer = setInterval(() => {
  n++;
  if (n % 8 === 0) { // persisted updates, so pages that follow node/run events (Running) move live
    store.updateNodeRun(liveNode, { cost_usd: n / 100 });
    store.updateRun(R2, { cost_usd: 0.3 + n / 100 });
  }
  bus.publishActivity({ run_id: R2, node: 'build', text: `read src/file-${n}.ts`, at: now() });
}, activityMs);

process.once('SIGINT', () => {
  clearInterval(timer);
  server.closeAllConnections();
  server.close(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  });
});
