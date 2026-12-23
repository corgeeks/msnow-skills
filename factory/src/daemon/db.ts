import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const MIGRATIONS: string[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE work_items (
  id          INTEGER PRIMARY KEY,
  parent_id   INTEGER REFERENCES work_items(id),
  type        TEXT NOT NULL DEFAULT 'task',
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  spec_path   TEXT,
  tier        TEXT CHECK (tier IN ('heavy','standard','light')),
  test_cmd    TEXT,
  priority    INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft','ready','queued','active','blocked','done','cancelled')),
  source_ref  TEXT UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE item_deps (
  item_id       INTEGER NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  depends_on_id INTEGER NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, depends_on_id),
  CHECK (item_id <> depends_on_id)
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES work_items(id),
  template TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
         CHECK (status IN ('pending','running','paused','completed','failed','cancelled')),
  branch TEXT, worktree TEXT, pr_number INTEGER, pr_url TEXT, head_sha TEXT,
  cost_usd REAL NOT NULL DEFAULT 0, started_at TEXT, ended_at TEXT,
  UNIQUE (item_id, attempt)
);
CREATE TABLE node_runs (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  iteration INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending'
         CHECK (status IN ('pending','running','completed','failed','skipped')),
  model TEXT, session_file TEXT, cost_usd REAL NOT NULL DEFAULT 0, output TEXT,
  started_at TEXT, ended_at TEXT,
  UNIQUE (run_id, node, iteration)
);
CREATE TABLE gates (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- v0: 'merge' | 'failure'; free text so sf12 needs no migration
  question TEXT NOT NULL, recommendation TEXT,
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at TEXT, decision TEXT CHECK (decision IN ('approve','reject')), note TEXT
);
CREATE INDEX gates_open ON gates(run_id) WHERE closed_at IS NULL;
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER, run_id INTEGER, node TEXT,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE retros (
  run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  failures TEXT NOT NULL DEFAULT '[]', findings TEXT NOT NULL DEFAULT '[]',
  rework_count INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  duration_s INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT ''
);`,
  // v2: gates.decision gains 'override'. SQLite cannot alter a CHECK, so rebuild the table (nothing references gates).
  `CREATE TABLE gates_new (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  kind TEXT NOT NULL,
  question TEXT NOT NULL, recommendation TEXT,
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at TEXT, decision TEXT CHECK (decision IN ('approve','reject','override')), note TEXT
);
INSERT INTO gates_new (id, run_id, node, kind, question, recommendation, opened_at, closed_at, decision, note)
  SELECT id, run_id, node, kind, question, recommendation, opened_at, closed_at, decision, note FROM gates;
DROP TABLE gates;
ALTER TABLE gates_new RENAME TO gates;
CREATE INDEX gates_open ON gates(run_id) WHERE closed_at IS NULL;`,
  // v3: work_items.template. No CHECK: allowed values live in TEMPLATES (app code), so a new template needs no migration.
  `ALTER TABLE work_items ADD COLUMN template TEXT NOT NULL DEFAULT 'change';`,
  // v4: work_items.closed_at (opened = created_at). Backfill: the latest item.updated event that moved the item
  // into its current closed status (data.status matches and data.from differs, so same-status writes are not closes), else updated_at.
  `ALTER TABLE work_items ADD COLUMN closed_at TEXT;
UPDATE work_items SET closed_at = coalesce(
  (SELECT e.at FROM events e WHERE e.item_id = work_items.id AND e.type = 'item.updated'
     AND json_extract(e.data, '$.status') = work_items.status
     AND json_extract(e.data, '$.from') IS NOT json_extract(e.data, '$.status')
     ORDER BY e.seq DESC LIMIT 1),
  updated_at)
WHERE status IN ('done', 'cancelled');`,
  // v5: projects (key format ^[A-Z][A-Z0-9]{1,9}$ is checked in app code; the CHECK only guards the first letter)
  // and per-project item labels KEY-n. ids stay the primary identity; project_seq is unique per project.
  // last_seq is the highest seq ever issued in the project, so keys are never reused: after FAC-1 moves out of an
  // otherwise empty project the next item is FAC-2 (not COALESCE(MAX(project_seq), 0) + 1, which would reissue FAC-1).
  `CREATE TABLE projects (
  key         TEXT PRIMARY KEY CHECK (key GLOB '[A-Z]*'),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  last_seq    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
ALTER TABLE work_items ADD COLUMN project_key TEXT REFERENCES projects(key);
ALTER TABLE work_items ADD COLUMN project_seq INTEGER;
CREATE UNIQUE INDEX work_items_project_seq ON work_items(project_key, project_seq) WHERE project_key IS NOT NULL;`,
  // v6: gate artifacts (D-112). Rows only; the bytes live in the gitignored blob store .factory/artifacts/blobs/<sha256>.
  `CREATE TABLE gate_artifacts (
  id      INTEGER PRIMARY KEY,
  gate_id INTEGER NOT NULL REFERENCES gates(id) ON DELETE CASCADE,
  name    TEXT NOT NULL,
  mime    TEXT NOT NULL,
  size    INTEGER NOT NULL,
  sha256  TEXT NOT NULL,
  UNIQUE (gate_id, name)
);`,
  // v7: node_runs.profiles (D-129), a JSON array of applied session profile names, so a retro can tell which profiles ran.
  `ALTER TABLE node_runs ADD COLUMN profiles TEXT;`,
  // v8: gates.decision gains 'changes' (D-119): rebuild as in v2. gate_artifacts now references gates, and DROP TABLE
  // cascades its implicit DELETE (foreign_keys is ON and cannot change inside the migration's transaction), so the
  // artifact rows are parked in a temp table and restored once the new gates table holds the same ids.
  // Historic plan-gate rejects all meant re-plan, which is now 'changes'.
  `CREATE TEMP TABLE gate_artifacts_keep AS SELECT * FROM gate_artifacts;
CREATE TABLE gates_new (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  kind TEXT NOT NULL,
  question TEXT NOT NULL, recommendation TEXT,
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at TEXT, decision TEXT CHECK (decision IN ('approve','reject','override','changes')), note TEXT
);
INSERT INTO gates_new (id, run_id, node, kind, question, recommendation, opened_at, closed_at, decision, note)
  SELECT id, run_id, node, kind, question, recommendation, opened_at, closed_at, decision, note FROM gates;
DROP TABLE gates;
ALTER TABLE gates_new RENAME TO gates;
CREATE INDEX gates_open ON gates(run_id) WHERE closed_at IS NULL;
INSERT INTO gate_artifacts SELECT * FROM temp.gate_artifacts_keep;
DROP TABLE temp.gate_artifacts_keep;
UPDATE gates SET decision = 'changes' WHERE kind = 'plan' AND decision = 'reject';`,
  // D-174b: an item's own base branch (null = its nearest ancestor's, else config git.baseBranch), and the one a run was cut from.
  `ALTER TABLE work_items ADD COLUMN base_branch TEXT;
ALTER TABLE runs ADD COLUMN base_branch TEXT;`,
  // D-175: the repository registry; items and runs name a repository (both nullable, so a pre-D-175 database keeps its rows).
  `CREATE TABLE repositories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
ALTER TABLE work_items ADD COLUMN repository_id INTEGER REFERENCES repositories(id);
ALTER TABLE runs ADD COLUMN repository_id INTEGER REFERENCES repositories(id);`,
  // D-193, D-194: an Accept or human gate's Add to the repository choice.
  `ALTER TABLE gates ADD COLUMN add_to_repo INTEGER NOT NULL DEFAULT 0 CHECK (add_to_repo IN (0, 1));`,
  // D-195: a plan gate's chosen landing (NULL: the default; '': each repository's base branch; else that branch), and the repositories in which
  // the factory created an item's base branch (a JSON array of names; NULL: none, the branch is the person's).
  `ALTER TABLE gates ADD COLUMN branch TEXT;
ALTER TABLE work_items ADD COLUMN feature_branch TEXT;`,
];

export function schemaVersion(db: DatabaseSync): number {
  const hasMeta = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`).get();
  if (!hasMeta) return 0;
  const row = db.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string } | undefined;
  return row ? Number(row.value) : 0;
}

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  for (let v = schemaVersion(db); v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(v + 1));
    });
  }
  return db;
}

let savepoints = 0;

/** BEGIN IMMEDIATE … COMMIT; nested calls use SAVEPOINTs. Rolls back and rethrows on error. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    const sp = `sp_${++savepoints}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const r = fn();
      db.exec(`RELEASE ${sp}`);
      return r;
    } catch (e) {
      db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}
