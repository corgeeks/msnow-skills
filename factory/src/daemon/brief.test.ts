import { test } from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore, type Store } from './store.ts';
import { renderBrief } from './brief.ts';

const parser = new MarkdownIt('commonmark');

/** The `##` sections at the top level of a brief, as the renderer sees them: not inside a quote, list or fenced block. */
function topLevelHeadings(md: string): string[] {
  const tokens = parser.parse(md, {});
  return tokens.flatMap((t, i) => (t.type === 'heading_open' && t.tag === 'h2' && t.level === 0 ? [tokens[i + 1].content] : []));
}

const plan = { summary: 'SPLIT SUMMARY', children: [{ title: 'kid one', body: 'do it', tier: 'light', template: 'change', depends_on: [] }] };

/** An item under a root with a rejected plan attempt (run 1), one child, and a retro. */
const NOTE = '```\nnot closed here\n```\ntoo coarse\n\nsplit the UI';

function seed(): { store: Store; root: number; item: number; kid: number } {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const root = store.createItem({ title: 'the root' });
  const item = store.createItem({ title: 'big thing', body: 'BIG BODY', template: 'plan', parent_id: root.id, status: 'ready' });
  const run = store.createRun({ item_id: item.id, template: 'plan', attempt: 1 });
  store.updateRun(run.id, { cost_usd: 0 }); // stale cache: spend lives on node_runs (a crash can leave the total behind)
  const pn = store.createNodeRun({ run_id: run.id, node: 'plan', iteration: 1 });
  store.updateNodeRun(pn.id, { output: JSON.stringify(plan), cost_usd: 1.5 });
  store.transitionNodeRun(pn.id, 'pending', 'running');
  store.transitionNodeRun(pn.id, 'running', 'completed');
  const gate = store.openGate({ run_id: run.id, node: 'plan_gate', kind: 'plan', question: 'Approve?' });
  store.decideGate(gate.id, 'reject', NOTE);
  store.recordRetro({ run_id: run.id, failures: [], findings: ['FINDING ONE'], rework_count: 0, cost_usd: 1.5, duration_s: 1, notes: 'RETRO NOTES' });
  const a = store.createItem({ title: 'kid a', parent_id: item.id });
  const b = store.createItem({ title: 'kid b', parent_id: item.id, status: 'ready' });
  store.addDep(b.id, a.id);
  return { store, root: root.id, item: item.id, kid: b.id };
}

test('renderBrief: item, ancestors, children with deps, runs, gates, latest proposal, retro', () => {
  const { store, root, item, kid } = seed();
  const md = renderBrief(store, item);
  assert.match(md, new RegExp(`^# Brief: #${item} big thing`));
  assert.match(md, /- status: ready\n- template: plan/);
  assert.match(md, /BIG BODY/);
  assert.match(md, new RegExp(`## Ancestors \\(root first\\)\\n\\n- #${root} the root`));
  assert.match(md, /- #\d+ kid a \[draft\] \(deps: none\)/);
  assert.match(md, new RegExp(`- #${kid} kid b \\[ready\\] \\(deps: #${kid - 1}\\)`));
  assert.match(md, /- run #\d+: attempt 1, plan, pending, \$1\.50/);
  assert.match(md, /- gate #\d+ plan \(run #\d+, node plan_gate\): Cancel item; opened \S+, closed \S+\n\n````\n```\nnot closed here\n```\ntoo coarse\n\nsplit the UI\n````\n/);
  assert.match(md, /## Latest plan proposal \(run #\d+, attempt 1\)\n\nGate decision: Cancel item\n\n````\n```\nnot closed here\n```\ntoo coarse\n\nsplit the UI\n````\n\n```\nSPLIT SUMMARY\n\n1\. \*\*kid one\*\*/);
  // the renderer sees exactly the item's sections: no free text opens or closes one
  assert.deepEqual(topLevelHeadings(md).map((h) => h.split(' (')[0]), ['Item', 'Ancestors', 'Children', 'Runs', 'Gates', 'Latest plan proposal', 'Last retro']);
  assert.match(md, /\n```\nBIG BODY\n```\n/);
  assert.match(md, /## Last retro \(run #\d+\)\n\nnotes:\n\n```\nRETRO NOTES\n```\n\nfindings:\n\n```\nFINDING ONE\n```/);
});

test('renderBrief: a bare item has no optional sections; missing item throws', () => {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const it = store.createItem({ title: 'bare' });
  const md = renderBrief(store, it.id);
  assert.match(md, /\(no body\)/);
  assert.doesNotMatch(md, /## (Ancestors|Children|Runs|Gates|Latest plan|Last retro)/);
  assert.throws(() => renderBrief(store, 999), /not found/);
});

const HOSTILE = ['\n```\nunclosed', '\r```\runclosed'];
const FIELDS = ['title', 'body', 'proposal', 'gate note', 'retro notes', 'retro finding'];

/** A brief whose one free-text field holds `hostile`; every other field is benign. */
function briefWith(field: string, hostile: string): string {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const item = store.createItem({ title: field === 'title' ? `fenced${hostile}` : 'fenced', body: field === 'body' ? `intro${hostile}` : 'BODY', template: 'plan' });
  store.createItem({ title: 'kid', parent_id: item.id });
  const run = store.createRun({ item_id: item.id, template: 'plan', attempt: 1 });
  const pn = store.createNodeRun({ run_id: run.id, node: 'plan', iteration: 1 });
  store.updateNodeRun(pn.id, { output: JSON.stringify({ ...plan, summary: field === 'proposal' ? `S${hostile}` : 'S' }), cost_usd: 0 });
  store.transitionNodeRun(pn.id, 'pending', 'running');
  store.transitionNodeRun(pn.id, 'running', 'completed');
  const gate = store.openGate({ run_id: run.id, node: 'plan_gate', kind: 'plan', question: 'Approve?' });
  store.decideGate(gate.id, 'reject', field === 'gate note' ? `a${hostile}b` : 'N');
  store.recordRetro({ run_id: run.id, failures: [], findings: [field === 'retro finding' ? `F${hostile}` : 'F'], rework_count: 0, cost_usd: 0, duration_s: 1, notes: field === 'retro notes' ? `N${hostile}` : 'N' });
  return renderBrief(store, item.id);
}

for (const field of FIELDS) for (const hostile of HOSTILE) {
  test(`renderBrief: an unclosed fence in ${field} (${JSON.stringify(hostile)}) cannot swallow later sections`, () => {
    // a test-only heading after the last section: the last free text must close too
    const md = briefWith(field, hostile) + '\n## After\n';
    assert.doesNotMatch(md, /\r/);
    assert.deepEqual(topLevelHeadings(md).map((h) => h.split(' (')[0]), ['Item', 'Children', 'Runs', 'Gates', 'Latest plan proposal', 'Last retro', 'After']);
    assert.match(parser.render(md), /unclosed/);
  });
}

test('renderBrief: a title keeps its trailing # and its inline syntax literal', () => {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const item = store.createItem({ title: 'Fix headings # [draft]: /elsewhere' });
  const html = parser.render(renderBrief(store, item.id));
  assert.ok(html.includes(`<h1>Brief: #${item.id} Fix headings # [draft]: /elsewhere</h1>`));
  assert.doesNotMatch(html, /<a /);
});

test('renderBrief: a reference definition in free text stays literal and defines no label', () => {
  const html = parser.render(briefWith('retro notes', '\n[draft]: /elsewhere'));
  assert.ok(html.includes('[draft]: /elsewhere'));
  assert.ok(html.includes('kid [draft] (deps: none)'));
  assert.doesNotMatch(html, /<a /);
});

test('renderBrief: free text keeps its spaces; only line endings change', () => {
  assert.ok(briefWith('retro notes', '  \n    indented  ').includes('N  \n    indented  \n```'));
});

test('renderBrief: a title keeps its leading and inner whitespace', () => {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const item = store.createItem({ title: '\u00a0lead  two' });
  const html = parser.render(renderBrief(store, item.id));
  assert.ok(html.includes(`<h1>Brief: #${item.id} \u00a0lead  two</h1>`));
});

test('renderBrief: an empty retro note renders `notes: -` as a paragraph, not an empty list item', () => {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const item = store.createItem({ title: 'bare retro', template: 'plan' });
  const run = store.createRun({ item_id: item.id, template: 'plan', attempt: 1 });
  store.recordRetro({ run_id: run.id, failures: [], findings: [], rework_count: 0, cost_usd: 0, duration_s: 1, notes: '' });
  const html = parser.render(renderBrief(store, item.id));
  assert.ok(html.includes('<p>notes: -</p>'));
  assert.doesNotMatch(html, /<li>\s*<\/li>/);
});

test('renderBrief: a multiline note close to the 1 MiB body limit renders without throwing', () => {
  const store = createStore(openDb(join(mkdtempSync(join(tmpdir(), 'factory-brief-')), 'f.db')), createBus());
  const item = store.createItem({ title: 'huge', template: 'plan' });
  const run = store.createRun({ item_id: item.id, template: 'plan', attempt: 1 });
  const gate = store.openGate({ run_id: run.id, node: 'plan_gate', kind: 'plan', question: 'Approve?' });
  store.decideGate(gate.id, 'reject', 'x\r'.repeat(1 << 19));
  assert.ok(topLevelHeadings(renderBrief(store, item.id)).includes('Gates'));
});
