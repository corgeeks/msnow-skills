import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, openDb, schemaVersion, snapshot, tx } from './db.ts';

const tmp = () => mkdtempSync(join(tmpdir(), "factory-db-'q"));
const count = (db: DatabaseSync, t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;

test('migrations apply once; reopen is a no-op', () => {
  const path = join(tmp(), 'nested', 'f.db');
  openDb(path).close();
  const db = openDb(path);
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  db.close();
});

test('v2 migration keeps gates and allows decision override', () => {
  const path = join(tmp(), 'f.db');
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0]);
  old.exec(`INSERT INTO meta VALUES ('schema_version', '1');
    INSERT INTO work_items (id, title) VALUES (1, 't');
    INSERT INTO runs (id, item_id, template, attempt) VALUES (1, 1, 'change', 1);
    INSERT INTO gates (id, run_id, node, kind, question, decision, closed_at) VALUES (5, 1, 'test', 'failure', 'q', 'approve', 'x'), (6, 1, 'merge_gate', 'merge', 'q', NULL, NULL)`);
  old.close();
  const db = openDb(path);
  assert.deepEqual(db.prepare('SELECT id, decision FROM gates ORDER BY id').all().map((r) => ({ ...r })), [{ id: 5, decision: 'approve' }, { id: 6, decision: null }]);
  db.prepare(`UPDATE gates SET decision = 'override' WHERE id = 6`).run();
  assert.throws(() => db.prepare(`UPDATE gates SET decision = 'bogus' WHERE id = 6`).run());
  assert.equal(count(db, 'sqlite_master WHERE name = \'gates_open\''), 1);
  db.close();
});

test('tx commits, rolls back, and nests via savepoint', () => {
  const db = openDb(join(tmp(), 'f.db'));
  const ins = (t: string) => db.prepare(`INSERT INTO work_items (title) VALUES (?)`).run(t);
  tx(db, () => { ins('a'); });
  assert.throws(() => tx(db, () => { ins('b'); throw new Error('x'); }), /x/);
  tx(db, () => {
    ins('c');
    assert.throws(() => tx(db, () => { ins('d'); throw new Error('inner'); }));
  });
  assert.deepEqual(db.prepare('SELECT title FROM work_items ORDER BY id').all().map((r) => r.title), ['a', 'c']);
  assert.equal(db.isTransaction, false);
});

test('snapshot produces a standalone copy and overwrites', () => {
  const dir = tmp();
  const db = openDb(join(dir, 'live.db'));
  const dest = join(dir, 'snap.db');
  db.prepare(`INSERT INTO work_items (title) VALUES ('a')`).run();
  snapshot(db, dest);
  db.prepare(`INSERT INTO work_items (title) VALUES ('b')`).run();
  snapshot(db, dest);
  const ro = new DatabaseSync(dest, { readOnly: true });
  assert.equal(count(ro, 'work_items'), 2);
  assert.equal(count(ro, 'events'), count(db, 'events'));
  assert.equal((ro.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'delete');
  ro.close();
  for (const s of ['-wal', '-shm', '.tmp']) assert.equal(existsSync(dest + s), false, s);
});

test('v3 migration defaults existing work items to the change template', () => {
  const path = join(tmp(), 'f.db');
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS[0]);
  old.exec(MIGRATIONS[1]);
  old.exec(`INSERT INTO meta VALUES ('schema_version', '2'); INSERT INTO work_items (id, title) VALUES (1, 't')`);
  old.close();
  const db = openDb(path);
  assert.equal((db.prepare('SELECT template FROM work_items WHERE id = 1').get() as { template: string }).template, 'change');
  db.close();
});

test('v4 migration backfills closed_at for done and cancelled items from their closing event', () => {
  const path = join(tmp(), 'f.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.slice(0, 3)) old.exec(m);
  old.exec(`INSERT INTO meta VALUES ('schema_version', '3');
    INSERT INTO work_items (id, title, status, created_at, updated_at) VALUES
      (1, 'done via event', 'done', 'c', 'u'),
      (2, 'cancelled, reopened, cancelled again', 'cancelled', 'c', 'u'),
      (3, 'done, no event', 'done', 'c', 'u3'),
      (4, 'ready', 'ready', 'c', 'u4'),
      (5, 'done, only a same-status event', 'done', 'c', 'u5');
    INSERT INTO events (item_id, type, data, at) VALUES
      (1, 'item.updated', '{"status":"active","from":"ready"}', 'a1'),
      (1, 'item.updated', '{"status":"done","from":"active"}', 'd1'),
      (1, 'item.updated', '{"status":"done","from":"done"}', 'd2'),
      (2, 'item.updated', '{"status":"cancelled","from":"active"}', 'x1'),
      (2, 'item.updated', '{"status":"ready","from":"cancelled"}', 'r2'),
      (2, 'item.updated', '{"status":"cancelled","from":"ready"}', 'x2'),
      (5, 'item.updated', '{"status":"done","from":"done"}', 's5');`);
  old.close();
  const db = openDb(path);
  assert.deepEqual(db.prepare('SELECT id, closed_at FROM work_items ORDER BY id').all().map((r) => ({ ...r })), [
    { id: 1, closed_at: 'd1' }, { id: 2, closed_at: 'x2' }, { id: 3, closed_at: 'u3' }, { id: 4, closed_at: null },
    { id: 5, closed_at: 'u5' }]);
  db.close();
});

test('v5 migration adds projects and per-project seq to existing work items', () => {
  const path = join(tmp(), 'f.db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.slice(0, 4)) old.exec(m);
  old.exec(`INSERT INTO meta VALUES ('schema_version', '4'); INSERT INTO work_items (id, title) VALUES (1, 't')`);
  old.close();
  const db = openDb(path);
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  assert.deepEqual({ ...db.prepare('SELECT project_key, project_seq FROM work_items WHERE id = 1').get() }, { project_key: null, project_seq: null });
  db.exec(`INSERT INTO projects (key, name) VALUES ('FAC', 'Factory'); INSERT INTO work_items (title, project_key, project_seq) VALUES ('a', 'FAC', 1)`);
  assert.throws(() => db.exec(`INSERT INTO work_items (title, project_key, project_seq) VALUES ('b', 'FAC', 1)`), /UNIQUE/);
  assert.throws(() => db.exec(`INSERT INTO work_items (title, project_key, project_seq) VALUES ('c', 'NOPE', 1)`), /FOREIGN KEY/);
  assert.throws(() => db.exec(`INSERT INTO projects (key, name) VALUES ('fac', 'lower')`), /CHECK/);
  db.exec(`INSERT INTO work_items (title) VALUES ('d'), ('e')`); // the unique index is partial: many items without a project
  db.close();
});

test('v8 migration allows decision changes, rewrites plan rejects, and keeps gate artifacts and the open index', () => {
  const path = join(tmp(), 'f.db');
  const old = new DatabaseSync(path);
  old.exec('PRAGMA foreign_keys=ON');
  for (const m of MIGRATIONS.slice(0, 7)) old.exec(m);
  old.exec(`INSERT INTO meta VALUES ('schema_version', '7');
    INSERT INTO work_items (id, title) VALUES (1, 't');
    INSERT INTO runs (id, item_id, template, attempt) VALUES (1, 1, 'plan', 1);
    INSERT INTO gates (id, run_id, node, kind, question, decision, closed_at) VALUES
      (1, 1, 'plan_gate', 'plan', 'q', 'reject', 'x'), (2, 1, 'plan_gate', 'plan', 'q', 'approve', 'x'),
      (3, 1, 'merge_gate', 'merge', 'q', 'reject', 'x'), (4, 1, 'build', 'failure', 'q', 'reject', 'x'), (5, 1, 'plan_gate', 'plan', 'q', NULL, NULL);
    INSERT INTO gate_artifacts (id, gate_id, name, mime, size, sha256) VALUES (9, 3, 'changes.diff', 'text/x-diff', 1, 'abc')`);
  old.close();
  const db = openDb(path);
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  assert.deepEqual(db.prepare('SELECT id, decision FROM gates ORDER BY id').all().map((r) => ({ ...r })),
    [{ id: 1, decision: 'changes' }, { id: 2, decision: 'approve' }, { id: 3, decision: 'reject' }, { id: 4, decision: 'reject' }, { id: 5, decision: null }]);
  db.prepare(`UPDATE gates SET decision = 'changes' WHERE id = 5`).run();
  assert.throws(() => db.prepare(`UPDATE gates SET decision = 'bogus' WHERE id = 5`).run(), /CHECK/);
  assert.equal(count(db, 'sqlite_master WHERE name = \'gates_open\''), 1);
  assert.deepEqual({ ...db.prepare('SELECT gate_id, name FROM gate_artifacts').get() }, { gate_id: 3, name: 'changes.diff' });
  assert.throws(() => db.exec(`INSERT INTO gate_artifacts (gate_id, name, mime, size, sha256) VALUES (99, 'x', 'text/plain', 1, 'a')`), /FOREIGN KEY/);
  db.exec('DELETE FROM gates WHERE id = 3');
  assert.equal(count(db, 'gate_artifacts'), 0); // the cascade still points at the rebuilt table
  assert.equal(count(db, 'sqlite_temp_master'), 0);
  db.close();
});
