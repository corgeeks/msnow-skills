import { randomBytes } from 'node:crypto';
import { accessSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ingest, symlinked } from './artifacts.ts';
import { git } from './git.ts';
import type { ProviderSettings } from './omp.ts';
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

/** The first `n` bytes of `text`; a multi-byte character split by the cut is dropped. */
const headBytes = (text: string, n: number) => Buffer.from(text).subarray(0, n).toString().replace(/\uFFFD$/, '');

/** `text` cut to `max` bytes including a closing note; unchanged if it fits, empty if not even the note fits. */
function cutTo(text: string, max: number, note: string): string {
  if (Buffer.byteLength(text) <= max) return text;
  const keep = max - Buffer.byteLength(note);
  return keep >= 0 ? headBytes(text, keep) + note : '';
}

/** The first `max` bytes of a regular file as text (anything else throws). A cut inside a multi-byte character yields U+FFFD at the very end, which is dropped with the rest of the overflow when the text is cut. */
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

/** omp requires an inherited file to be a regular file it can read. */
const readable = (p: string) => { try { accessSync(p, constants.R_OK); return true; } catch { return false; } };
const isRegular = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

/** omp's `findConfigFile('APPEND_SYSTEM.md')`, which `--append-system-prompt` replaces. omp >= 19.3 (`multiBase` unset): the session cwd's `.omp`, then the user agent dir (below). omp < 19.3 (verified 19.1.0): the first that exists among the session cwd's `.omp`, then `.claude`, `.codex`, `.gemini` (always, the provider switches do not filter project bases), then the user agent dir (a named profile, `OMP_PROFILE` else `PI_PROFILE`, uses `<config root>/profiles/<name>/agent`; the default profile honours `PI_CODING_AGENT_DIR` unless it is `PI_PROFILE`'s own agent dir; `PI_CONFIG_DIR` renames `.omp`), then the user bases of `claude` (`$CLAUDE_CONFIG_DIR` if set, else `~/.claude`), `codex` (`~/.codex`) and `gemini` (`~/.gemini`): a base counts when its provider is not disabled and is opted in by omp's effective `enabledProviders` (Claude's also by `CLAUDE_CONFIG_DIR`). Newer omp looks in fewer places; carrying over a file it would ignore is the safe side of that difference. */
function ompAppendFile(cwd: string, { enabled, disabled, multiBase, agentDir }: ProviderSettings): string | undefined {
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
  // `agentDir` is omp's own answer (`omp config path`: profile, `.env` files and `PI_CODING_AGENT_DIR` applied); the env reconstruction below is for an omp that does not give one.
  const agent = agentDir ? agentDir
    : profile ? agentOf(profile)
    : override && !(piProfile && override === agentOf(piProfile)) ? resolve(override)
    : join(root, 'agent');
  const claude = env.CLAUDE_CONFIG_DIR?.trim();
  const ids = multiBase ? ['claude', 'codex', 'gemini'] : [];
  const foreign = ids.filter((id) => !disabled.includes(id));
  const bases = [
    join(cwd, '.omp'),
    ...ids.map((id) => join(cwd, `.${id}`)), // omp < 19.3 applies the provider switches to user bases only
    agent,
    ...foreign.filter((id) => enabled.includes(id) || (id === 'claude' && claude)).map((id) => (id === 'claude' && claude ? resolve(claude) : join(homedir(), `.${id}`))),
  ];
  return bases.map((d) => join(d, 'APPEND_SYSTEM.md')).find(existsSync);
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
        // Present and readable before omp spawns: omp swallows a load failure, which would end a review node as a `changes` verdict instead of failing it. What a directory holds is omp's to judge: besides extension entries it may carry only resources (e.g. skills/), which omp's omp-plugins provider loads from `-e` roots.
        try {
          const st = statSync(e);
          if (!st.isFile() && !st.isDirectory()) throw Object.assign(new Error('not a file'), { code: 'NOTFILE' });
          accessSync(e, st.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          throw new Error(`session profile extension ${code === 'ENOENT' ? 'not found' : code === 'NOTFILE' ? 'is not a regular file or directory' : 'not readable'}: ${e}`);
        }
        return e;
      });
      // File contents are appended verbatim (leading indentation can be Markdown); separators go outside them.
      // `used` is the exact byte count of the final text so far plus the joining "\n" before the next part, so a read that overflows is always seen as an overflow.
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
        try { body = await readHead(path, Math.max(1, MAX_APPEND - used - Buffer.byteLength(head) + 1)); } catch (e) {
          if (optional && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw e;
        }
        add(head + body);
      };
      for (const a of r.append) await file(a.profile, abs(a.path));
      await file('Personal learnings', join(paths.root, '.factory', 'learnings.local.md'), true);
      // An explicit append makes omp skip its own APPEND_SYSTEM.md discovery (`ompAppendFile`), so that file leads the text when it fits with the profile text. Otherwise it alone is cut (the profile text stays whole) unless the profile text itself overflows; whenever anything was cut, the prompt ends with the truncation note. With nothing appended it is left to omp's discovery.
      const profile = parts.join('\n');
      let text = profile;
      if (parts.length) {
        const omp = Buffer.byteLength(profile) > MAX_APPEND ? undefined : ompAppendFile(cwd, await (ctx.providerSettings?.(cwd) ?? { enabled: [], disabled: [] }));
        if (Buffer.byteLength(profile) > MAX_APPEND) text = cutTo(profile, MAX_APPEND, CUT_NOTE);
        else if (omp !== undefined && isRegular(omp) && readable(omp)) {
          const head = await readHead(omp, MAX_APPEND + 1);
          // An overflow counts even when the bounded prefix is blank: what follows it is cut, so the note is owed.
          if (head.trim() !== '' || Buffer.byteLength(head) > MAX_APPEND) {
            const lead = head.endsWith('\n') ? head : `${head}\n`;
            if (Buffer.byteLength(lead) + 1 + Buffer.byteLength(profile) <= MAX_APPEND) text = `${lead}\n${profile}`;
            else {
              const keep = MAX_APPEND - Buffer.byteLength(profile + CUT_NOTE) - 2; // the lead's newline and the blank line after it
              const cut = keep > 0 ? headBytes(head, keep) : '';
              text = cut.trim() ? `${cut.endsWith('\n') ? cut : `${cut}\n`}\n${profile}${CUT_NOTE}` : cutTo(profile + CUT_NOTE, MAX_APPEND, CUT_NOTE);
            }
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
        ...(parts.length && { appendSystemPrompt: text }),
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
