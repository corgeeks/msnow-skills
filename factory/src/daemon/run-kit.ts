import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, existsSync, fstatSync, lstatSync, openSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ingest, symlinked } from './artifacts.ts';
import { git } from './git.ts';
import { resolveProfiles } from './profiles.ts';
import { computeRetro } from './retro.ts';
import { ConflictError, type NodeRunPatch, type Store } from './store.ts';
import type { ChangeContext } from './template-change.ts';
import { costGatePrefix, isCostGate, type Config, type Gate, type ItemStatus, type NodeRun, type Run, type RunStatus, type Tier, type WorkItem } from '../shared/types.ts';

// Shared by every template runner: cost cap, gate history helpers, the per-run kit, and the re-entrant driver with fail-fast (D-41).

export const now = () => new Date().toISOString();
export const STOP = Symbol('stopped');

/** D-41: a failing run hands its item back as `ready` if it is `active`, or `blocked` with no open gate on the run (its gate was already decided). */
export function releaseItem(store: Store, runId: number): void {
  const { item_id } = store.getRun(runId);
  const { status } = store.getItem(item_id);
  if (status === 'active' || (status === 'blocked' && store.listGates({ run_id: runId, open: true }).length === 0)) store.transitionItem(item_id, status, 'ready');
}

/** Message for a thrown value; String() itself can throw (e.g. `Object.create(null)`). */
export function errorMessage(e: unknown): string {
  try { return String(e instanceof Error ? e.message : e); } catch { return 'unknown error'; }
}

export const latest = (gates: Gate[]) => gates.reduce<Gate | undefined>((m, g) => (!m || g.id > m.id ? g : m), undefined);
// Closed gates' notes in order with their decision; identical text goes to every prompt that carries them.
export const humanNotes = (gates: Gate[]) => gates.filter((g) => g.decision && g.note)
  .sort((a, b) => a.id - b.id).map((g) => `- (${g.kind} gate, ${g.decision}) ${g.note}`).join('\n');

// Spend and cap are compared in whole micro-dollars: float sums (ten $0.01 → 0.0999…) must not miss the cap, fractional-cent caps must survive.
const micros = (usd: number) => Math.round(usd * 1e6);
const spent = (usd: number) => String(micros(usd) / 1e6); // the exact value enforced, e.g. 0.0200000001 → 0.02

/**
 * itemCost: spend across all of the item's runs; tier: the item's tier (null → standard);
 * approvedSpend: the highest spend recorded in an approved cost gate's question across the item's runs (0 if none) — the cap then becomes that spend + the tier cap (D-53).
 */
export interface StepInput { run: Run; nodeRuns: NodeRun[]; gates: Gate[]; retro: boolean; config: Config; itemCost: number; tier: Tier | null; approvedSpend: number }

/** Spend a cost gate was opened at, read back from its question (`… has spent $<x> (cap …`), so no schema change is needed. */
export function costGateSpend(g: Gate): number {
  const x = Number(/ has spent \$(\S+) \(cap /.exec(g.question)?.[1]);
  if (!Number.isFinite(x)) throw new Error(`cost gate ${g.id}: unreadable spend in "${g.question}"`);
  return x;
}

/** The cost-gate step that replaces a session at `node` once the item's spend reaches its cap; undefined below it. */
export function costGate<N extends string>(i: StepInput, node: N): { kind: 'open_cost_gate'; node: N; spent: number; cap: number } | undefined {
  // At least one micro-dollar of headroom: a sub-micro tier cap would otherwise round to the spend it was approved at and gate again at once.
  const cap = micros(i.approvedSpend) + Math.max(1, micros(i.config.caps.itemCostUsd[i.tier ?? 'standard']));
  return micros(i.itemCost) >= cap ? { kind: 'open_cost_gate', node, spent: i.itemCost, cap: cap / 1e6 } : undefined;
}

const MAX_APPEND = 64 * 1024;
const CUT_NOTE = '\n\n[append text truncated at 64 KiB]';
const INHERITED_NOTE = '\n\n[inherited append text truncated]';
/** Kept free for `INHERITED_NOTE` and the two newlines after the inherited text, whenever an inherited APPEND_SYSTEM.md may need to be cut. */
const INHERITED_RESERVE = Buffer.byteLength(INHERITED_NOTE) + 2;

/** `text` cut to `max` bytes including a closing note; unchanged if it fits, empty if not even the note fits. A multi-byte character split by the cut is dropped. */
function cutTo(text: string, max: number, note: string): string {
  const b = Buffer.from(text);
  if (b.length <= max) return text;
  const keep = max - Buffer.byteLength(note);
  return keep >= 0 ? b.subarray(0, keep).toString().replace(/\uFFFD$/, '') + note : '';
}
export const capAppend = (text: string) => cutTo(text, MAX_APPEND, CUT_NOTE);

/** The first `max` bytes of a regular file as text (anything else throws). A cut inside a multi-byte character yields U+FFFD at the very end, which `capAppend` then drops with the rest of the overflow. */
async function readHead(path: string, max: number): Promise<string> {
  // Nonblocking: a named pipe without a writer must not hang the open before the session timeout exists.
  const fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await fh.stat()).isFile()) throw new Error(`session profile file is not a regular file: ${path}`);
    // A short read is not EOF: read until EOF or `max` bytes.
    const buf = Buffer.alloc(max);
    let n = 0;
    while (n < max) {
      const { bytesRead } = await fh.read(buf, n, max - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return buf.toString('utf8', 0, n);
  } finally { await fh.close(); }
}

/** Entries an extension directory's package.json declares (`omp.extensions`, else legacy `pi.extensions`) as parsed, so `.length` tells whether the manifest is authoritative and only string entries can load; [] if none, absent or unparsable. A manifest that is not a regular file throws (`NOTREG`): it is opened nonblocking, so a named pipe can neither hang the daemon before the session timeout exists nor be read. */
function declaredEntries(dir: string): unknown[] {
  let fd: number;
  try { fd = openSync(join(dir, 'package.json'), constants.O_RDONLY | constants.O_NONBLOCK); } catch { return []; }
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error('manifest is not a regular file'), { code: 'NOTREG' });
    const pkg = JSON.parse(readFileSync(fd, 'utf8'));
    const e = (pkg.omp ?? pkg.pi)?.extensions;
    return Array.isArray(e) ? e : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'NOTREG') throw err;
    return [];
  } finally { closeSync(fd); }
}
// omp requires an index to be a file it can read; a directory named index.ts, or a mode 000 file, loads nothing.
const readable = (p: string) => { try { accessSync(p, constants.R_OK); return true; } catch { return false; } };
const isRegular = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
/** omp picks the first index.ts/index.js that stats as a regular file and loads only that one: an unreadable index.ts is not skipped for index.js. */
const indexOf = (dir: string) => ['index.ts', 'index.js'].map((n) => join(dir, n)).find(isRegular);
const hasIndex = (dir: string) => { const index = indexOf(dir); return index !== undefined && readable(index); };

/** omp 19.1 `findConfigFile('APPEND_SYSTEM.md')` (the documented baseline), which `--append-system-prompt` replaces: the first that exists among the session cwd's `.omp`, `.claude`, `.codex`, `.gemini`, then the user agent dir (a named profile, `OMP_PROFILE` else `PI_PROFILE`, uses `<config root>/profiles/<name>/agent`; the default profile honours `PI_CODING_AGENT_DIR` unless it is `PI_PROFILE`'s own agent dir; `PI_CONFIG_DIR` renames `.omp`), then `$CLAUDE_CONFIG_DIR` (which opts Claude's user base in). Foreign user bases enabled through omp's `enabledProviders` setting are not consulted. Newer omp looks in fewer places; carrying over a file it would ignore is the safe side of that difference. */
function ompAppendFile(cwd: string): string | undefined {
  const env = process.env;
  const profileOf = (raw: string | undefined) => {
    const n = raw?.trim();
    // An invalid name makes omp fall back to the default profile (or refuse to start).
    return n && n !== 'default' && n !== '.' && n !== '..' && !n.endsWith('.') && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(n) ? n : undefined;
  };
  const root = join(homedir(), env.PI_CONFIG_DIR || '.omp');
  const agentOf = (p: string) => join(root, 'profiles', p, 'agent');
  const profile = profileOf(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE);
  const piProfile = profileOf(env.PI_PROFILE);
  const override = env.PI_CODING_AGENT_DIR;
  const agent = profile ? agentOf(profile)
    : override && !(piProfile && override === agentOf(piProfile)) ? resolve(override)
    : join(root, 'agent');
  const claude = env.CLAUDE_CONFIG_DIR?.trim();
  const bases = [...['.omp', '.claude', '.codex', '.gemini'].map((d) => join(cwd, d)), agent, ...(claude ? [resolve(claude)] : [])];
  return bases.map((d) => join(d, 'APPEND_SYSTEM.md')).find(existsSync);
}
/** What omp can load from a declared entry path: a file, or a directory with index.ts/index.js (a directory without one resolves to nothing). */
function loadable(p: string): boolean {
  try {
    const st = statSync(p);
    return st.isFile() ? readable(p) : st.isDirectory() && hasIndex(p);
  } catch { return false; }
}
/** A directory's own entry: a non-empty manifest is authoritative (string entries resolve like `path.resolve(dir, e)`, so absolute ones stand; non-string entries load nothing; one existing entry suffices, even if the rest are missing); else index.ts/index.js. */
function dirEntry(dir: string): boolean {
  const declared = declaredEntries(dir);
  return declared.length ? declared.some((e) => typeof e === 'string' && loadable(resolve(dir, e))) : hasIndex(dir);
}

/** Whether omp (19.x, extension-loading.md "If configured path is a directory") finds an extension in `dir`: its own entry, else a one-level scan for *.ts/*.js and subdirectories whose own entry (`dirEntry`) exists. The scan covers every child (no early exit) because omp reads every child manifest, so a non-regular one past a valid entry still throws. */
function loadsExtension(dir: string): boolean {
  if (dirEntry(dir)) return true;
  if (declaredEntries(dir).length) return false; // authoritative manifest: no index/scan fallback even when every entry is missing
  if (indexOf(dir)) return false; // a selected but unreadable index ends resolution: no scan fallback either
  let found = false;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory() ? dirEntry(p) : st.isFile() && /\.(ts|js)$/.test(name) && readable(p)) found = true;
  }
  return found;
}

export type RunKit = ReturnType<typeof runKit>;

/** Per-run helpers. `cur` is the node run to mark failed if a step throws. */
export function runKit(ctx: ChangeContext) {
  const { store, bus, config, paths, worktrees: wt, runId } = ctx;
  let cur: NodeRun | undefined;
  const halt = () => { if (ctx.stopped()) throw STOP; };
  const run = () => store.getRun(runId);
  const item = () => store.getItem(run().item_id);
  const setItem = (from: ItemStatus, to: ItemStatus) => { const i = item(); if (i.status !== to) store.transitionItem(i.id, from, to); };
  const setRun = (from: RunStatus, to: RunStatus) => {
    if (run().status !== to) store.transitionRun(runId, from, to);
    if (to !== 'paused' && to !== 'running' && !run().ended_at) store.updateRun(runId, { ended_at: now() });
  };
  const close = (row: NodeRun, status: 'completed' | 'failed', p: NodeRunPatch = {}) => {
    store.updateNodeRun(row.id, { ...p, ended_at: now() });
    store.transitionNodeRun(row.id, 'running', status);
  };
  const begin = (node: string, iteration: number, row?: NodeRun, model?: string): NodeRun =>
    (cur = row ? store.transitionNodeRun(row.id, 'failed', 'running')
      : store.transitionNodeRun(store.createNodeRun({ run_id: runId, node, iteration, model }).id, 'pending', 'running'));
  const end = (status: 'completed' | 'failed', p: NodeRunPatch = {}) => { close(cur!, status, p); cur = undefined; };
  /** One store transaction; `cur` is restored on rollback so the failing node stays identifiable. */
  const atomic = <T>(fn: () => T): T => {
    const saved = cur;
    try { return store.atomic(fn); } catch (e) { cur = saved; throw e; }
  };
  /** D-112: where the agent stages review material for the human; ingested right before each gate opens. */
  const runsDir = resolve(paths.artifactsDir, 'runs');
  const stagingDir = join(runsDir, String(runId)); // absolute: the session's cwd is the worktree
  /** A filename as single-line text: control and line-separator characters are shown as `\u{..}` (all gates). Where the recommendation renders as Markdown (plan gates) the name is a code span, whose delimiter is longer than any backtick run in it and which is padded with spaces; code spans are never interpreted (no autolinks, emphasis, entities). */
  const literal = (s: string, markdown: boolean) => {
    const t = s.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
    if (!markdown) return t;
    const fence = '`'.repeat(Math.max(0, ...(t.match(/`+/g) ?? []).map((r) => r.length)) + 1);
    return `${fence} ${t} ${fence}`;
  };
  /** Ingests the staging dir; the result spreads into `store.openGate`, with skipped files appended to the recommendation. `generated` is stored independently of the staging dir. */
  const attach = (recommendation: string, o: { markdown?: boolean; generated?: { name: string; data: Buffer } } = {}) => {
    const { files, skipped } = ingest(stagingDir, resolve(paths.artifactsDir, 'blobs'), o.generated);
    return { artifacts: files, recommendation: [recommendation, ...skipped.map((s) => `Artifacts skipped: ${literal(s.name, !!o.markdown)} (${s.reason})`)].join('\n\n') };
  };
  /** Creates the staging dir (before a build or plan session, and before writing into it) and returns its absolute path. A symlinked store root or `runs` dir is refused; a symlink left in the run's place is unlinked first. */
  const stage = () => {
    const l = symlinked(paths.artifactsDir, runsDir);
    if (l) throw new Error(`${l} is a symlink; refusing to stage artifacts through it`);
    if (lstatSync(stagingDir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(stagingDir);
    mkdirSync(stagingDir, { recursive: true });
    return stagingDir;
  };
  return {
    stagingDir, attach,
    stage,
    /** Writes `name` into the staging dir through an exclusively created temp file + rename, so whatever the agent left under that name (a file, a symlink) is replaced, never written through. Throws if the dir is unusable (the caller decides whether that is fatal). */
    writeStaged: (name: string, data: Buffer) => {
      const tmp = join(stage(), `.${name}.${randomBytes(6).toString('hex')}.tmp`);
      try {
        writeFileSync(tmp, data, { flag: 'wx' });
        renameSync(tmp, join(stagingDir, name));
      } catch (e) { rmSync(tmp, { force: true }); throw e; }
    },
    /** Best-effort cleanup after the outcome is committed; blobs stay. A failure is logged, never thrown, so worktree cleanup still runs. */
    unstage: () => {
      try {
        const l = symlinked(paths.artifactsDir, runsDir);
        if (l) throw new Error(`${l} is a symlink; not deleting through it`);
        rmSync(stagingDir, { recursive: true, force: true });
      } catch (e) { console.error(`factory: run ${runId}: staging cleanup failed: ${errorMessage(e)}`); }
    },
    get cur() { return cur; },
    set cur(v: NodeRun | undefined) { cur = v; },
    halt, run, item, setItem, setRun, close, begin, end, atomic,
    resume: () => { setItem('blocked', 'active'); setRun('paused', 'running'); }, // only called where item is active/blocked
    /** Retro is part of terminalization: callers run it in the same transaction that makes the run terminal. */
    writeRetro(iteration: number, findings: string[], notes = '') {
      const rows = store.listNodeRuns(runId);
      begin('retro', iteration);
      const retro = computeRetro(run(), rows, findings);
      retro.notes = notes;
      store.recordRetro(retro);
      end('completed');
    },
    /** D-129: runs the profiles matching `i` and `node` into the session: skill instructions, persona files and personal learnings as one appended system prompt, extensions as `-e`. A missing append or extension file throws (fails the node, D-41); `.factory/learnings.local.md` is optional. */
    async session(i: WorkItem, node: string, prompt: string, model: string, cwd: string) {
      const r = resolveProfiles(config, { node, type: i.type, project_key: i.project_key });
      const abs = (p: string) => {
        if (p.trim() === '') throw new Error('session profile path is empty'); // resolve('') is the repo root, which omp would treat as extension discovery
        return resolve(paths.root, p);
      }; // normalizes relative and absolute alike, so aliases of one file dedupe
      const extensions = [...new Set(r.extensions.map(abs))].map((e) => {
        // Readable and loadable before omp spawns: omp swallows a load failure, which would end a review node as a `changes` verdict instead of failing it.
        try {
          const st = statSync(e);
          if (st.isDirectory()) {
            accessSync(e, constants.R_OK | constants.X_OK);
            if (!loadsExtension(e)) throw Object.assign(new Error('empty'), { code: 'NOENTRY' });
          } else if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'NOTFILE' });
          else accessSync(e, constants.R_OK);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          throw new Error(`session profile extension ${code === 'ENOENT' ? 'not found' : code === 'NOENTRY' ? 'directory has no extension entry omp can load' : code === 'NOTREG' ? 'manifest is not a regular file' : code === 'NOTFILE' ? 'is not a regular file or directory' : 'not readable'}: ${e}`);
        }
        return e;
      });
      // File contents are appended verbatim (leading indentation can be Markdown); separators go outside them.
      // `used` is the exact byte count of the final text so far plus the joining "\n" before the next part, so a read that overflows is always seen as an overflow by `capAppend`.
      // An inherited APPEND_SYSTEM.md (see below) must always be able to say it was cut, so its note's room is held back from the profile text.
      const omp = ompAppendFile(cwd);
      const inherited = omp !== undefined && isRegular(omp) && readable(omp);
      const limit = MAX_APPEND - (inherited ? INHERITED_RESERVE : 0);
      const parts: string[] = [];
      let used = 0;
      const add = (p: string) => {
        const q = p.endsWith('\n') ? p : `${p}\n`;
        parts.push(q);
        used += Buffer.byteLength(q) + 1;
      };
      for (const s of r.skills) add(`Read skill://${s} before you start; follow it.`);
      /** Appends a file under a heading, reading no more than the remaining prompt budget (+1 byte, so overflow shows). Every file is still opened and read at least a byte, so a bad path past the cutoff fails too. */
      const file = async (heading: string, path: string, optional = false) => {
        const head = `## ${heading}\n\n`;
        let body: string;
        try { body = await readHead(path, Math.max(1, limit - used - Buffer.byteLength(head) + 1)); } catch (e) {
          if (optional && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw e;
        }
        add(head + body);
      };
      for (const a of r.append) await file(a.profile, abs(a.path));
      await file('Personal learnings', join(paths.root, '.factory', 'learnings.local.md'), true);
      // An explicit append makes omp skip its own APPEND_SYSTEM.md discovery (`ompAppendFile`), so that file leads the text, in whatever room the profile and learnings text leave (it is the first thing cut, never them). If it does not fit, it is cut and says so, however little room is left. With nothing appended it is left to omp's discovery.
      let text = parts.join('\n');
      if (parts.length) {
        text = cutTo(text, limit, CUT_NOTE);
        const room = MAX_APPEND - Buffer.byteLength(text) - 2; // the inherited text, its newline and the join
        if (inherited && room >= 0) {
          const head = await readHead(omp, room + 1);
          if (head.trim() !== '') {
            let base = cutTo(head, room, INHERITED_NOTE);
            if (base.startsWith(INHERITED_NOTE)) base = base.trimStart(); // nothing of the file fit: the notice stands alone
            text = `${base.endsWith('\n') ? base : `${base}\n`}\n${text}`;
          }
        }
      }
      halt(); // a stop during the file reads must not persist state or spawn omp past the kill sweep
      const names = r.profiles.map((p) => p.name);
      // Recorded on the node row (the activity line below is transient SSE).
      store.updateNodeRun(cur!.id, { profiles: JSON.stringify(names) });
      if (names.length) bus.publishActivity({ run_id: runId, node, text: `profiles: ${names.join(', ')}`, at: now() });
      const o = await ctx.runSession(prompt, {
        cwd, model, sessionDir: paths.sessionsDir, extensions,
        ...(parts.length && { appendSystemPrompt: capAppend(text) }),
        timeoutMs: config.caps.sessionMinutes * 60_000, maxCostUsd: config.caps.sessionCostUsd,
        onActivity: (text) => bus.publishActivity({ run_id: runId, node, text, at: now() }),
      });
      // Persisted before any fallible post-session work: reported spend must survive a later throw or stop.
      store.updateNodeRun(cur!.id, { cost_usd: cur!.cost_usd + o.costUsd, session_file: o.sessionFile });
      store.updateRun(runId, { cost_usd: store.listNodeRuns(runId).reduce((s, n) => s + n.cost_usd, 0) });
      halt();
      return o;
    },
    /** Read-only session containment: if the tree is dirty or HEAD moved off `pre`, reset to it and clean. True if it reverted. */
    contain(w: string, pre: string): boolean {
      if (wt.isClean(w) && wt.headSha(w) === pre) return false;
      git(w, ['reset', '--hard', pre]);
      wt.resetHard(w);
      return true;
    },
    openCostGate(s: { node: string; spent: number; cap: number }, recommendation: string) {
      const i = item();
      atomic(() => {
        setItem('active', 'blocked');
        store.openGate({
          run_id: runId, node: s.node, kind: 'failure',
          question: `${costGatePrefix(i.id)}${spent(s.spent)} (cap $${spent(s.cap)}). Continue?`, ...attach(recommendation),
        });
        setRun('running', 'paused');
      });
    },
    failureReject() {
      setItem('blocked', 'cancelled');
      setRun('paused', 'failed');
    },
  };
}

/**
 * Drives one run until it is terminal or waiting on an open gate: read the rows, ask the pure `next`, execute.
 * Steps `wait` and `open_*` end the drive; `done` ends it with nothing to do.
 * Unexpected errors fail fast (D-41); `findings` feeds the failure retro.
 */
export async function drive<S extends { kind: string }>(ctx: ChangeContext, k: RunKit, o: {
  next: (i: StepInput) => S;
  exec: (s: S, r: Run, rows: NodeRun[], gates: Gate[]) => Promise<void>;
  findings: (rows: NodeRun[]) => string[];
}): Promise<void> {
  const { store, config, runId } = ctx;
  let step: S | undefined;
  try {
    for (;;) {
      k.halt();
      const r = k.run();
      const rows = store.listNodeRuns(runId);
      const gates = store.listRunGates(runId);
      const itemRuns = store.listRuns({ item_id: r.item_id });
      step = o.next({
        run: r, nodeRuns: rows, gates, retro: store.getRetro(runId) !== undefined, config,
        // Node costs are the source of truth; run.cost_usd is a derived total that may lag.
        itemCost: itemRuns.flatMap((x) => store.listNodeRuns(x.id)).reduce((sum, n) => sum + n.cost_usd, 0),
        tier: store.getItem(r.item_id).tier,
        approvedSpend: Math.max(0, ...itemRuns.flatMap((x) => store.listRunGates(x.id)).filter((g) => g.decision === 'approve' && isCostGate(g)).map(costGateSpend)),
      });
      if (step.kind === 'done') return;
      await o.exec(step, r, rows, gates);
      if (step.kind === 'wait' || step.kind.startsWith('open_')) return;
    }
  } catch (e) {
    if (e === STOP || ctx.stopped()) return; // restart recovery handles a stop
    const message = errorMessage(e);
    let conflict = false;
    try { conflict = e instanceof ConflictError; } catch { /* exotic throwable: not a conflict */ }
    if (conflict) {
      console.error(`factory: run ${runId} ${step?.kind}: ${message}`);
      return;
    }
    console.error(`factory: run ${runId} ${step?.kind} failed: ${message}`);
    // Fail fast: recovery is a new attempt (`factory start`), never an in-place retry.
    try {
      store.atomic(() => {
        const cur = k.cur;
        const node = cur?.node ?? step?.kind ?? 'unknown';
        if (cur) { k.close(cur, 'failed', { output: JSON.stringify({ error: message }) }); k.cur = undefined; }
        const from = k.run().status;
        const live = from === 'running' || from === 'paused';
        if (!live && store.getRetro(runId)) return; // terminal and retro recorded: nothing to fail
        const rows = store.listNodeRuns(runId);
        const retro = computeRetro(k.run(), rows, o.findings(rows));
        retro.notes = `node ${node} errored: ${message}`;
        store.recordRetro(retro);
        if (!live) return; // e.g. cleanup after a committed outcome: the retro still records the error
        releaseItem(store, runId);
        k.setRun(from, 'failed'); // last: the dispatch slot is counted by 'running'
      });
    } catch (e2) {
      console.error(`factory: run ${runId}: could not fail run: ${errorMessage(e2)}`);
    }
  }
}
