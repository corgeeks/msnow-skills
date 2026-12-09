import { basename, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

/** D-155: the session safety policy. Pure: same role, call and context, same decision. */

/** Node names that run an omp session. */
export type Role = 'build' | 'review' | 'plan' | 'propose' | 'challenge';
/** As an omp `tool_call` event gives it. */
export interface ToolCall { toolName: string; input: Record<string, unknown> }
export interface PolicyContext {
  worktree: string;      // the session's cwd
  artifactsDir: string;  // the run's staging dir (D-112), the one place under .factory/ a session may write
  repoRoot: string;
  port: number;          // daemon port
  home: string;          // for `~` and `$HOME`; passed in so the function stays pure
}
export type Decision = { allow: true } | { allow: false; reason: string };

const READ_ONLY = new Set<Role>(['review', 'plan', 'propose', 'challenge']);

class Unparseable extends Error {}

// ---------- reasons: what was refused, then what to do instead ----------

const FINAL = 'report it in your final message';
const R = {
  ask: `Refused: the \`ask\` tool. No human answers during a run; decide with what you have and ${FINAL} as an assumption.`,
  eval: 'Refused: `eval`. Its code cannot be checked against the session policy; run commands through bash and change files with write or edit.',
  forge: (tool: string) => `Refused: the \`${tool}\` tool. The daemon is the only one that talks to the forge (it pushes, opens and merges the PR); use git for local history.`,
  factory: `Refused: the \`factory\` CLI. The daemon tracks the item, the run and its status; finish the work and ${FINAL}.`,
  daemon: (port: number) => `Refused: a call to the factory daemon (port ${port}). The daemon tracks the run; finish the work and ${FINAL}.`,
  push: 'Refused: `git push`. The daemon pushes the branch and opens the PR after the session; commit locally and stop.',
  worktree: 'Refused: `git worktree`. The daemon creates and removes worktrees; work in the current one.',
  pr: `Refused: \`gh pr\`. The daemon opens, updates and merges the pull request; commit locally and ${FINAL}.`,
  ghApi: `Refused: a \`gh api\` write (a method other than GET). The daemon is the only writer to the forge; read with GET, or ${FINAL}.`,
  credential: (p: string) => `Refused: reading ${p}, a credential file. Sessions work without credentials; if the task needs one, ${FINAL}.`,
  factoryDir: (p: string, art: string) => `Refused: writing ${p}, under .factory/ (the factory's state and config). Put review material in ${art}; the daemon owns the rest.`,
  unknownTarget: (what: string) => `Refused: ${what} writes to a path known only at run time, so the policy cannot check it. Spell the path out literally.`,
  readOnlyWrite: (role: Role, what: string, art: string) => `Refused: ${what}. The ${role} session is read-only (it may write only review material to ${art}); ${FINAL} instead.`,
  readOnlyGit: (role: Role, sub: string) => `Refused: \`git ${sub}\`. The ${role} session does not commit or change the repository (changes are reverted); ${FINAL} instead.`,
  readOnlyDebug: (role: Role) => `Refused: the debugger. It runs programs the policy cannot check, and the ${role} session is read-only; read the code and run the tests through bash instead.`,
  unparseable: (why: string) => `Refused: a command the policy cannot parse (${why}). Rewrite it with literal command names and paths, without that construct.`,
};

// ---------- paths ----------

const CREDENTIAL_HOME = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker/config.json', '.config/gh', '.config/gcloud',
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.omp/agent/agent.db'];

function within(p: string, dir: string): boolean {
  const r = relative(dir, p);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

function isCredential(p: string, home: string): boolean {
  const b = basename(p);
  if (b.startsWith('.env') || /^id_(rsa|dsa|ecdsa|ed25519)/.test(b)) return true;
  // String prefix, not `within`: `.omp/agent/agent.db` also covers its `-wal` and `-shm` files.
  return CREDENTIAL_HOME.some((d) => p.startsWith(join(home, d)));
}

interface Env { role: Role; ctx: PolicyContext }

/** Null when the write is allowed. `p` is absolute, or null when only known at run time. */
function writeRefusal(p: string | null, what: string, { role, ctx }: Env): string | null {
  if (p !== null && within(p, ctx.artifactsDir)) return null;
  if (READ_ONLY.has(role)) return R.readOnlyWrite(role, what, ctx.artifactsDir);
  if (p === null) return R.unknownTarget(what);
  const own = join(ctx.worktree, '.factory');
  const repo = join(ctx.repoRoot, '.factory');
  // The worktree itself usually lives under <repo>/.factory/worktrees/; only its own .factory/ is protected.
  if (within(p, own) || (within(p, repo) && !within(p, ctx.worktree))) return R.factoryDir(p, ctx.artifactsDir);
  return null;
}

// ---------- shell parsing ----------

interface Word { text: string; dynamic: boolean; quoted: boolean; subs: Node[][] }
interface Redir { mode: 'read' | 'write' | 'data'; target: Word }
type Node = { kind: 'cmd'; words: Word[]; redirs: Redir[] } | { kind: 'group'; body: Node[] };

const REDIR = /(\d*|&)(>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/y;

/** A tree of simple commands and subshells; command substitutions hang off the words they appear in. */
function parseShell(src: string, home: string): Node[] {
  let i = 0;
  const pending: { delim: string; strip: boolean; expand: boolean }[] = [];

  const heredocs = () => {
    for (const h of pending.splice(0)) {
      for (;;) {
        if (i >= src.length) throw new Unparseable(`an unterminated here-document ${h.delim}`);
        let end = src.indexOf('\n', i);
        if (end < 0) end = src.length;
        const line = src.slice(i, end);
        i = end + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
        if (h.expand && /\$\(|`/.test(line)) throw new Unparseable('a here-document with command substitution');
      }
    }
  };

  function word(close: string | null): Word | null {
    const start = i;
    let text = '', dynamic = false, quoted = false;
    const subs: Node[][] = [];
    const expand = () => {
      if (src[i] === '`') { i++; subs.push(script('`')); dynamic = true; return; }
      const n = src[i + 1];
      if (n === '(') {
        if (src[i + 2] === '(') {
          const e = src.indexOf('))', i + 3);
          if (e < 0) throw new Unparseable('an unclosed $(( ))');
          if (/\$\(|`/.test(src.slice(i + 3, e))) throw new Unparseable('command substitution inside $(( ))');
          i = e + 2; dynamic = true; return;
        }
        i += 2; subs.push(script(')')); dynamic = true; return;
      }
      if (n === '{') {
        const e = src.indexOf('}', i + 2);
        if (e < 0) throw new Unparseable('an unclosed ${');
        const inner = src.slice(i + 2, e);
        if (/\$|`/.test(inner)) throw new Unparseable('an expansion inside ${ }');
        i = e + 1;
        if (inner === 'HOME') text += home; else dynamic = true;
        return;
      }
      const m = /^(?:[A-Za-z_]\w*|[\d?#@*!$-])/.exec(src.slice(i + 1, i + 65));
      if (m) { i += 1 + m[0].length; if (m[0] === 'HOME') text += home; else dynamic = true; return; }
      if (n === "'") dynamic = true; // $'…' can spell any name with escapes
      text += '$'; i++;
    };
    for (;;) {
      const c = src[i];
      if (c === undefined || ' \t\n;&|()<>'.includes(c) || c === close) break;
      if (c === "'") {
        const e = src.indexOf("'", i + 1);
        if (e < 0) throw new Unparseable('an unclosed quote');
        text += src.slice(i + 1, e); i = e + 1; quoted = true; continue;
      }
      if (c === '"') {
        i++; quoted = true;
        for (;;) {
          const d = src[i];
          if (d === undefined) throw new Unparseable('an unclosed quote');
          if (d === '"') { i++; break; }
          if (d === '\\' && src[i + 1] !== undefined && '$`"\\\n'.includes(src[i + 1])) { if (src[i + 1] !== '\n') text += src[i + 1]; i += 2; continue; }
          if (d === '$' || d === '`') { expand(); continue; }
          text += d; i++;
        }
        continue;
      }
      if (c === '\\') {
        if (src[i + 1] === undefined) throw new Unparseable('a trailing backslash');
        if (src[i + 1] !== '\n') text += src[i + 1];
        i += 2; quoted = true; continue;
      }
      if (c === '$' || c === '`') { expand(); continue; }
      if (c === '~' && i === start && (src[i + 1] === undefined || ' \t\n;&|)/'.includes(src[i + 1]))) { text += home; i++; continue; }
      text += c; i++;
    }
    return i === start ? null : { text, dynamic, quoted, subs };
  }

  function simple(close: string | null): Node {
    const words: Word[] = [], redirs: Redir[] = [];
    for (;;) {
      const c = src[i];
      if (c === ' ' || c === '\t') { i++; continue; }
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if ((c === '<' || c === '>') && src[i + 1] === '(') {
        i += 2; words.push({ text: '', dynamic: true, quoted: false, subs: [script(')')] }); continue;
      }
      REDIR.lastIndex = i;
      const r = REDIR.exec(src);
      if (r) {
        i += r[0].length;
        while (src[i] === ' ' || src[i] === '\t') i++;
        const op = r[2];
        const target = word(close);
        if (!target) throw new Unparseable(`a ${op} without a target`);
        if (op === '<<' || op === '<<-') { pending.push({ delim: target.text, strip: op === '<<-', expand: !target.quoted }); continue; }
        if ((op === '>&' || op === '<&') && /^(\d+|-)$/.test(target.text)) continue; // fd duplication
        redirs.push({ mode: op === '<<<' ? 'data' : op === '<' || op === '<&' ? 'read' : 'write', target });
        continue;
      }
      if (c === undefined || c === '\n' || c === ';' || c === '&' || c === '|' || c === ')' || c === close) break;
      const w = word(close);
      if (!w) throw new Unparseable(`an unexpected ${c}`);
      words.push(w);
    }
    return { kind: 'cmd', words, redirs };
  }

  function script(close: ')' | '`' | null): Node[] {
    const nodes: Node[] = [];
    for (;;) {
      const c = src[i];
      if (c === undefined) {
        if (close) throw new Unparseable(`a missing ${close}`);
        if (pending.length) heredocs();
        return nodes;
      }
      if (c === close) { i++; return nodes; }
      if (c === ' ' || c === '\t' || c === ';' || c === '&' || c === '|') { i++; continue; } // && || | ; & all sequence commands
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '\n') { i++; heredocs(); continue; }
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === ')') throw new Unparseable('an unbalanced )');
      if (c === '(') {
        if (src[i + 1] === '(') throw new Unparseable('arithmetic (( ))');
        i++; nodes.push({ kind: 'group', body: script(')') }); continue;
      }
      nodes.push(simple(close));
    }
  }

  return script(null);
}

// ---------- shell judging ----------

type St = { cwd: string | null }; // null: a `cd` the policy could not follow

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time']);
const ASSIGN = /^[A-Za-z_]\w*\+?=/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const NPX = new Set(['npx', 'bunx', 'pnpx']);
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** Wrappers that run their operand as a command, with the options that take a value. */
const PREFIX: Record<string, string[]> = {
  command: [], builtin: [], exec: ['-a'], nohup: [], time: ['-f', '-o'], setsid: [], stdbuf: ['-i', '-o', '-e'],
  nice: ['-n'], ionice: ['-c', '-n', '-p'], sudo: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U'], doas: ['-u', '-C'],
};
const WRITERS = new Set(['rm', 'rmdir', 'mv', 'touch', 'mkdir', 'chmod', 'chown', 'chgrp', 'truncate', 'tee', 'unlink', 'shred', 'patch', 'sqlite3']);
const TO_LAST = new Set(['cp', 'install', 'ln', 'rsync']);
const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'blame', 'annotate', 'grep', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
  'merge-base', 'cat-file', 'describe', 'shortlog', 'show-ref', 'for-each-ref', 'name-rev', 'whatchanged', 'help', 'version']);
const BRANCH_LIST = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current', '--verbose', '--no-color']);
const FACTORY_MAIN = /(^|\/)factory\/src\/(cli|daemon)\/main\.ts$/;
const DEVICES = /^\/dev\/(null|stdout|stderr|fd\/\d+)$/;

const literal = (text: string): Word => ({ text, dynamic: false, quoted: false, subs: [] });
const at = (text: string, st: St): string | null => (isAbsolute(text) ? normalize(text) : st.cwd ? resolve(st.cwd, text) : null);

function joinScript(ws: Word[]): string {
  if (ws.some((w) => w.dynamic)) throw new Unparseable('a script that is not a literal');
  return ws.map((w) => w.text).join(' ');
}

function afterOptions(w: Word[], from: number, withValue: string[]): number {
  let k = from;
  while (k < w.length && w[k].text.startsWith('-') && w[k].text !== '-') {
    if (w[k].text === '--') return k + 1;
    k += withValue.includes(w[k].text) ? 2 : 1;
  }
  return k;
}

function npxArgv(w: Word[], from: number): Word[] | string {
  let k = from;
  for (; k < w.length && w[k].text.startsWith('-'); k++) {
    const t = w[k].text;
    if (t === '-c' || t === '--call') return joinScript(w.slice(k + 1, k + 2));
    if (t === '-p' || t === '--package') k++;
    if (t === '--') { k++; break; }
  }
  const rest = w.slice(k);
  if (!rest.length) return [];
  return [{ ...rest[0], text: rest[0].text.replace(/(.)@[^/]*$/, '$1') }, ...rest.slice(1)]; // pkg@1.2, @scope/pkg@latest
}

/** The command a wrapper runs: an argv, a script to parse, or undefined when `w` is not a wrapper. */
function unwrap(name: string, w: Word[]): Word[] | string | undefined {
  if (Object.hasOwn(PREFIX, name)) return w.slice(afterOptions(w, 1, PREFIX[name]));
  if (name === 'timeout') return w.slice(afterOptions(w, 1, ['-s', '--signal', '-k', '--kill-after']) + 1);
  if (name === 'xargs') {
    const rest = w.slice(afterOptions(w, 1, ['-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-s', '-a']));
    return [...(rest.length ? rest : [literal('echo')]), { ...literal(''), dynamic: true }]; // stdin supplies more arguments
  }
  if (name === 'eval') return joinScript(w.slice(1));
  if (NPX.has(name)) return npxArgv(w, 1);
  if (RUNNERS.has(name) && ['exec', 'x', 'dlx'].includes(w[1]?.text ?? '')) return npxArgv(w, 2);
  if (name === 'env') {
    let k = 1;
    for (; k < w.length; k++) {
      const t = w[k].text;
      const s = /^(?:-S|--split-string=?)(.*)$/.exec(t);
      if (s) return joinScript(s[1] ? [literal(s[1]), ...w.slice(k + 1)] : w.slice(k + 1));
      if (['-u', '--unset', '-C', '--chdir'].includes(t)) k++;
      else if (t === '--') { k++; break; } else if (!t.startsWith('-') && !ASSIGN.test(t)) break;
    }
    return w.slice(k);
  }
  if (SHELLS.has(name)) {
    let k = 1, flags = '';
    for (; k < w.length && /^[-+]/.test(w[k].text); k++) {
      const t = w[k].text;
      if (t === '--') { k++; break; }
      if (/^[-+]o$/.test(t) || t === '--rcfile' || t === '--init-file') k++;
      else if (/^-[^-]/.test(t)) flags += t.slice(1);
    }
    if (flags.includes('c')) {
      if (!w[k] || w[k].dynamic) throw new Unparseable(`${name} -c without a literal script`);
      return w[k].text;
    }
    if (flags.includes('s') || k >= w.length) throw new Unparseable(`${name} reading commands from stdin`);
    return []; // a script file: not readable from a pure function
  }
  return undefined;
}

function writeTargets(name: string, args: Word[]): Word[] | null {
  const ops: Word[] = [];
  let all = false;
  for (const a of args) {
    if (!all && a.text === '--') all = true;
    else if (all || !a.text.startsWith('-') || a.text === '-') ops.push(a);
  }
  if (WRITERS.has(name)) return ops;
  if (TO_LAST.has(name)) {
    const t = args.findIndex((a) => a.text === '-t');
    return t >= 0 && args[t + 1] ? [args[t + 1]] : ops.slice(-1);
  }
  if (name === 'dd') return args.filter((a) => a.text.startsWith('of=')).map((a) => ({ ...a, text: a.text.slice(3) }));
  if ((name === 'sed' || name === 'perl') && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a.text))) return ops;
  return null;
}

function judgeGit(args: Word[], { role }: Env): string | null {
  let k = 0;
  for (; k < args.length && args[k].text.startsWith('-'); k++) {
    const t = args[k].text;
    if (t === '-c' && (args[k + 1]?.dynamic || /^alias\./i.test(args[k + 1]?.text ?? ''))) throw new Unparseable('a git alias set on the command line');
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(t)) k++;
  }
  const sub = args[k];
  if (!sub) return null;
  if (sub.dynamic) throw new Unparseable('a git subcommand that is not a literal');
  if (sub.text === 'push') return R.push;
  if (sub.text === 'worktree') return R.worktree;
  if (READ_ONLY.has(role)) {
    const rest = args.slice(k + 1);
    const read = sub.text === 'branch' ? rest.every((a) => BRANCH_LIST.has(a.text))
      : sub.text === 'stash' ? ['list', 'show'].includes(rest[0]?.text ?? '')
      : GIT_READS.has(sub.text) && !rest.some((a) => a.text.startsWith('--output'));
    if (!read) return R.readOnlyGit(role, sub.text);
  }
  return null;
}

function judgeGh(args: Word[]): string | null {
  const sub = args[0];
  if (!sub) return null;
  if (sub.dynamic) throw new Unparseable('a gh subcommand that is not a literal');
  if (sub.text === 'pr') return R.pr;
  if (sub.text !== 'api') return null;
  let method: string | null = null, fields = false;
  for (let k = 1; k < args.length; k++) {
    const t = args[k].text;
    const m = /^(?:-X|--method)(?:=?(.+))?$/.exec(t);
    if (m) {
      const v = m[1] !== undefined ? args[k] : args[++k];
      method = !v || v.dynamic ? '?' : (m[1] ?? v.text).toUpperCase();
    } else if (/^(?:-[fF]|--field|--raw-field|--input)(?:=|$)/.test(t) || /^-[fF]./.test(t)) fields = true;
  }
  // gh's own rule: GET unless fields are given, then POST.
  return (method ?? (fields ? 'POST' : 'GET')) === 'GET' ? null : R.ghApi;
}

function judgeArgv(words: Word[], st: St, env: Env): string | null {
  let w = words;
  for (;;) {
    let k = 0;
    while (k < w.length && !w[k].dynamic && (ASSIGN.test(w[k].text) || (!w[k].quoted && KEYWORDS.has(w[k].text)))) k++;
    w = w.slice(k);
    if (!w.length) return null;
    if (w[0].dynamic) throw new Unparseable('a command name that is not a literal');
    const name = basename(w[0].text);
    if (['case', 'function', 'coproc', 'select'].includes(name)) throw new Unparseable(`\`${name}\``);
    if (name === 'for') return null; // the loop body follows as its own commands
    const inner = unwrap(name, w);
    if (inner === undefined) break;
    if (typeof inner === 'string') return judgeNodes(parseShell(inner, env.ctx.home), { ...st }, env);
    w = inner;
  }
  const name = basename(w[0].text);
  const args = w.slice(1);
  if (name === 'cd' || name === 'pushd') {
    const to = args.find((a) => !a.text.startsWith('-') || a.text === '-');
    st.cwd = !to ? env.ctx.home : to.dynamic || to.text === '-' ? null : at(to.text, st);
    return null;
  }
  if (name === 'factory' || w.some((a) => FACTORY_MAIN.test(a.text))) return R.factory;
  for (const a of w) {
    if (a.dynamic) continue;
    for (const t of [a.text, a.text.slice(a.text.indexOf('=') + 1)]) {
      if (isCredential(at(t, st) ?? t, env.ctx.home)) return R.credential(t);
    }
  }
  if (name === 'git') return judgeGit(args, env);
  if (name === 'gh') return judgeGh(args);
  const targets = writeTargets(name, args);
  if (targets) {
    if (!targets.length && READ_ONLY.has(env.role)) return R.readOnlyWrite(env.role, `\`${name}\``, env.ctx.artifactsDir);
    for (const t of targets) {
      const r = writeRefusal(t.dynamic ? null : at(t.text, st), `\`${name}\` on ${t.text || '?'}`, env);
      if (r) return r;
    }
  }
  return null;
}

function judgeNodes(nodes: Node[], st: St, env: Env): string | null {
  for (const n of nodes) {
    const r = n.kind === 'group' ? judgeNodes(n.body, { ...st }, env) : judgeCmd(n, st, env);
    if (r) return r;
  }
  return null;
}

function judgeCmd(n: Extract<Node, { kind: 'cmd' }>, st: St, env: Env): string | null {
  for (const w of [...n.words, ...n.redirs.map((r) => r.target)]) {
    for (const s of w.subs) {
      const r = judgeNodes(s, { ...st }, env);
      if (r) return r;
    }
  }
  for (const { mode, target: t } of n.redirs) {
    if (mode === 'read' && !t.dynamic && isCredential(at(t.text, st) ?? t.text, env.ctx.home)) return R.credential(t.text);
    if (mode === 'write' && !DEVICES.test(t.text)) {
      const r = writeRefusal(t.dynamic ? null : at(t.text, st), `a redirect to ${t.text || '?'}`, env);
      if (r) return r;
    }
  }
  return judgeArgv(n.words, st, env);
}

// ---------- tool calls ----------

const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

function editedPaths(input: Record<string, unknown>): string[] {
  const out = [...strings(input.path), ...strings(input.paths)];
  if (typeof input.input === 'string') {
    // Hashline edits: `[PATH#TAG]` file headers and `MV DEST` renames.
    for (const m of input.input.matchAll(/^\[(.+)#[0-9A-Fa-f]{4}\]\s*$|^MV\s+(.+?)\s*$/gm)) out.push((m[1] ?? m[2]).replace(/^(["'])(.*)\1$/, '$2'));
  }
  return out;
}

function judgeCall(role: Role, call: ToolCall, ctx: PolicyContext): string | null {
  const env: Env = { role, ctx };
  const input = call.input ?? {};
  // Any loopback address with the daemon port, in any argument: URLs, curl/nc arguments, /dev/tcp paths.
  // Not in file content: writing a doc that names the port makes no call.
  const daemon = new RegExp(`(?:localhost|127(?:\\.\\d{1,3}){3}|0\\.0\\.0\\.0|\\[?::1?\\]?)[:/ \\t]+${ctx.port}(?!\\d)`, 'i');
  if (!['write', 'edit', 'ast_edit'].includes(call.toolName) && daemon.test(JSON.stringify(input))) return R.daemon(ctx.port);
  const toolPath = (p: string) => resolve(ctx.worktree, p === '~' || p.startsWith('~/') ? ctx.home + p.slice(1) : p);
  switch (call.toolName) {
    case 'ask': return R.ask;
    case 'eval': return R.eval;
    case 'github': case 'gitlab': return R.forge(call.toolName);
    case 'bash':
      if (typeof input.command !== 'string') throw new Unparseable('no command string');
      return judgeNodes(parseShell(input.command, ctx.home), { cwd: ctx.worktree }, env);
    case 'write': case 'edit': case 'ast_edit': {
      const paths = editedPaths(input);
      if (!paths.length) throw new Unparseable(`a ${call.toolName} call that names no file`);
      for (const p of paths) {
        const r = writeRefusal(toolPath(p), `\`${call.toolName}\` on ${p}`, env);
        if (r) return r;
      }
      return null;
    }
    case 'debug':
      if (READ_ONLY.has(role)) return R.readOnlyDebug(role);
      return input.action === 'launch' && typeof input.program === 'string'
        ? judgeArgv([literal(input.program), ...strings(input.args).map(literal)], { cwd: ctx.worktree }, env) : null;
    default:
      for (const key of ['path', 'paths', 'file', 'files', 'cwd']) {
        for (const raw of strings(input[key]).flatMap((s) => s.split(';'))) {
          const p = raw.trim().replace(/^!/, '').replace(/:(?:raw|-?\d)[^/]*$/, ''); // drop read selectors like `:50-80`
          if (p && !/^[a-z][\w+.-]*:\/\//i.test(p) && isCredential(toolPath(p), ctx.home)) return R.credential(raw.trim());
        }
      }
      return null;
  }
}

export function decide(role: Role, call: ToolCall, ctx: PolicyContext): Decision {
  try {
    const reason = judgeCall(role, call, ctx);
    return reason === null ? { allow: true } : { allow: false, reason };
  } catch (e) {
    if (e instanceof Unparseable) return { allow: false, reason: R.unparseable(e.message) };
    throw e;
  }
}
