import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBus } from './bus.ts';
import { openDb } from './db.ts';
import { killAllSessions, runSession, type SessionOptions } from './omp.ts';
import { PROFILE_CLOSE, PROFILE_OPEN, runKit } from './run-kit.ts';
import { createStore } from './store.ts';
import type { ChangeContext } from './template-change.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';

const fake = fileURLToPath(new URL('../../test/fakes/fake-omp.ts', import.meta.url));
const SAFETY = fileURLToPath(new URL('./safety-extension.ts', import.meta.url));

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('FAKE_OMP_')) delete process.env[k];
});

function opts(extra: Partial<SessionOptions> = {}): SessionOptions {
  const dir = mkdtempSync(join(tmpdir(), 'omp-test-'));
  const safety = { role: 'build' as const, ctx: { worktree: dir, artifactsDir: join(dir, 'staging'), repoRoot: dir, userDirs: [], port: 7317 } };
  return { cwd: dir, model: 'm/x', sessionDir: dir, maxCostUsd: 1.5, timeoutMs: 10_000, command: ['node', fake], safety, ...extra };
}

function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
}

// Real subprocess: poll until the fake (identified by its unique --cwd temp dir) is running, then return its pid.
async function fakePid(cwd: string): Promise<number> {
  for (;;) {
    try { return Number(execFileSync('pgrep', ['-f', '--', cwd]).toString().trim().split('\n')[0]); } catch {}
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('complete: status, text, cost, session, activity', async () => {
  process.env.FAKE_OMP_SCENARIO = 'complete';
  const lines: string[] = [];
  const r = await runSession('hi', opts({ onActivity: (t) => lines.push(t) }));
  assert.deepEqual(r, { status: 'completed', error: null, finalText: 'ok', costUsd: 0.01, sessionCostUsd: 0.01, sessionId: 'fake-session', sessionFile: '/fake/session.jsonl', denials: [] });
  assert.deepEqual(lines, ['read a.txt', 'bash ls']);
  process.env.FAKE_OMP_TEXT = 'custom text';
  assert.equal((await runSession('hi', opts())).finalText, 'custom text');
});

test('activity lines from FAKE_OMP_TOOLS', async () => {
  process.env.FAKE_OMP_TOOLS = JSON.stringify([
    { toolName: 'bash', args: { command: 'x'.repeat(300) } },
    { toolName: 'edit', args: { path: 'p.ts', command: 'c' } },
    { toolName: 'web', args: { n: 1, url: 'http://u' } },
    { toolName: 'todo', args: {} },
  ]);
  const lines: string[] = [];
  await runSession('hi', opts({ onActivity: (t) => lines.push(t) }));
  assert.equal(lines[0].length, 160);
  assert.deepEqual(lines.slice(1), ['edit p.ts', 'web http://u', 'todo ']);
});

test('cost_cap and error', async () => {
  process.env.FAKE_OMP_SCENARIO = 'cost_cap';
  const c = await runSession('hi', opts());
  assert.equal(c.status, 'cost_cap');
  assert.equal(c.error, 'cost cap reached');
  process.env.FAKE_OMP_SCENARIO = 'error';
  const e = await runSession('hi', opts());
  assert.equal(e.status, 'error');
  assert.equal(e.error, 'fake failure');
});

test('hang: timeout despite late aborted', async () => {
  process.env.FAKE_OMP_SCENARIO = 'hang';
  const t0 = Date.now();
  const r = await runSession('hi', opts({ timeoutMs: 200 }));
  assert.equal(r.status, 'timeout');
  assert.match(r.error ?? '', /timed out/);
  assert.ok(Date.now() - t0 < 1000);
});

test('hang_ignore_abort: SIGKILL, still timeout, pid gone', async () => {
  process.env.FAKE_OMP_SCENARIO = 'hang_ignore_abort';
  const o = opts({ timeoutMs: 200, graceMs: { abort: 300, exit: 300 } });
  const p = runSession('hi', o);
  const pid = await fakePid(o.cwd);
  const r = await p;
  assert.equal(r.status, 'timeout');
  assert.ok(gone(pid));
});

test('no_ready: crashed, pid gone', async () => {
  process.env.FAKE_OMP_SCENARIO = 'no_ready';
  const o = opts({ graceMs: { ready: 300 } });
  const p = runSession('hi', o);
  const pid = await fakePid(o.cwd);
  const r = await p;
  assert.equal(r.status, 'crashed');
  assert.match(r.error ?? '', /no ready/);
  assert.ok(gone(pid));
});

test('crash: crashed with stderr tail', async () => {
  process.env.FAKE_OMP_SCENARIO = 'crash';
  const r = await runSession('hi', opts());
  assert.equal(r.status, 'crashed');
  assert.match(r.error ?? '', /fake-omp start scenario=crash/);
  assert.match(r.error ?? '', /code 3/);
});

test('edit: commits in the worktree', async () => {
  process.env.FAKE_OMP_SCENARIO = 'edit';
  // commit.gpgsign=false: a developer's global signing config would otherwise block on the signer.
  process.env.FAKE_OMP_EDIT = 'echo x > f && git add f && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -qm x';
  const o = opts();
  execSync('git init -q', { cwd: o.cwd });
  const r = await runSession('hi', o);
  assert.equal(r.status, 'completed');
  assert.equal(execSync('git log --format=%s', { cwd: o.cwd }).toString().trim(), 'x');
});

test('argv flags', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'omp-argv-')), 'argv.json');
  process.env.FAKE_OMP_ARGV_FILE = file;
  const o = opts();
  await runSession('hi', o);
  let argv: string[] = JSON.parse(readFileSync(file, 'utf8'));
  const val = (f: string) => argv[argv.indexOf(f) + 1];
  assert.ok(!argv.includes('--max-time'));
  assert.ok(!argv.includes('--append-system-prompt'));
  assert.equal(val('--max-cost'), '1.5');
  assert.equal(val('--model'), 'm/x');
  assert.equal(val('--cwd'), o.cwd);
  await runSession('hi', opts({ appendSystemPrompt: 'be brief' }));
  argv = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(val('--append-system-prompt'), 'be brief');
  const exts = () => argv.flatMap((a, i) => (a === '-e' ? [argv[i + 1]] : []));
  assert.deepEqual(exts(), [SAFETY]); // always loaded
  await runSession('hi', opts({ extensions: ['/x/a.ts', '/x/b.ts'] }));
  argv = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(exts(), ['/x/a.ts', '/x/b.ts', SAFETY]); // last, so it judges a call as the others left it
});

test('resume (D-160): --resume <file>, the cost cap raised by what the session had cost, and only the new spend reported', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'omp-argv-')), 'argv.json');
  process.env.FAKE_OMP_ARGV_FILE = file;
  try {
    const fresh = await runSession('hi', opts());
    assert.deepEqual([fresh.costUsd, fresh.sessionCostUsd], [0.01, 0.01]);
    assert.ok(!JSON.parse(readFileSync(file, 'utf8')).includes('--resume'));
    const r = await runSession('hi', { ...opts(), resume: { file: '/s/one.jsonl', costUsd: 0.004 } });
    const argv: string[] = JSON.parse(readFileSync(file, 'utf8'));
    const val = (f: string) => argv[argv.indexOf(f) + 1];
    assert.equal(val('--resume'), '/s/one.jsonl');
    assert.equal(val('--max-cost'), '1.504');
    assert.ok(Math.abs(r.costUsd - 0.006) < 1e-9); // the fake reports 0.01 for the whole session
    assert.equal(r.sessionCostUsd, 0.01);
    assert.equal((await runSession('hi', { ...opts(), resume: { file: '/s/one.jsonl', costUsd: 0.5 } })).costUsd, 0); // never negative
  } finally { delete process.env.FAKE_OMP_ARGV_FILE; }
});

test('session profiles: one -e per extension, no --append-system-prompt, and the skill line, persona and personal learnings ahead of the prompt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-profiles-'));
  const file = join(root, 'argv.json');
  process.env.FAKE_OMP_ARGV_FILE = file;
  mkdirSync(join(root, '.factory', 'personas'), { recursive: true });
  writeFileSync(join(root, '.factory', 'personas', 'ui.md'), 'Be a picky UI reviewer.\n');
  writeFileSync(join(root, '.factory', 'learnings.local.md'), 'Prefer small diffs.\n');
  writeFileSync(join(root, 'a.ts'), '');
  writeFileSync(join(root, 'b.ts'), '');
  const db = openDb(join(root, 'f.db'));
  let sent = '';
  try {
    const store = createStore(db, createBus());
    const item = store.createItem({ title: 't', body: '', status: 'active' });
    const run = store.createRun({ item_id: item.id, template: 'change', attempt: 1 });
    const config = { ...structuredClone(DEFAULT_CONFIG), sessions: [
      { name: 'ui', match: { nodes: ['build'] }, skills: ['impeccable'], extensions: ['a.ts', 'b.ts'], append: ['.factory/personas/ui.md'] },
      { name: 'dup', match: {}, extensions: ['a.ts'] },
    ] };
    const ctx = {
      runId: run.id, stopped: () => false, store, bus: createBus(), config,
      paths: { root, packageDir: root, sessionsDir: root, artifactsDir: root, stateDir: join(root, 'state') },
      runSession: (prompt: string, o: SessionOptions) => { sent = prompt; return runSession(prompt, { ...o, command: ['node', fake] }); },
    } as unknown as ChangeContext;
    const k = runKit(ctx);
    k.begin('build', 1);
    await k.session(item, 'build', 'hi', 'm/x', root);
    const argv: string[] = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(argv.flatMap((a, i) => (a === '-e' ? [argv[i + 1]] : [])), [join(root, 'a.ts'), join(root, 'b.ts'), SAFETY]);
    assert.ok(!argv.includes('--append-system-prompt'));
    assert.equal(sent, `${PROFILE_OPEN}Read skill://impeccable before you start; follow it.\n\n## ui\n\nBe a picky UI reviewer.\n\n## Personal learnings\n\nPrefer small diffs.\n${PROFILE_CLOSE}hi`);
  } finally { db.close(); }
});

test('killAllSessions: pending session resolves crashed', async () => {
  process.env.FAKE_OMP_SCENARIO = 'hang_ignore_abort';
  const o = opts();
  const p = runSession('hi', o);
  await fakePid(o.cwd);
  killAllSessions();
  const r = await p;
  assert.equal(r.status, 'crashed');
  assert.match(r.error ?? '', /SIGTERM/);
  killAllSessions();
});


// D-156: sessions run the way the daemon runs them (RPC child, safety extension loaded), with the real policy deciding.
test('safety (D-156): a build session\'s git push is refused and the session still finishes; the refusal is reported', async () => {
  process.env.FAKE_OMP_TOOLS = JSON.stringify([
    { toolName: 'bash', args: { command: 'git push origin HEAD' } },
    { toolName: 'bash', args: { command: 'git status' } },
  ]);
  const lines: string[] = [];
  const live: string[] = [];
  const r = await runSession('hi', opts({ onActivity: (t) => lines.push(t), onDenial: (d) => live.push(d.tool) }));
  assert.equal(r.status, 'completed');
  assert.deepEqual(live, ['bash']); // reported while the session ran, not only at its end
  assert.deepEqual(lines, ['bash git push origin HEAD', 'bash git status']); // omp reports a blocked call as started; it ends as an error
  assert.equal(r.denials.length, 1);
  assert.deepEqual(Object.keys(r.denials[0]), ['tool', 'reason']);
  assert.equal(r.denials[0].tool, 'bash');
  assert.match(r.denials[0].reason, /^Refused: `git push`\. The daemon pushes the branch/);
});

test('safety (D-156): a review session\'s file write is refused; a planner may write to its artifacts dir only', async () => {
  const o = opts();
  const art = o.safety.ctx.artifactsDir;
  process.env.FAKE_OMP_TOOLS = JSON.stringify([
    { toolName: 'write', args: { path: join(o.cwd, 'x.ts'), content: '' } },
    { toolName: 'write', args: { path: join(art, 'plan.md'), content: '' } },
  ]);
  const run = (role: 'review' | 'plan') => runSession('hi', { ...o, safety: { ...o.safety, role } });
  const rev = await run('review');
  assert.equal(rev.status, 'completed');
  assert.equal(rev.denials.length, 2);
  assert.match(rev.denials[0].reason, /session is read-only/);
  const plan = await run('plan');
  assert.deepEqual(plan.denials.map((d) => d.reason.includes('x.ts')), [true]); // the reason names the path; the raw arguments (file content) are not kept
});

test('safety (D-156): a session whose safety extension did not load is not prompted', async () => {
  process.env.FAKE_OMP_SCENARIO = 'no_extension';
  const r = await runSession('hi', opts());
  assert.equal(r.status, 'crashed');
  assert.match(r.error ?? '', /safety extension did not load/);
  assert.equal(r.finalText, '');
});

test('safety (D-156): a refused call is recorded as a session.denied event on the run and node', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-denied-'));
  process.env.FAKE_OMP_TOOLS = JSON.stringify([{ toolName: 'bash', args: { command: 'git push' } }]);
  const db = openDb(join(root, 'f.db'));
  try {
    const store = createStore(db, createBus());
    const item = store.createItem({ title: 't', body: '', status: 'active' });
    const run = store.createRun({ item_id: item.id, template: 'change', attempt: 1 });
    const ctx = {
      runId: run.id, stopped: () => false, store, bus: createBus(), config: structuredClone(DEFAULT_CONFIG),
      paths: { root, packageDir: root, sessionsDir: root, artifactsDir: root, stateDir: join(root, 'state') },
      runSession: (prompt: string, o: SessionOptions) => runSession(prompt, { ...o, command: ['node', fake] }),
    } as unknown as ChangeContext;
    const k = runKit(ctx);
    k.begin('build', 1);
    assert.equal((await k.session(item, 'build', 'hi', 'm/x', root)).status, 'completed');
    const [e] = store.listEvents().filter((x) => x.type === 'session.denied');
    assert.deepEqual([e.item_id, e.run_id, e.node, e.data.tool], [item.id, run.id, 'build', 'bash']);
    assert.match(String(e.data.reason), /^Refused: `git push`/);
  } finally { db.close(); }
});
