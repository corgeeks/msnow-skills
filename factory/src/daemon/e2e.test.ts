import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { main } from '../cli/main.ts';
import { killAllSessions } from './omp.ts';
import { testText } from './retro.ts';
import { INTERRUPTED, RESTART_HINT } from './template-change.ts';
import { APPROVE, defaultScript, gitOut, outputDir, proposes, setupFactory, waitFor, writes, type Script } from '../../test/e2e-harness.ts';

type F = Awaited<ReturnType<typeof setupFactory>>;
const runOf = (f: F, itemId: number) => waitFor(() => f.store.listRuns({ item_id: itemId })[0]);
const openGate = (f: F) => waitFor(() => f.store.listGates({ open: true })[0]);
const out = (s: string | null) => JSON.parse(s ?? '{}');
const summary = (f: F, runId: number) => f.nodes(runId).map((n) => `${n.node}#${n.iteration}:${n.status}`);

async function toMergeGate(f: F) {
  const item = f.queueItem();
  const gate = await openGate(f);
  const run = f.store.getRun((await runOf(f, item.id)).id);
  return { item, gate, run };
}

test('e2e', { concurrency: 1 }, async (t) => {
  await t.test('one daemon outside any repository: an item in each of two repositories lands in its own, a plan\'s children land in both, and a repository added while it runs dispatches (D-175)', async (t) => {
    const cwd = process.cwd();
    process.chdir(tmpdir()); // the daemon reads no repository from its cwd
    t.after(() => process.chdir(cwd));
    const child = (title: string, repo?: string) => ({ title, body: `**Do:** ${title}`, tier: 'light', template: 'change', depends_on: [], ...(repo && { repo }) });
    const plan = { summary: 'one in each', children: [child('feat: here'), child('feat: there', 'b')] };
    // b's base branch is release: its children land there, whatever a's is.
    const f = await setupFactory(t, { repos: ['a', 'b'], later: ['c'], bases: { b: 'release' }, maxParallel: 2, script: (c) => c.role === 'plan' ? proposes(plan) : defaultScript(c) });
    const [a, b] = ['a', 'b'].map((n) => f.store.getRepositoryByName(n));
    const health = async () => (await (await fetch(`${f.base}/api/health`)).json() as { repositories: { name: string; path: string; main: { status: string } | null }[] }).repositories;
    const features = (name: string, branch = name === 'b' ? 'release' : 'main') => {
      f.repos[name].git(['fetch', '-q', 'origin']);
      return f.repos[name].git(['ls-tree', '-r', '--name-only', `origin/${branch}`]).split('\n').filter((p) => p.startsWith('factory/feature-'));
    };
    const merge = async (n: number) => {
      const gates = await waitFor(() => { const g = f.store.listGates({ open: true }).filter((x) => x.kind === 'merge'); return g.length === n ? g : null; });
      for (const g of gates) await f.decide(g.id, 'approve');
    };

    // One item in each: built in its own worktree under repos/<name>/, a PR against its own origin, merged there.
    const ia = f.queueItem('feat: in a');
    const ib = f.queueItem('feat: in b', { repository_id: b.id });
    await waitFor(() => f.store.listGates({ open: true }).length === 2);
    assert.equal(f.store.listRuns({ item_id: ia.id })[0].worktree, join(f.state, 'repos', 'a', 'worktrees', `${ia.id}-1`));
    assert.equal(f.store.listRuns({ item_id: ib.id })[0].worktree, join(f.state, 'repos', 'b', 'worktrees', `${ib.id}-1`));
    assert.equal(f.repos.a.gh().prs['1'].branch, `factory/${ia.id}-1`);
    assert.equal(f.repos.b.gh().prs['1'].branch, `factory/${ib.id}-1`);
    assert.deepEqual([f.repos.a.gh().prs['1'].base, f.repos.b.gh().prs['1'].base], ['main', 'release']);
    assert.deepEqual((await health()).map((r) => [r.name, r.path, r.main?.status]), [['a', a.path, 'green'], ['b', b.path, 'green']]);
    await merge(2);
    await waitFor(() => [ia, ib].every((i) => f.store.getItem(i.id).status === 'done'));
    const [fa, fb] = [features('a'), features('b')];
    assert.deepEqual([fa.length, fb.length], [1, 1]);
    assert.notDeepEqual(fa, fb);

    // A plan in a: the child without a repository stays in a, the other lands in b. Create children first makes the feature branch in both (D-195),
    // each from its own repository's base branch, and both children land there; neither base branch moves.
    const parent = f.store.createItem({ title: 'feat: both', body: 'b', template: 'plan', repository_id: a.id });
    f.store.transitionItem(parent.id, 'draft', 'ready');
    f.store.transitionItem(parent.id, 'ready', 'queued');
    const planGate = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'plan'));
    const feature = `feature/${parent.id}-both`;
    assert.ok(planGate.recommendation!.includes(`Create children first creates the feature branch \`${feature}\` in \`a\`, \`b\` from each repository's base branch (\`main\` in \`a\`, \`release\` in \`b\`) and pushes it`), planGate.recommendation!);
    const gateView = (await (await fetch(`${f.base}/api/gates?open=1`)).json() as { id: number; landing?: { branch: string | null } }[]).find((g) => g.id === planGate.id)!;
    assert.deepEqual(gateView.landing, { branch: feature });
    const tips = { a: f.repos.a.git(['rev-parse', 'origin/main']), b: f.repos.b.git(['rev-parse', 'origin/release']) };
    await f.decide(planGate.id, 'approve');
    const kids = await waitFor(() => { const k = f.store.getChildren(parent.id); return k.length === 2 ? k : null; });
    assert.deepEqual(kids.map((k) => k.repository_id), [a.id, b.id]);
    assert.deepEqual([f.store.getItem(parent.id).base_branch, JSON.parse(f.store.getItem(parent.id).feature_branch!)], [feature, { branch: feature, repositories: ['a', 'b'], from: null }]);
    for (const n of ['a', 'b'] as const) assert.equal(f.repos[n].git(['ls-remote', 'origin', `refs/heads/${feature}`]).split('\t')[0], tips[n]);
    assert.equal(await main(['start', String(parent.id), '--port', String(f.port)]), 0);
    await merge(2);
    // D-196: with both children closed the plan opens one PR per repository, from the feature branch into that repository's base, behind one gate.
    const fg = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'feature'));
    assert.equal(f.store.getItem(parent.id).status, 'active');
    assert.deepEqual([features('a').length, features('b').length, features('a', feature).length, features('b', feature).length], [1, 1, 2, 2]);
    assert.deepEqual([f.repos.a.git(['rev-parse', 'origin/main']), f.repos.b.git(['rev-parse', 'origin/release'])], [tips.a, tips.b]);
    assert.deepEqual([f.repos.a.gh().prs['2'].base, f.repos.b.gh().prs['2'].branch, f.repos.b.gh().prs['2'].base], [feature, `factory/${kids[1].id}-1`, feature]);
    assert.deepEqual(['a', 'b'].map((n) => [f.repos[n].gh().prs['3'].branch, f.repos[n].gh().prs['3'].base, f.repos[n].gh().prs['3'].state]), [[feature, 'main', 'OPEN'], [feature, 'release', 'OPEN']]);
    assert.equal(f.store.listGates({ open: true }).filter((g) => g.kind === 'feature').length, 1);
    await f.decide(fg.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    assert.deepEqual([features('a').length, features('b').length], [2, 2]);
    for (const n of ['a', 'b']) assert.equal(f.repos[n].git(['ls-remote', 'origin', `refs/heads/${feature}`]), '');

    // Registered while the daemon runs: its context is built before the row, and its items dispatch without a restart.
    const res = await fetch(`${f.base}/api/repositories`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: f.repos.c.root }) });
    assert.equal(res.status, 200, await res.clone().text());
    const c = await res.json() as { id: number; name: string };
    assert.equal(c.name, basename(f.repos.c.root));
    assert.ok(existsSync(join(f.state, 'repos', c.name, 'main', 'test.sh')));
    const ic = f.queueItem('feat: in c', { repository_id: c.id });
    await waitFor(() => f.store.listGates({ open: true }).length === 1);
    assert.equal(f.repos.c.gh().prs['1'].branch, `factory/${ic.id}-1`);
    assert.deepEqual((await health()).map((r) => r.name), ['a', 'b', c.name]);
  });

  // D-195, D-196: a plan with two children lands them on its feature branch; once both are closed, one PR into main waits behind a feature gate.
  const child = (title: string, deps: number[] = []) => ({ title, body: `**Do:** ${title}`, tier: 'light', template: 'change', depends_on: deps });
  const twoKids: Script = (c) => c.role === 'plan' ? proposes({ summary: 'two', children: [child('feat: one'), child('feat: two', [0])] }) : defaultScript(c);
  const featureGate = (f: F) => waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'feature'));
  /** Plans `feat(x)!: the big thing` and creates its two children on the feature branch. */
  async function planned(f: F) {
    const parent = f.store.createItem({ title: 'feat(x)!: the big thing', body: 'b', template: 'plan', repository_id: f.repository.id });
    f.store.transitionItem(parent.id, 'draft', 'ready');
    f.store.transitionItem(parent.id, 'ready', 'queued');
    const planGate = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'plan'));
    await f.decide(planGate.id, 'approve');
    const kids = await waitFor(() => { const k = f.store.getChildren(parent.id); return k.length === 2 ? k : null; });
    return { parent, kids, feature: `feature/${parent.id}-the-big-thing` };
  }
  /** Starts every ready child and merges each of the `n` merge gates as it opens. */
  async function mergeKids(f: F, parentId: number, n: number) {
    assert.equal(await main(['start', String(parentId), '--port', String(f.port)]), 0);
    for (let i = 0; i < n; i++) await f.decide((await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'merge'))).id, 'approve');
  }
  const remote = (f: F, branch: string) => f.git(['ls-remote', 'origin', `refs/heads/${branch}`]).split('\t')[0];

  await t.test('a plan with two children: the feature branch holds both, then one PR into main behind the feature gate; Merge squashes it with both subjects in the body (D-195, D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const tip = f.git(['rev-parse', 'origin/main']);
    const log = () => f.git(['log', '--format=%H', 'origin/main']);
    const before = log();
    const { parent, kids, feature } = await planned(f);
    f.git(['fetch', '-q', 'origin']);
    assert.equal(f.git(['rev-parse', `origin/${feature}`]), tip);
    assert.deepEqual([f.store.getItem(parent.id).base_branch, f.store.getItem(parent.id).feature_branch], [feature, JSON.stringify({ branch: feature, repositories: ['fixture'], from: null })]);
    assert.equal(await main(['start', String(parent.id), '--port', String(f.port)]), 0);
    for (const n of [1, 2]) {
      const gate = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'merge'));
      const run = f.store.listRuns({ item_id: kids[n - 1].id })[0];
      assert.equal(run.base_branch, feature);
      assert.deepEqual([f.gh().prs[String(n)].branch, f.gh().prs[String(n)].base], [`factory/${kids[n - 1].id}-1`, feature]);
      await f.decide(gate.id, 'approve');
    }
    const gate = await featureGate(f);
    f.git(['fetch', '-q', 'origin']);
    assert.match(f.git(['ls-tree', '-r', '--name-only', `origin/${feature}`]), /^factory\/feature-1\.txt$[\s\S]*^factory\/feature-2\.txt$/m);
    assert.equal(log(), before);
    const open = Object.values(f.gh().prs).filter((p) => p.state === 'OPEN');
    assert.deepEqual(open.map((p) => [p.branch, p.base, p.title]), [[feature, 'main', `feat(x)!: #${parent.id} the big thing`]]);
    assert.match(open[0].body, new RegExp(`#${kids[0].id} feat: one[\\s\\S]*#${kids[1].id} feat: two[\\s\\S]*### Cancelled children\\n\\n- none`));
    assert.equal(f.store.getItem(parent.id).status, 'active');
    assert.equal(f.store.getRun(gate.run_id).template, 'feature');
    assert.match(gate.recommendation!, /\[PR #3\]\(https:\/\/github\.com\/fake\/repo\/pull\/3\) into `main`[^\n]*Mergeable: MERGEABLE \(CLEAN\)\. Checks: none reported\. Merge will use a \*\*squash\*\* \(allowed: squash\)\./);
    const view = (await (await fetch(`${f.base}/api/gates?open=1`)).json() as { id: number; actions: { direction: string; label: string }[] }[]).find((g) => g.id === gate.id)!;
    assert.deepEqual(view.actions.map((a) => [a.direction, a.label]), [['forward', 'Merge'], ['stop', 'Close']]);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    f.git(['fetch', '-q', '--prune', 'origin']);
    assert.match(f.git(['ls-tree', '-r', '--name-only', 'origin/main']), /^factory\/feature-1\.txt$[\s\S]*^factory\/feature-2\.txt$/m);
    assert.equal(f.git(['rev-list', '--count', `${tip}..origin/main`]), '1');
    assert.equal(f.git(['log', '-1', '--format=%s', 'origin/main']), `feat(x)!: #${parent.id} the big thing (#3)`);
    const body = f.git(['log', '-1', '--format=%b', 'origin/main']);
    assert.ok(body.includes(`\n\nfeat: #${kids[0].id} one (#1)\n\nfeat: #${kids[1].id} two (#2)`), body);
    assert.equal(f.gh().prs['3'].method, 'squash');
    assert.equal(remote(f, feature), '');
    const run = f.store.getRun(gate.run_id);
    assert.equal(run.status, 'completed');
    assert.match(f.store.getRetro(run.id)!.notes, /Merged PR #3 \(fixture\)/);
  });

  await t.test('main moves on with a conflict: a bring-in child merges it into the feature branch, landed without a squash; then the feature PR is mergeable behind its gate (D-197)', async (t) => {
    const bringIn: Script = (c) => c.role === 'build' && c.prompt.includes('chore: bring main into ')
      ? { FAKE_OMP_SCENARIO: 'edit', FAKE_OMP_EDIT: 'git fetch -q origin && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false merge -q -X ours --no-edit origin/main' }
      : twoKids(c);
    const f = await setupFactory(t, { script: bringIn });
    const { parent, kids, feature } = await planned(f);
    assert.equal(await main(['start', String(parent.id), '--port', String(f.port)]), 0);
    await f.decide((await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'merge'))).id, 'approve');
    await waitFor(() => f.store.getItem(kids[0].id).status === 'done');
    // Someone changes on main the file the first child added to the feature branch.
    const w = join(f.T, 'elsewhere');
    f.git(['worktree', 'add', '-q', '--detach', w, 'origin/main']);
    gitOut(w, ['fetch', '-q', 'origin']);
    gitOut(w, ['checkout', '-q', '--detach', 'origin/main']);
    writeFileSync(join(w, 'factory', 'feature-1.txt'), 'main says otherwise\n');
    gitOut(w, ['add', '-A']);
    gitOut(w, ['commit', '-qm', 'conflicting']);
    gitOut(w, ['push', '-q', 'origin', 'HEAD:main']);
    const moved = gitOut(w, ['rev-parse', 'HEAD']);
    await f.decide((await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'merge'))).id, 'approve');

    const child = await waitFor(() => f.store.getChildren(parent.id).find((c) => c.title === `chore: bring main into ${feature}`));
    assert.match(child.body, new RegExp(`Merge \`origin/main\` into the branch in your worktree[\\s\\S]*resolve every conflict`));
    assert.deepEqual(Object.values(f.gh().prs).filter((p) => p.branch === feature), []); // no feature PR while it conflicts
    const run = f.store.listRuns({ item_id: parent.id }).find((r) => r.template === 'feature')!;
    assert.match(f.store.getRetro(run.id)!.notes, new RegExp(`Queued #${child.id} to bring it in`));
    await f.decide((await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'merge'))).id, 'approve');
    await waitFor(() => f.store.getItem(child.id).status === 'done');

    // Squash is the only method allowed: the approved head was fast-forwarded onto the branch, so it holds the merge of main.
    f.git(['fetch', '-q', 'origin']);
    const tip = f.git(['rev-parse', `origin/${feature}`]);
    assert.equal(f.git(['log', '-1', '--format=%P', tip]).split(' ').length, 2);
    f.git(['merge-base', '--is-ancestor', moved, tip]);
    assert.equal(Object.values(f.gh().prs).find((p) => p.base === feature && p.title.includes('bring main'))!.method, undefined); // pushed, not merged by gh

    const gate = await featureGate(f);
    const pr = Object.values(f.gh().prs).find((p) => p.branch === feature && p.base === 'main')!;
    assert.equal(pr.state, 'OPEN');
    assert.match(gate.recommendation!, /Mergeable: MERGEABLE/);
    f.git(['fetch', '-q', 'origin']);
    assert.equal(f.git(['rev-parse', 'origin/main']), moved); // main is unchanged until Merge
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    f.git(['fetch', '-q', 'origin']);
    assert.match(f.git(['ls-tree', '-r', '--name-only', 'origin/main']), /^factory\/feature-2\.txt$/m);
  });

  await t.test('a repository that allows merge commits: Merge makes one, and the children\'s commits reach main (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids, merge: { fixture: 'merge,squash,rebase' } });
    const { parent, kids } = await planned(f);
    await mergeKids(f, parent.id, 2);
    const gate = await featureGate(f);
    assert.match(gate.recommendation!, /Merge will use a \*\*merge commit\*\* \(allowed: merge, squash, rebase\)\./);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    f.git(['fetch', '-q', 'origin']);
    assert.equal(f.git(['log', '-1', '--format=%P', 'origin/main']).split(' ').length, 2);
    assert.equal(f.git(['log', '-1', '--format=%s', 'origin/main']), `feat(x)!: #${parent.id} the big thing (#3)`);
    const subjects = f.git(['log', '--format=%s', 'origin/main']);
    for (const [k, n] of [[kids[0], 1], [kids[1], 2]] as const) assert.ok(subjects.includes(`#${k.id} ${k.title.slice('feat: '.length)} (#${n})`), subjects);
    assert.equal(f.gh().prs['3'].method, 'merge');
  });

  await t.test('a cancelled child: the PR still opens and the gate lists it; Close closes the PR with the note and keeps the branch (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent, kids, feature } = await planned(f);
    f.store.transitionItem(kids[1].id, 'ready', 'cancelled');
    await mergeKids(f, parent.id, 1);
    const gate = await featureGate(f);
    assert.match(gate.recommendation!, new RegExp(`### Cancelled children\\n\\n- #${kids[1].id} feat: two \\(\`fixture\`\\)\\n\\nThese were not built`));
    assert.match(f.gh().prs['2'].body, new RegExp(`### Cancelled children\\n\\n- #${kids[1].id} feat: two`));
    assert.equal(f.gh().prs['2'].title, `feat(x)!: #${parent.id} the big thing`);
    const tip = remote(f, feature);
    await f.decide(gate.id, 'reject', 'not this way');
    await waitFor(() => f.store.getItem(parent.id).status === 'cancelled');
    assert.deepEqual([f.gh().prs['2'].state, f.gh().prs['2'].comments], ['CLOSED', ['not this way']]);
    assert.equal(remote(f, feature), tip);
    assert.equal(f.store.getRun(gate.run_id).status, 'cancelled');
  });

  await t.test('every child cancelled: no PR, the branch is deleted, the plan is done and its retro says why (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent, kids, feature } = await planned(f);
    assert.notEqual(remote(f, feature), '');
    for (const k of kids) f.store.transitionItem(k.id, 'ready', 'cancelled');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    const run = f.store.listRuns({ item_id: parent.id }).find((r) => r.template === 'feature')!;
    assert.equal(run.status, 'completed');
    assert.match(f.store.getRetro(run.id)!.notes, /^No pull request: every child was cancelled\. The feature branch `feature\/\d+-the-big-thing` was deleted\.$/);
    assert.equal(remote(f, feature), '');
    assert.deepEqual(f.gh().prs, {});
  });

  await t.test('a PR merged by the owner on GitHub counts as merged: Merge skips it and finishes (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent, feature } = await planned(f);
    await mergeKids(f, parent.id, 2);
    const gate = await featureGate(f);
    await f.forge.mergePr(3, (await f.forge.prState(3)).headRefOid); // the owner, on GitHub
    f.git(['fetch', '-q', 'origin']);
    const merged = f.git(['rev-parse', 'origin/main']);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    f.git(['fetch', '-q', 'origin']);
    assert.equal(f.git(['rev-parse', 'origin/main']), merged);
    assert.equal(remote(f, feature), '');
    assert.deepEqual(f.store.listGates({ run_id: gate.run_id }).map((g) => g.id), [gate.id]); // no second gate: nothing failed
  });

  await t.test('a branch pushed to after the owner merged its PR on GitHub is kept, and the retro says so (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent, feature } = await planned(f);
    await mergeKids(f, parent.id, 2);
    const gate = await featureGate(f);
    await f.forge.mergePr(3, (await f.forge.prState(3)).headRefOid); // the owner, on GitHub
    f.git(['fetch', '-q', 'origin']);
    const late = f.git(['commit-tree', `origin/${feature}^{tree}`, '-p', `origin/${feature}`, '-m', 'late']);
    f.git(['push', '-q', 'origin', `${late}:refs/heads/${feature}`]);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    assert.equal(remote(f, feature), late);
    assert.match(f.store.getRetro(gate.run_id)!.notes, /It was kept in `fixture`, where it holds commits no merged pull request does\.$/);
  });

  await t.test('a PR retargeted on GitHub is not merged: the gate opens again with the reason (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent } = await planned(f);
    await mergeKids(f, parent.id, 2);
    const gate = await featureGate(f);
    f.git(['fetch', '-q', 'origin']);
    const tip = f.git(['rev-parse', 'origin/main']);
    f.editGh((s) => { s.prs['3'].base = 'other'; });
    await f.decide(gate.id, 'approve');
    const again = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'feature' && g.id !== gate.id));
    assert.match(again.recommendation!, /PR #3 in fixture now targets other, not main: it was retargeted on GitHub/);
    assert.match(again.recommendation!, /into `other` \(\*\*retargeted from `main` on GitHub; Merge will fail here\*\*\)/);
    assert.deepEqual([f.gh().prs['3'].state, f.store.getItem(parent.id).status], ['OPEN', 'active']);
    f.git(['fetch', '-q', 'origin']);
    assert.equal(f.git(['rev-parse', 'origin/main']), tip);
  });

  await t.test('a plan with its own base: the feature branch is cut from it and its PR targets it, not main (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    f.git(['push', '-q', 'origin', 'origin/main:refs/heads/release']);
    const parent = f.store.createItem({ title: 'feat(x)!: the big thing', body: 'b', template: 'plan', repository_id: f.repository.id, base_branch: 'release' } as never);
    f.store.transitionItem(parent.id, 'draft', 'ready');
    f.store.transitionItem(parent.id, 'ready', 'queued');
    const planGate = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'plan'));
    const feature = 'feature/rel';
    const res = await fetch(`${f.base}/api/gates/${planGate.id}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'forward', branch: feature }) });
    assert.equal(res.status, 200, await res.text());
    await waitFor(() => f.store.getChildren(parent.id).length === 2);
    assert.equal(JSON.parse(f.store.getItem(parent.id).feature_branch!).from, 'release');
    await mergeKids(f, parent.id, 2);
    await featureGate(f);
    assert.deepEqual([f.gh().prs['3'].branch, f.gh().prs['3'].base], [feature, 'release']);
  });

  await t.test('a PR that cannot be closed: Close still ends the item, the retro names the PR, and a restart opens nothing (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent } = await planned(f);
    await mergeKids(f, parent.id, 2);
    const gate = await featureGate(f);
    f.editGh((s) => { s.prs['3'].refuseClose = true; });
    await f.decide(gate.id, 'reject', 'no');
    await waitFor(() => f.store.getItem(parent.id).status === 'cancelled');
    assert.equal(f.store.getRun(gate.run_id).status, 'cancelled');
    assert.match(f.store.getRetro(gate.run_id)!.notes, /Could not close \[PR #3\]\([^)]*\) in `fixture` \(.*close refused.*\): close it on GitHub\./);
    await f.engine.stop();
    f.engine = f.newEngine();
    await f.engine.start();
    assert.deepEqual([f.store.listRuns({ item_id: parent.id }).filter((r) => r.template === 'feature').length, Object.keys(f.gh().prs)], [1, ['1', '2', '3']]);
  });

  await t.test('a restart between feature_pr and the gate finds the PR by its head branch and opens no second one (D-196)', async (t) => {
    const f = await setupFactory(t, { script: twoKids });
    const { parent, feature } = await planned(f);
    let stopping: Promise<void> | undefined;
    f.bus.subscribe((e) => { if (!stopping && e.type === 'node.updated' && e.node === 'feature_pr' && e.data.status === 'running') stopping = f.engine.stop(); });
    await mergeKids(f, parent.id, 2);
    await waitFor(() => stopping);
    await stopping;
    const run = f.store.listRuns({ item_id: parent.id }).find((r) => r.template === 'feature')!;
    assert.deepEqual(summary(f, run.id), ['feature_pr#1:running']);
    // The daemon died right after `gh pr create`, before it recorded the PR.
    await f.forge.openPr({ branch: feature, base: 'main', title: 'opened before the crash', body: '' });
    f.engine = f.newEngine();
    await f.engine.start();
    const gate = await featureGate(f);
    assert.deepEqual(Object.keys(f.gh().prs), ['1', '2', '3']);
    assert.deepEqual(out(f.nodes(run.id).find((n) => n.node === 'feature_pr')!.output).prs.map((p: { number: number }) => p.number), [3]);
    assert.deepEqual(summary(f, run.id), ['feature_pr#1:completed', 'feature_gate#1:completed']);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
  });

  await t.test('happy path to merged', async (t) => {
    const f = await setupFactory(t);
    const { item, gate, run } = await toMergeGate(f);
    assert.equal(gate.kind, 'merge');
    assert.equal(gate.question, `Merge PR #1 (https://github.com/fake/repo/pull/1) for #${item.id} add feature?`);
    assert.equal(f.store.getRun(run.id).status, 'paused');
    await f.decide(gate.id, 'approve');
    // Cleanup (remote branch, then worktree) follows the terminal transaction.
    await waitFor(() => f.store.getItem(item.id).status === 'done' && f.store.getRetro(run.id) && !existsSync(join(f.state, 'repos', 'fixture', 'worktrees', `${item.id}-1`)));

    const r = f.store.getRun(run.id);
    assert.equal(r.status, 'completed');
    assert.equal(r.pr_number, 1);
    assert.equal(r.pr_url, 'https://github.com/fake/repo/pull/1');
    assert.ok(r.head_sha && r.ended_at);
    for (const node of ['build', 'test', 'review', 'pr', 'merge_gate', 'merge']) {
      assert.ok(f.nodes(run.id).some((n) => n.node === node && n.iteration === 1 && n.status === 'completed'), `${node}: ${summary(f, run.id)}`);
    }
    f.git(['fetch', '-q', 'origin']);
    assert.match(f.git(['ls-tree', '-r', '--name-only', 'origin/main']), /^factory\/feature-1\.txt$/m);
    assert.equal(existsSync(join(f.state, 'repos', 'fixture', 'worktrees', `${item.id}-1`)), false);
    assert.equal(f.git(['branch', '--list', `factory/${item.id}-1`]), '');
    assert.equal(f.git(['ls-remote', 'origin', `factory/${item.id}-1`]), '');
    const retro = f.store.getRetro(run.id)!;
    assert.equal(retro.rework_count, 0);
    assert.deepEqual(retro.failures, []);
    assert.equal(retro.notes, RESTART_HINT);
    assert.equal(f.gh().prs['1'].state, 'MERGED');
  });

  await t.test('a base branch other than main: built from it, reviewed against it, merged into it; main untouched', async (t) => {
    const f = await setupFactory(t, { baseBranch: 'feat/big' });
    const main = f.git(['rev-parse', 'origin/main']);
    const { item, gate, run } = await toMergeGate(f);
    assert.equal(f.git(['merge-base', '--is-ancestor', 'origin/feat/big', run.head_sha!]), ''); // cut from the base branch, so the builder had big.txt
    assert.match(f.prompts.find((p) => p.role === 'review')!.prompt, /## The diff \(`origin\/feat\/big\.\.\.HEAD`\)/);
    assert.equal(f.gh().prs['1'].base, 'feat/big');
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(item.id).status === 'done' && f.store.getRetro(run.id));
    f.git(['fetch', '-q', 'origin']);
    assert.match(f.git(['ls-tree', '-r', '--name-only', 'origin/feat/big']), /^big\.txt$[\s\S]*^factory\/feature-1\.txt$/m);
    assert.equal(f.git(['rev-parse', 'origin/main']), main);
  });

  await t.test("an item under a parent's base branch is cut from it and merged into it; none of it reaches main", async (t) => {
    const f = await setupFactory(t);
    // The person's feature branch: one file main does not have.
    const other = join(f.T, 'other');
    f.git(['clone', '-q', f.origin, other]);
    const g = (...a: string[]) => f.git(['-C', other, ...a]);
    g('checkout', '-q', '-b', 'feat/piece');
    writeFileSync(join(other, 'piece.txt'), 'only on the feature branch\n');
    g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'piece');
    g('push', '-q', 'origin', 'feat/piece');

    const parent = f.store.createItem({ title: 'big feature', base_branch: 'feat/piece' } as never);
    assert.equal(f.store.baseBranchOf(parent.id), 'feat/piece');
    const item = f.queueItem('add feature', { parent_id: parent.id });
    assert.equal(f.store.baseBranchOf(item.id), 'feat/piece'); // inherited, not copied
    assert.equal(f.store.getItem(item.id).base_branch, null);
    const gate = await openGate(f);
    const run = f.store.getRun((await runOf(f, item.id)).id);
    assert.equal(run.base_branch, 'feat/piece');
    assert.equal(f.gh().prs['1'].base, 'feat/piece');
    assert.match(f.prompts.find((p) => p.role === 'review')!.prompt, /## The diff \(`origin\/feat\/piece\.\.\.HEAD`\)/);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(item.id).status === 'done' && f.store.getRetro(run.id));
    f.git(['fetch', '-q', 'origin']);
    assert.match(f.git(['ls-tree', '-r', '--name-only', 'origin/feat/piece']), /^factory\/feature-1\.txt$[\s\S]*^piece\.txt$/m);
    assert.doesNotMatch(f.git(['ls-tree', '-r', '--name-only', 'origin/main']), /feature-1\.txt|piece\.txt/);
  });

  await t.test('test failure then retry', async (t) => {
    const f = await setupFactory(t);
    writeFileSync(join(f.T, 'fail-once'), '');
    const { item, gate, run } = await toMergeGate(f);
    const rows = f.nodes(run.id);
    const pick = (node: string, it: number) => rows.find((n) => n.node === node && n.iteration === it)!;
    assert.equal(pick('build', 1).status, 'completed');
    assert.equal(pick('test', 1).status, 'failed');
    assert.match(testText(pick('test', 1).output), /^exit 1/);
    assert.equal(pick('build', 2).status, 'completed');
    assert.equal(pick('test', 2).status, 'completed');
    const b2 = f.prompts.find((p) => p.role === 'build' && p.n === 2)!;
    assert.ok(b2.prompt.includes(testText(pick('test', 1).output)), 'build#2 prompt has test#1 output');
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(item.id).status === 'done' && f.store.getRetro(run.id));
    const retro = f.store.getRetro(run.id)!;
    assert.equal(retro.rework_count, 1);
    assert.deepEqual(retro.failures, ['test #1: exit 1']);
  });

  await t.test('a second opinion with a concern: the builder answers once, and the PR follows without another review', async (t) => {
    const script: Script = (c) => c.role === 'review' && c.n === 1
      ? { FAKE_OMP_SCENARIO: 'complete', FAKE_OMP_TEXT: '```json\n{"verdict":"changes","findings":[{"severity":"blocking","text":"rename x"}]}\n```' }
      : defaultScript(c);
    const f = await setupFactory(t, { script });
    const { item, gate, run } = await toMergeGate(f);
    const rows = f.nodes(run.id);
    const review = (it: number) => out(rows.find((n) => n.node === 'review' && n.iteration === it)!.output);
    assert.equal(review(1).verdict, 'changes');
    assert.ok(rows.some((n) => n.node === 'build' && n.iteration === 2));
    assert.equal(rows.filter((n) => n.node === 'review').length, 1);
    assert.deepEqual(Object.keys(f.gh().prs), ['1']);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(item.id).status === 'done' && f.store.getRetro(run.id));
    assert.ok(f.store.getRetro(run.id)!.findings.includes('[blocking] rename x'));
  });

  for (const decision of ['reject', 'approve'] as const) {
    await t.test(`exhausted failure gate (${decision})`, async (t) => {
      const f = await setupFactory(t);
      writeFileSync(join(f.T, 'fail'), '');
      const item = f.queueItem();
      const gate = await openGate(f);
      const run = await runOf(f, item.id);
      assert.equal(gate.kind, 'failure');
      assert.equal(gate.node, 'test');
      assert.deepEqual(summary(f, run.id), [1, 2, 3].flatMap((i) => [`build#${i}:completed`, `test#${i}:failed`]));
      assert.equal(f.store.getItem(item.id).status, 'blocked');
      await waitFor(() => f.store.getRun(run.id).status === 'paused');
      const wt = f.store.getRun(run.id).worktree!;

      if (decision === 'reject') {
        await f.decide(gate.id, 'reject');
        await waitFor(() => f.store.getRetro(run.id) && !existsSync(wt));
        assert.equal(f.store.getItem(item.id).status, 'cancelled');
        assert.equal(f.store.getRun(run.id).status, 'cancelled');
        assert.equal(f.git(['branch', '--list', `factory/${item.id}-1`]), '');
        assert.deepEqual(f.gh().prs, {});
        assert.equal(f.store.getRetro(run.id)!.failures.length, 3);
        return;
      }
      rmSync(join(f.T, 'fail'));
      await f.decide(gate.id, 'approve', 'try harder');
      const mg = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'merge'));
      assert.equal(mg.run_id, run.id);
      assert.equal(f.store.getRun(run.id).worktree, wt);
      assert.ok(f.nodes(run.id).some((n) => n.node === 'build' && n.iteration === 4 && n.status === 'completed'));
      assert.ok(f.prompts.find((p) => p.role === 'build' && p.n === 4)!.prompt.includes('try harder'));
    });
  }

  const changes = (text: string): Script => (c) => c.role === 'review'
    ? { FAKE_OMP_SCENARIO: 'complete', FAKE_OMP_TEXT: '```json\n{"verdict":"changes","findings":[{"severity":"blocking","text":"' + text + '"},{"severity":"advisory","text":"style r' + c.n + '"}]}\n```' }
    : defaultScript(c);
  const reviewGate = async (f: F) => {
    const item = f.queueItem();
    const gate = await openGate(f);
    const run = await runOf(f, item.id);
    assert.equal(gate.node, 'review');
    return { item, gate, run };
  };
  const testedHead = (f: F, runId: number) => out(f.nodes(runId).findLast((n) => n.node === 'test')!.output).head_sha;

  await t.test('override is a 400 when the latest test failed, even if an older test passed at the tip', async (t) => {
    const f = await setupFactory(t);
    writeFileSync(join(f.T, 'fail'), '');
    const item = f.queueItem();
    const gate = await openGate(f);
    const run = f.store.getRun(gate.run_id);
    const sha = f.git(['rev-parse', `refs/heads/${run.branch}`]);
    // Rebuild the test rows as [passed, failed], both at the branch tip: only the latest row may decide eligibility.
    f.db.prepare(`DELETE FROM node_runs WHERE run_id = ? AND node = 'test'`).run(run.id);
    for (const [iteration, status] of [[1, 'completed'], [2, 'failed']] as const) {
      const nr = f.store.createNodeRun({ run_id: run.id, node: 'test', iteration });
      f.store.updateNodeRun(nr.id, { output: JSON.stringify({ head_sha: sha }) });
      f.store.transitionNodeRun(nr.id, 'pending', 'running');
      f.store.transitionNodeRun(nr.id, 'running', status);
    }
    const res = await f.rawDecide(gate.id, 'override');
    assert.equal(res.status, 400);
    assert.equal(res.json.error!.code, 'bad_request');
    assert.equal(f.store.listGates({ open: true })[0].id, gate.id);
    assert.equal(f.store.getItem(item.id).status, 'blocked');
  });

  await t.test('merge-gate reject', async (t) => {
    const f = await setupFactory(t);
    const { item, gate, run } = await toMergeGate(f);
    const wt = f.store.getRun(run.id).worktree!;
    await f.decide(gate.id, 'reject', 'wrong approach');
    await waitFor(() => f.store.getRetro(run.id) && !existsSync(wt)); // cleanup runs after the retro commits; the worktree goes last
    assert.equal(f.gh().prs['1'].state, 'CLOSED');
    assert.equal(f.store.getRun(run.id).status, 'cancelled');
    assert.equal(f.store.getItem(item.id).status, 'cancelled');
    assert.equal(f.git(['branch', '--list', `factory/${item.id}-1`]), '');
    assert.equal(f.git(['ls-remote', 'origin', `factory/${item.id}-1`]), '');
    f.git(['fetch', '-q', 'origin']);
    assert.doesNotMatch(f.git(['ls-tree', '-r', '--name-only', 'origin/main']), /feature-1\.txt/);
  });

  await t.test('unexpected node error fails the run; factory start makes attempt 2 from origin/main', async (t) => {
    const f = await setupFactory(t);
    const real = f.forge.prState;
    let boom = true;
    f.forge.prState = async (n) => { if (boom) throw new Error('forge down'); return real(n); };
    const { item, gate, run } = await toMergeGate(f);
    const wt1 = f.store.getRun(run.id).worktree!;
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getRun(run.id).status === 'failed' && f.store.getRetro(run.id));
    assert.equal(f.store.getItem(item.id).status, 'ready');
    assert.equal(f.store.getRetro(run.id)!.notes, 'node merge errored: forge down');
    assert.deepEqual(out(f.nodes(run.id).find((n) => n.node === 'merge')!.output), { error: 'forge down' });
    assert.ok(existsSync(wt1));
    assert.notEqual(f.git(['branch', '--list', `factory/${item.id}-1`]), '');

    boom = false;
    assert.equal(await main(['start', String(item.id), '--port', String(f.port)]), 0);
    const run2 = await waitFor(() => f.store.listRuns({ item_id: item.id }).find((r) => r.attempt === 2));
    const wt2 = (await waitFor(() => f.store.getRun(run2.id).worktree))!;
    await openGate(f);
    assert.notEqual(wt2, wt1);
    assert.equal(wt2, join(f.state, 'repos', 'fixture', 'worktrees', `${item.id}-2`));
    assert.equal(f.store.getRun(run2.id).branch, `factory/${item.id}-2`);
    f.git(['fetch', '-q', 'origin']);
    const base = f.git(['rev-parse', 'origin/main']);
    assert.equal(gitOut(wt2, ['rev-list', '--count', `${base}..HEAD`]), '1');
    assert.equal(gitOut(wt2, ['rev-parse', 'HEAD^']), base);
  });

  await t.test('learn: approve with routes creates ready children and writes the personal file', async (t) => {
    const learn = '```json\n' + JSON.stringify({ summary: 'what the runs show', proposals: [
      { title: 'Document retries', kind: 'convention', audience: 'team', targets: ['docs/retries.md'], change: 'Add a retries section.', evidence: [{ kind: 'source', ref: 'https://example.com/retries' }], confidence: 'high', unknowns: [] },
      { title: 'Terse gate notes', kind: 'preference', audience: 'me', targets: [], change: 'Keep my gate notes terse.', evidence: [{ kind: 'item', ref: '1' }], confidence: 'medium', unknowns: [] },
      { title: 'Unsure', kind: 'process', audience: 'team', targets: ['docs/x.md'], change: 'Maybe.', evidence: [{ kind: 'run', ref: '99' }], confidence: 'low', unknowns: ['all of it'] },
    ] }) + '\n```';
    const challenge = '```json\n' + JSON.stringify({ verdicts: ['high', 'medium', 'low'].map((confidence, i) => ({ n: i + 1, verdict: 'support', reasons: ['ok'], missing_evidence: [], confidence })) }) + '\n```';
    const f = await setupFactory(t, {
      script: (c) => c.role === 'build' && c.n === 1 ? { FAKE_OMP_SCENARIO: 'complete', FAKE_OMP_TEXT: learn }
        : c.role === 'review' && c.n === 1 ? { FAKE_OMP_SCENARIO: 'complete', FAKE_OMP_TEXT: challenge } : defaultScript(c),
    });
    writeFileSync(join(f.root, '.git', 'info', 'exclude'), '.factory/*.local.*\n');
    const item = f.store.createItem({ title: 'retro', template: 'learn', repository_id: f.repository.id });
    f.store.transitionItem(item.id, 'draft', 'ready');
    f.store.transitionItem(item.id, 'ready', 'queued');
    const gate = await openGate(f);
    assert.equal(gate.kind, 'learn');
    assert.match(gate.recommendation!, /- run 99 \(not found\)/);
    assert.match(f.prompts[0].prompt, /No specific question/);
    const ask = await f.rawDecide(gate.id, 'approve');
    assert.deepEqual([ask.status, ask.json.error?.code], [400, 'unresolved_route']);
    await f.decide(gate.id, 'approve', 'route 3 skip');
    const run = await runOf(f, item.id);
    await waitFor(() => f.store.getRun(run.id).status === 'completed' && f.store.getRetro(run.id));
    assert.equal(f.store.getItem(item.id).status, 'ready');
    assert.deepEqual(f.store.getChildren(item.id).map((c) => [c.title, c.status, c.type]), [['Learn: Document retries', 'ready', 'learning']]);
    const personal = readFileSync(join(f.root, '.factory', 'learnings.local.md'), 'utf8');
    assert.match(personal, new RegExp(`^<!-- factory-learning gate=${gate.id} n=2 -->\n## Terse gate notes\n`));
    assert.doesNotMatch(personal, /Unsure|Document retries/);
  });

  await t.test('restart mid-run', async (t) => {
    const script: Script = (c) => c.role === 'build' && c.n === 1 ? { FAKE_OMP_SCENARIO: 'hang' } : defaultScript(c);
    const f = await setupFactory(t, { script });
    const item = f.queueItem();
    const run = await runOf(f, item.id);
    const build = await waitFor(() => f.nodes(run.id).find((n) => n.node === 'build' && n.status === 'running'));
    await waitFor(() => f.prompts.length === 1);
    await f.engine.stop();
    killAllSessions();
    await waitFor(() => f.sessionsSettled() === 1);
    assert.equal(f.nodes(run.id).find((n) => n.id === build.id)!.status, 'running');
    const updates: Record<string, unknown>[] = [];
    f.bus.subscribe((e) => { if (e.type === 'node.updated' && e.node === 'build') updates.push(e.data); });

    f.engine = f.newEngine();
    await f.engine.start();
    const gate = await openGate(f);
    assert.equal(gate.kind, 'merge');
    assert.deepEqual(updates[0], { status: 'failed', from: 'running' });
    assert.equal(updates[1].output, INTERRUPTED);
    const builds = f.nodes(run.id).filter((n) => n.node === 'build');
    assert.deepEqual(builds.map((n) => [n.id, n.iteration, n.status]), [[build.id, 1, 'completed']]);
    assert.match(f.prompts.find((p) => p.role === 'build' && p.n === 2)!.prompt, /An earlier session on it was cut off/);
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getItem(item.id).status === 'done');
  });

  await t.test('research (D-191): Accept keeps the folder in the state directory; origin, its branches and the forge\'s PRs are untouched; the folder survives the worktree and a restart', async (t) => {
    const readme = '# Survey\n\n## Question\n\n## Findings\n\n## Options and implications\n\n## Confidence and unknowns\n\n## Recommendation\n';
    const script: Script = (c) => c.role === 'build'
      ? writes({ [`${outputDir(c.prompt)}/README.md`]: readme, [`${outputDir(c.prompt)}/A · 2 repositories.png`]: 'png' })
      : defaultScript(c);
    const f = await setupFactory(t, { script });
    const remote = () => {
      // The bare origin itself: a fetch into the daemon's clone races the daemon's own fetches for the ref lock.
      return { log: gitOut(f.origin, ['log', '--format=%H %s', 'main']), heads: gitOut(f.origin, ['for-each-ref', 'refs/heads']), prs: JSON.stringify(f.gh().prs) };
    };
    const before = remote();
    const item = f.store.createItem({ title: 'Survey the options', body: 'b', template: 'research', repository_id: f.repository.id });
    f.store.transitionItem(item.id, 'draft', 'ready');
    f.store.transitionItem(item.id, 'ready', 'queued');
    const gate = await openGate(f);
    assert.equal(gate.kind, 'accept');
    const kept = join(f.state, 'outputs', String(item.id));
    assert.ok(gate.question.endsWith(`in the factory (${kept}); nothing is committed.`), gate.question);
    const worktree = f.store.getRun(gate.run_id).worktree!;
    await f.decide(gate.id, 'approve'); // no Conventional Commit title needed: nothing is committed
    await waitFor(() => f.store.getRun(gate.run_id).status === 'completed' && !existsSync(worktree));
    assert.equal(f.store.getItem(item.id).status, 'done');
    assert.deepEqual(remote(), before);
    const files = ['A · 2 repositories.png', 'README.md'];
    assert.deepEqual(readdirSync(kept).sort(), files);
    assert.equal(readFileSync(join(kept, 'README.md'), 'utf8'), readme);

    await f.engine.stop();
    f.engine = f.newEngine();
    await f.engine.start();
    assert.deepEqual(readdirSync(kept).sort(), files);
    const detail = await (await fetch(`${f.base}/api/items/${item.id}`)).json() as { outputs: { dir: string; files: string[]; stored: boolean } };
    assert.deepEqual([detail.outputs.dir, detail.outputs.files, detail.outputs.stored], [kept, files, true]);
    assert.equal(await (await fetch(`${f.base}/api/items/${item.id}/outputs/${encodeURIComponent(files[0])}`)).text(), 'png');
    assert.deepEqual(remote(), before);
  });

  await t.test('decision and design (D-193): options, their gate, the build and Accept end the item done with the folder kept; origin, its branches and the forge\'s PRs are untouched', async (t) => {
    const md = (...parts: string[]) => parts.join('\n\n') + '\n';
    const drafts: Record<string, (dir: string) => Record<string, string>[]> = {
      decision: (dir) => [
        { [`${dir}/README.md`]: md('# ADR', 'Status: Proposed', '## Context', 'c', '## Options', '### Option 1: a', 'a', '### Option 2: b', 'b', '## Recommendation', 'a') },
        { [`${dir}/README.md`]: md('# ADR', 'Status: Accepted', '## Context', 'c', '## Options', '### Option 1: a', 'a', '### Option 2: b', 'b', '## Decision', 'b', '## Consequences', 'x') },
      ],
      design: (dir) => [
        { [`${dir}/README.md`]: md('# UI', '### Option 1: a', 'a', '### Option 2: b', 'b', '## Recommendation', 'a'), [`${dir}/option-1.svg`]: '<svg/>', [`${dir}/option-2.svg`]: '<svg/>' },
        { [`${dir}/README.md`]: md('# UI', '## Chosen design', 'b', '## Routes and components', 'r', '## States', 's', '## Accessibility', 'a'), [`${dir}/wireframe.svg`]: '<svg/>' },
      ],
    };
    let template = 'decision';
    const script: Script = (c) => c.role === 'build' ? writes(drafts[template](outputDir(c.prompt))[(c.n - 1) % 2]) : defaultScript(c);
    const f = await setupFactory(t, { script });
    const remote = () => ({ log: gitOut(f.origin, ['log', '--format=%H %s', 'main']), heads: gitOut(f.origin, ['for-each-ref', 'refs/heads']), prs: JSON.stringify(f.gh().prs) });
    const before = remote();
    for (const [name, choice, files] of [['decision', 'decision', ['README.md']], ['design', 'design', ['README.md', 'option-1.svg', 'option-2.svg', 'wireframe.svg']]] as const) {
      template = name;
      const item = f.store.createItem({ title: `Pick a ${name}`, body: 'b', template: name, repository_id: f.repository.id });
      f.store.transitionItem(item.id, 'draft', 'ready');
      f.store.transitionItem(item.id, 'ready', 'queued');
      const gate = await openGate(f);
      assert.equal(gate.kind, choice);
      await f.decide(gate.id, 'approve', 'Option 2');
      const accept = await waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === 'accept'));
      const kept = join(f.state, 'outputs', String(item.id));
      assert.ok(accept.question.startsWith(`Accept the ${name} for #${item.id} Pick a ${name}?`), accept.question);
      const worktree = f.store.getRun(accept.run_id).worktree!;
      await f.decide(accept.id, 'approve');
      await waitFor(() => f.store.getRun(accept.run_id).status === 'completed' && !existsSync(worktree));
      assert.equal(f.store.getItem(item.id).status, 'done');
      assert.deepEqual(readdirSync(kept).sort(), files);
      assert.deepEqual(f.nodes(accept.run_id).map((n) => n.node), ['options', 'decision_gate', 'build', 'test', 'review', 'accept_gate', 'accept', 'retro']);
      assert.deepEqual(remote(), before);
      assert.deepEqual(f.store.listItems({}).map((i) => i.template).filter((x) => x === 'change'), []); // no Add to the repository: nothing queued
    }
  });

  await t.test('external (D-194): files put in the gate\'s folder are kept and the item is done; origin, its branches and the forge\'s PRs are untouched; a dependent\'s prompt lists the files', async (t) => {
    const f = await setupFactory(t);
    const remote = () => ({ log: gitOut(f.origin, ['log', '--format=%H %s', 'main']), heads: gitOut(f.origin, ['for-each-ref', 'refs/heads']), prs: JSON.stringify(f.gh().prs) });
    const before = remote();
    const item = f.store.createItem({ title: 'Mock the page', body: 'Draw it.', template: 'external', repository_id: f.repository.id });
    f.store.transitionItem(item.id, 'draft', 'ready');
    f.store.transitionItem(item.id, 'ready', 'queued');
    const dependent = f.store.createItem({ title: 'Build the page', body: 'b', repository_id: f.repository.id, depends_on: [item.id] });
    f.store.transitionItem(dependent.id, 'draft', 'ready');
    const gate = await openGate(f);
    assert.equal(gate.kind, 'human');
    const kept = join(f.state, 'outputs', String(item.id));
    assert.ok(gate.question.endsWith(`put the results in ${kept}/, then approve`), gate.question);
    // One file through the gate card's upload, one written straight into the folder.
    const up = await fetch(`${f.base}/api/gates/${gate.id}/folder/${encodeURIComponent('Page · desktop.png')}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'png' });
    assert.equal(up.status, 200, await up.clone().text());
    writeFileSync(join(kept, 'page mobile.html'), '<p>m</p>');
    const worktree = f.store.getRun(gate.run_id).worktree!;
    await f.decide(gate.id, 'approve');
    await waitFor(() => f.store.getRun(gate.run_id).status === 'completed' && !existsSync(worktree));
    assert.equal(f.store.getItem(item.id).status, 'done');
    assert.deepEqual(remote(), before);
    assert.deepEqual(readdirSync(kept).sort(), ['Page · desktop.png', 'page mobile.html']);

    f.store.transitionItem(dependent.id, 'ready', 'queued');
    const prompt = (await waitFor(() => f.prompts.find((p) => p.role === 'build'))).prompt;
    assert.ok(prompt.includes(`outputs: ${kept}/ — "Page · desktop.png", "page mobile.html"`), prompt);
  });

  await t.test('composition: a plan item splits into research, decision and change; each reaches the next through Finished outputs', async (t) => {
    const child = (title: string, template: string, depends_on: number[]) => ({ title, body: `**Do:** ${title}`, tier: 'light', template, depends_on });
    const plan = { summary: 'research, decide, build', children: [child('Survey the options', 'research', []), child('Pick an approach', 'decision', [0]), child('Build the approach', 'change', [1])] };
    const README = (...parts: string[]) => parts.join('\n\n') + '\n';
    const script: Script = (c) => {
      if (c.role === 'plan') return proposes(plan);
      if (c.role === 'review') return defaultScript(c);
      const dir = outputDir(c.prompt);
      switch (c.n) {
        case 1: return writes({ [`${dir}/README.md`]: README('# Survey', '## Question', 'q', '## Findings', 'f', '## Options and implications', 'o', '## Confidence and unknowns', 'u', '## Recommendation', 'r') });
        case 2: return writes({ [`${dir}/README.md`]: README('# ADR', 'Status: Proposed', '## Context', 'c', '## Options', '### Option 1: a', 'a', '### Option 2: b', 'b', '## Recommendation', 'a') });
        case 3: return writes({ [`${dir}/README.md`]: README('# ADR', 'Status: Accepted', '## Context', 'c', '## Options', '### Option 1: a', 'a', '### Option 2: b', 'b', '## Decision', 'b', '## Consequences', 'x') });
        default: return defaultScript(c);
      }
    };
    const f = await setupFactory(t, { script });
    const parent = f.store.createItem({ title: 'compose', body: 'b', template: 'plan', repository_id: f.repository.id });
    f.store.transitionItem(parent.id, 'draft', 'ready');
    f.store.transitionItem(parent.id, 'ready', 'queued');
    await f.decide((await openGate(f)).id, 'approve');
    const kids = await waitFor(() => { const k = f.store.getChildren(parent.id); return k.length === 3 ? k : null; });
    assert.deepEqual(kids.map((k) => k.template), ['research', 'decision', 'change']);
    assert.deepEqual(kids.map((k) => f.store.getDeps(k.id).map((d) => d.id)), [[], [kids[0].id], [kids[1].id]]);
    assert.equal(await main(['start', String(parent.id), '--port', String(f.port)]), 0);

    const nextGate = (kind: string) => waitFor(() => f.store.listGates({ open: true }).find((g) => g.kind === kind));
    const inMain = () => gitOut(f.origin, ['ls-tree', '-r', '--name-only', 'main']); // the bare origin: no fetch racing the daemon's
    const build = async (n: number) => (await waitFor(() => f.prompts.find((p) => p.role === 'build' && p.n === n))).prompt;

    const rg = await nextGate('accept'); // D-179, D-193: an Accept gate, no PR
    assert.equal(rg.pr_number ?? null, null);
    const research = outputDir(await build(1));
    // The API shows the folder from the checked commit, so a later change in the worktree does not alter what Accept keeps.
    const api = async (path: string, init?: RequestInit) => fetch(`${f.base}${path}`, init);
    const view = (await (await api('/api/gates?open=1')).json() as { id: number; document?: { dir: string; readme: string | null; files: { path: string }[] } }[]).find((g) => g.id === rg.id)!;
    assert.equal(view.document!.dir, research);
    assert.ok(view.document!.readme!.startsWith('# Survey'));
    const readme = await (await api(`/api/gates/${rg.id}/files/README.md`)).text();
    writeFileSync(join(f.store.getRun(rg.run_id).worktree!, research, 'README.md'), 'changed after the gate\n');
    assert.equal(await (await api(`/api/gates/${rg.id}/files/README.md`)).text(), readme);
    await f.decide(rg.id, 'approve');
    const kept = join(f.state, 'outputs', String(kids[0].id));
    await waitFor(() => f.store.getItem(kids[0].id).status === 'done');
    assert.equal(readFileSync(join(kept, 'README.md'), 'utf8'), readme);
    assert.ok(!inMain().includes(`${research}/README.md`)); // D-191: nothing committed
    assert.equal(f.git(['ls-remote', 'origin', f.store.listRuns({ item_id: kids[0].id })[0].branch!]), ''); // never pushed

    const dg = await nextGate('decision');
    assert.ok(dg.recommendation!.includes('### Option 2: b'));
    await f.decide(dg.id, 'approve', 'Option 2');
    await f.decide((await nextGate('accept')).id, 'approve'); // decision (D-193): kept, not committed
    const decisionPrompt = await build(3);
    const decision = outputDir(decisionPrompt);
    assert.ok(decisionPrompt.includes(`outputs: ${kept}/ — README.md`), 'the kept research output is listed by its absolute path');
    assert.ok(decisionPrompt.includes('Option 2'), 'the note reaches the build');
    const keptDecision = join(f.state, 'outputs', String(kids[1].id));
    await waitFor(() => f.store.getItem(kids[1].id).status === 'done');
    assert.ok(!inMain().includes(`${decision}/README.md`));

    await f.decide((await nextGate('merge')).id, 'approve'); // change
    const changePrompt = await build(4);
    for (const dir of [kept, keptDecision]) assert.ok(changePrompt.includes(`outputs: ${dir}/ — README.md`), dir);
    await f.decide((await nextGate('feature')).id, 'approve'); // D-196: the feature branch lands on main through one PR
    await waitFor(() => f.store.getItem(parent.id).status === 'done');
    assert.deepEqual(f.store.getChildren(parent.id).map((k) => k.status), ['done', 'done', 'done']);
  });
});
