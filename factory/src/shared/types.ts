export const ITEM_STATUSES = ['draft', 'ready', 'queued', 'active', 'blocked', 'done', 'cancelled'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const RUN_STATUSES = ['pending', 'running', 'paused', 'completed', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const NODE_STATUSES = ['pending', 'running', 'completed', 'failed', 'skipped'] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];
export const TIERS = ['heavy', 'standard', 'light'] as const;
export type Tier = (typeof TIERS)[number];
/** Run templates. Validated in app code, not by a DB CHECK, so adding one needs no migration. */
export const TEMPLATES = ['change', 'plan', 'learn', 'research', 'decision', 'design', 'external', 'feature'] as const;
export type Template = (typeof TEMPLATES)[number];
/** The templates an item may be given; `feature` runs only on a plan item the engine finishes (D-196). */
export const ITEM_TEMPLATES = TEMPLATES.filter((t) => t !== 'feature');
export type GateDecision = 'approve' | 'reject' | 'override' | 'changes';
/** What a client sends to decide a gate; the Gate actions table (architecture.md section 5) maps it to a `GateDecision`. */
export type Direction = 'forward' | 'back' | 'stop';
export type EventType =
  | 'item.created' | 'item.updated' | 'run.created' | 'run.updated' | 'project.created' | 'repository.created' | 'repository.deleted'
  | 'node.updated' | 'gate.opened' | 'gate.closed' | 'retro.recorded' | 'main.red' | 'main.green' | 'branch.red' | 'branch.green' | 'session.denied';

/** A registered repository (D-175): `path` is the realpath of its main worktree. */
export interface Repository { id: number; name: string; path: string; created_at: string }
/** Repository names are one safe path segment: later work uses them as a directory name (`repos/<name>`). */
export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Project keys: validated in app code (the DB CHECK only guards the first letter). */
export const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;
/** `last_seq`: highest `project_seq` ever issued in the project (labels are never reissued). */
export interface Project { key: string; name: string; description: string; last_seq: number; created_at: string }
export interface ProjectSummary extends Project { counts: Partial<Record<ItemStatus, number>> }   // GET /api/projects

export interface WorkItem {
  id: number; parent_id: number | null; type: string; title: string; body: string;
  spec_path: string | null; tier: Tier | null; test_cmd: string | null; priority: number;
  template: Template; status: ItemStatus; source_ref: string | null; created_at: string; updated_at: string; closed_at: string | null;
  /** Label `KEY-n` = `${project_key}-${project_seq}`; both null without a project. The id stays the identity. */
  project_key: string | null; project_seq: number | null;
  /** The branch of `origin` this item and its descendants are built from and merged into; null = the nearest ancestor's, else `config.git.baseBranch`. */
  base_branch: string | null;
  /** The registered repository this item lands in (D-175); `repository` is its name. Both null when none is set. */
  repository_id: number | null; repository: string | null;
  /** D-195: the repositories (a JSON array of names) in which the factory created `base_branch` when a plan gate created children; null when it created it nowhere. */
  feature_branch: string | null;
}
export interface Run {
  id: number; item_id: number; template: string; attempt: number; status: RunStatus;
  branch: string | null; worktree: string | null; pr_number: number | null; pr_url: string | null; head_sha: string | null;
  cost_usd: number; started_at: string | null; ended_at: string | null;
  /** The base branch the run was cut from, fixed at dispatch; null = `config.git.baseBranch`. */
  base_branch: string | null;
  /** The item's repository, copied when the run is created. */
  repository_id: number | null; repository: string | null;
}
export interface NodeRun {
  id: number; run_id: number; node: string; iteration: number; status: NodeStatus;
  model: string | null; session_file: string | null; cost_usd: number; output: string | null;
  /** D-129: JSON array of the session profile names applied to this attempt; null if the node ran no profile-aware session. */
  profiles: string | null;
  started_at: string | null; ended_at: string | null;
}
export interface Gate {
  id: number; run_id: number; node: string; kind: string; question: string;
  recommendation: string | null; opened_at: string; closed_at: string | null;
  decision: GateDecision | null; note: string | null;
  /** D-193, D-194: 1 when an Accept or human gate went forward with Add to the repository; 0 otherwise. Absent only on a gate built outside the store. */
  add_to_repo?: 0 | 1;
  /** D-195: a plan gate's Create children landing: null for the default, '' for each repository's base branch, else that branch. Absent only on a gate built outside the store. */
  branch?: string | null;
}
// Cost gates are failure gates told apart by this question prefix; they must not raise the build/review attempt budgets.
export const costGatePrefix = (itemId: number) => `Item #${itemId} has spent $`;
export const isCostGate = (g: Gate) => g.kind === 'failure' && /^Item #\d+ has spent \$/.test(g.question);
/** A gate with its run's PR; pr_url is null until the run opens one. */
/** A file attached to a gate (D-112); served by GET /api/artifacts/:id. */
export interface GateArtifact { id: number; gate_id: number; name: string; mime: string; size: number; sha256: string }
export interface GateWithPr extends Gate { pr_number: number | null; pr_url: string | null; artifacts: GateArtifact[] }
/** The files a person has put in an open human gate's folder (D-124a); `dir` is absolute, names are relative to it. `base`: the route its files are served under (D-194: the item's kept folder; none for a worktree folder from before D-194). */
export interface GateFolder { dir: string; files: { name: string; size: number }[]; base?: string }
/** One entry of an open gate's `actions` (GET /api/gates, GET /api/runs/:id). `eligible` is false only for a forward the daemon would refuse, with its `reason`. */
export interface GateActionView {
  direction: Direction; label: string; decision: GateDecision; eligible: boolean; reason?: string;
  consequence: string; note: string; noteRequired: boolean;
}
/**
 * D-179: a research gate's document, read from the commit its round checked: the folder, that commit, `README.md` (null when missing or over 256 KiB)
 * and the folder's other regular files (paths relative to `dir`), each served by GET /api/gates/:id/files/<path>.
 */
export interface GateDocument { dir: string; head_sha: string; readme: string | null; files: { path: string; size: number }[] }
/** A gate as the API returns it: `actions` while open (empty for a learn gate), `taken` once closed; a research gate's `document` while its commit is on this clone. */
/** `landing` (D-195): an open plan gate's default for Create children, the branch (null: each repository's base branch); absent on a plan gate opened before D-195. */
export interface GateView extends GateWithPr { actions?: GateActionView[]; taken?: { direction: Direction; label: string }; document?: GateDocument; landing?: { branch: string | null } }
export interface FactoryEvent {
  seq: number; item_id: number | null; run_id: number | null; node: string | null;
  type: EventType; data: Record<string, unknown>; at: string;
}
/** Health of `origin/main` under `config.defaultTestCmd`; in GET /api/health as `main` (null until a change item first needs it, D-46a). */
export interface MainHealth { sha: string; status: 'green' | 'red'; checked_at: string }
/** A feature branch the factory created, checked as main is (D-197): in GET /api/health under its repository once a change child first needed it. */
export interface BranchHealth extends MainHealth { branch: string }
/** `GET /api/health`'s `repositories` (D-175): each registered repository's main health (null until its first check), its checked feature branches (D-197), and why it is down. */
export interface RepositoryHealth { name: string; path: string; main: MainHealth | null; branches: BranchHealth[]; error?: string }
export interface Activity { run_id: number; node: string; text: string; at: string } // transient, never persisted
export interface BatchItem {          // POST /api/items/batch input (import + CLI)
  ref: string; parent_ref?: string; depends_on_refs?: string[];
  type?: string; title: string; body?: string; spec_path?: string | null; tier?: Tier | null;
  test_cmd?: string | null; priority?: number; template?: Template; status?: ItemStatus; source_ref?: string | null;
  project_key?: string | null;   // absent/null: inherit the parent's project
  base_branch?: string | null;   // absent/null: the nearest ancestor's, else the repository's
  repository_id?: number | null; // absent/null: inherit the parent's (the API takes `repository`, a name, and resolves it)
}
export interface BatchResult { ids: Record<string, number>; created: string[]; skipped: string[] }
export interface ItemSummary extends WorkItem { open_deps: number }   // GET /api/items
/**
 * `outputs`: the item's folder with its files (sorted, at most 50; `more` counts the rest) and README.md text (capped at 256 KiB), or null when it has none.
 * `stored`: the folder the factory keeps (D-191), `dir` absolute, its files served by GET /api/items/:id/outputs/<path>; else a committed folder on main (D-126), `dir` repo-relative.
 */
export interface ItemOutputs { dir: string; files: string[]; more: number; readme: string | null; stored: boolean }
/** `base`: the branch of `origin` a run of this item would be cut from and merged into, and whether it is the item's `own`, `inherited` from an ancestor, or the `repository` default. */
export interface ItemDetail { item: WorkItem; deps: WorkItem[]; dependents: WorkItem[]; children: WorkItem[]; runs: Run[]; outputs: ItemOutputs | null; base?: { branch: string; from: 'own' | 'inherited' | 'repository' } }
export interface RunDetail { run: Run; node_runs: NodeRun[]; gates: GateView[] }
export type ActiveRun = RunDetail & { item: WorkItem }   // GET /api/runs/active: runs in pending|running|paused, by id
export interface Retro {
  run_id: number; failures: string[]; findings: string[]; rework_count: number;
  cost_usd: number; duration_s: number; notes: string;
}
/** D-129: a session profile; the ones whose `match` fits a node run add skills, extensions and persona files to its omp session. A missing matcher matches anything. */
export interface SessionProfile {
  name: string;
  match: { nodes?: string[]; types?: string[]; projects?: string[] };
  skills?: string[];
  extensions?: string[];  // paths, repo-relative or absolute
  append?: string[];      // paths of persona/guidance markdown, repo-relative or absolute
}
/** Per user (D-175): the user config file. */
export interface MachineConfig {
  port: number;
  roles: {
    planner: string;
    executor: Record<Tier, string>;
    reviewer: Record<string, string>; // author model family -> reviewer model
  };
  caps: { sessionMinutes: number; sessionCostUsd: number; itemCostUsd: Record<Tier, number> };
  loop: { maxBuildAttempts: number; maxParallel: number };
}
/** Per repository (D-175): `.factory/config.json`, overlaid by `config.local.json`. */
export interface RepoConfig {
  /** `baseBranch`: the branch of `origin` that runs are cut from, PRs are opened against and merged into. */
  git: { baseBranch: string };
  defaultTestCmd: string;
  /** Repo-relative path of the architecture doc the prompts point agents at; null omits those references. */
  architectureDoc: string | null;
  /** Session profiles (D-129); the committed and local arrays are concatenated, committed first. */
  sessions: SessionProfile[];
}
/** What the daemon and its consumers use: the user config and the repository's config together. */
export type Config = MachineConfig & RepoConfig;
