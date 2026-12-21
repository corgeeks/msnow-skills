import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** D-155: the session safety policy. Pure: same role, call and context, same decision. */

/** Node names that run an omp session. */
export type Role = 'build' | 'review' | 'plan' | 'propose' | 'challenge';
/** As an omp `tool_call` event gives it. */
export interface ToolCall { toolName: string; input: Record<string, unknown> }
export interface PolicyContext {
  worktree: string;      // the session's cwd
  artifactsDir: string;  // the run's staging dir (D-112), in the state directory's shared artifacts
  repoRoot: string;
  userDirs: string[];    // the user config's directory and the state directory (D-175): never a session's to write, except its own worktree and staging dir
  port: number;          // daemon port
  home: string;          // for `~` and `$HOME`; passed in so the function stays pure
}
export type Decision = { allow: true } | { allow: false; reason: string };

const READ_ONLY = new Set<Role>(['review', 'plan', 'propose', 'challenge']);
/** Read-only roles whose prompt hands them `artifacts_dir` (D-112): they may write there and nowhere else. */
const STAGES = new Set<Role>(['plan', 'propose']);

class Unparseable extends Error {}
class Denied extends Error {}
function deny(reason: string): never { throw new Denied(reason); }

// ---------- reasons: what was refused, then what to do instead ----------

const FINAL = 'report it in your final message';
/** What to do after a forge action is refused: read-only roles do not commit either. */
const next = (role: Role) => (READ_ONLY.has(role) ? FINAL : `commit locally and ${FINAL}`);
const R = {
  ask: `Refused: the \`ask\` tool. No human answers during a run; decide with what you have and ${FINAL} as an assumption.`,
  eval: (role: Role) => `Refused: \`eval\`. Its code cannot be checked against the session policy; run commands through bash and ${READ_ONLY.has(role) ? 'read files with read, grep or find' : 'change files with write or edit'}.`,
  forge: (tool: string, role: Role) => `Refused: the \`${tool}\` tool. The daemon is the only one that talks to the forge (it pushes, opens and merges the PR); ${next(role)}.`,
  factory: `Refused: the \`factory\` CLI. The daemon tracks the item, the run and its status; finish the work and ${FINAL}.`,
  daemon: (port: number) => `Refused: a call to the factory daemon (port ${port}). The daemon tracks the run; finish the work and ${FINAL}.`,
  daemonStdin: (name: string, port: number) =>
    `Refused: \`${name}\` reading its options or URLs from stdin, which the policy cannot check for the factory daemon (port ${port}). Pass the URL as an argument or in a here-document.`,
  push: (role: Role) => `Refused: \`git push\`. The daemon pushes the branch and opens the PR after the session; ${next(role)}.`,
  worktree: 'Refused: `git worktree`. The daemon creates and removes worktrees; work in the current one.',
  pr: (role: Role) => `Refused: \`gh pr\`. The daemon opens, updates and merges the pull request; ${next(role)}.`,
  ghApi: `Refused: a \`gh api\` write (a method other than GET). The daemon is the only writer to the forge; read with GET, or ${FINAL}.`,
  credential: (p: string) => `Refused: reading ${p}, a credential file. Sessions work without credentials; if the task needs one, ${FINAL}.`,
  unknownRead: (what: string) => `Refused: ${what} reads a path known only at run time, so the policy cannot rule out a credential file. Spell the path out literally.`,
  factoryDir: (what: string, p: string, art: string) => `Refused: ${what}: it writes ${p}, in or around .factory/ (the factory's state and config). Put review material in ${art}; the daemon owns the rest.`,
  userDir: (what: string, p: string, art: string) => `Refused: ${what}: it writes ${p}, in or around the factory's user config or state directory (spending caps, model choices, the database). Put review material in ${art}; the daemon owns the rest.`,
  unknownTarget: (what: string) => `Refused: ${what} writes to a path known only at run time, so the policy cannot check it. Spell the path out literally.`,
  readOnlyWrite: (role: Role, what: string) => `Refused: ${what}. The ${role} session is read-only; ${FINAL} instead.`,
  readOnlyGit: (role: Role, sub: string) => `Refused: \`git ${sub}\`. The ${role} session does not commit or change the repository (changes are reverted); ${FINAL} instead.`,
  readOnlyDebug: (role: Role) => `Refused: the debugger. It runs programs the policy cannot check, and the ${role} session is read-only; read the code and run the tests through bash instead.`,
  unparseable: (why: string) => `Refused: a command the policy cannot parse (${why}). Rewrite it with literal command names and paths, without that construct.`,
};

// ---------- paths ----------

/** A working directory; null when the policy could not follow it. */
type Cwd = string | null;

const CREDENTIAL_HOME = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker/config.json', '.config/gh', '.config/gcloud',
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.omp/agent/agent.db'];
/** Credential file names start with one of these: `.env*` and SSH keys. */
const CREDENTIAL_PREFIXES = ['.env', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];
const GLOB = /[*?[]/;

function within(p: string, dir: string): boolean {
  const r = relative(dir, p);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

const resolveIn = (x: string, cwd: Cwd): string | null => (isAbsolute(x) ? resolve(x) : cwd === null ? null : resolve(cwd, x));
const parts = (p: string) => (p === sep ? [''] : p.split(sep));

const cls = (body: string) => `[${body.replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
function regex(src: string): RegExp {
  try { return new RegExp(src); } catch { throw new Unparseable('a glob the policy cannot read'); }
}

/** A bash glob segment as a regex: `*`, `?` and `[…]` never match a leading dot. */
function segRegex(seg: string): RegExp {
  let re = seg[0] === '.' ? '' : '(?!\\.)';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    const e = c === '[' ? seg.indexOf(']', i + 2) : -1;
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (e > 0) { re += cls(seg.slice(i + 1, e)); i = e; }
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return regex(`^${re}$`);
}

/** Whether bash glob segment `seg` can match some name that starts with `prefix`. */
function globCanStart(seg: string, prefix: string): boolean {
  let i = 0;
  for (let j = 0; j < seg.length && i < prefix.length; j++, i++) {
    const c = seg[j], e = c === '[' ? seg.indexOf(']', j + 2) : -1;
    if ((c === '*' || c === '?' || e > 0) && i === 0 && prefix[0] === '.') return false; // a wildcard never matches a leading dot
    if (c === '*') return true; // it takes the rest of the prefix; what follows it matches the rest of the name
    if (e > 0) { if (!regex(cls(seg.slice(j + 1, e))).test(prefix[i])) return false; j = e; }
    else if (c !== '?' && c !== prefix[i]) return false;
  }
  return i === prefix.length;
}

const segMatch = (seg: string, name: string, glob: boolean) => (glob && GLOB.test(seg) ? segRegex(seg).test(name) : seg === name);

/** Whether `p` (absolute; a glob when `glob`) can name a path inside `dir`, or, when `recursive`, `dir` or a parent of it. */
function overlaps(p: string, dir: string, glob: boolean, recursive: boolean): boolean {
  const ps = parts(p), ds = parts(dir);
  for (let i = 0; i < Math.min(ps.length, ds.length); i++) if (!segMatch(ps[i], ds[i], glob)) return false;
  return ps.length >= ds.length || recursive;
}

function nameIsCredential(b: string, glob: boolean): boolean {
  if (!glob || !GLOB.test(b)) return CREDENTIAL_PREFIXES.some((n) => b.startsWith(n));
  // ponytail: a glob led by * or ? is not taken for a key name (`cat *`); keys in ~/.ssh are caught by their directory.
  return CREDENTIAL_PREFIXES.some((n) => (n.startsWith('.') || !/^[*?]/.test(b)) && globCanStart(b, n));
}

/** `p` is absolute; a glob when `glob`. */
function isCredential(p: string, home: string, glob: boolean): boolean {
  if (nameIsCredential(basename(p), glob)) return true;
  // String prefix, not `within`: `.omp/agent/agent.db` also covers its `-wal` and `-shm` files.
  if (!glob) return CREDENTIAL_HOME.some((d) => p.startsWith(join(home, d)));
  const ps = parts(p);
  return CREDENTIAL_HOME.some((d) => {
    const ds = parts(join(home, d));
    return ps.length >= ds.length && ds.every((s, i) => segMatch(ps[i], s, true));
  });
}

/** A path whose start is unknown (after a variable, or under a directory the policy could not follow), judged by its known end. */
const tailIsCredential = (t: string, glob: boolean) => nameIsCredential(basename(t), glob) || CREDENTIAL_HOME.some((d) => `/${t}`.includes(`/${d}`));

/** Bash brace expansion of comma lists (`{a,b}`); sequences (`{1..3}`) stay literal. */
function braces(s: string): string[] {
  let depth = 0, open = 0;
  const commas: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') { if (depth++ === 0) { open = i; commas.length = 0; } }
    else if (s[i] === ',' && depth === 1) commas.push(i);
    else if (s[i] === '}' && depth > 0 && --depth === 0 && commas.length) {
      const cuts = [open, ...commas, i];
      const out = cuts.slice(1).flatMap((c, j) => braces(s.slice(0, open) + s.slice(cuts[j] + 1, c) + s.slice(i + 1)));
      if (out.length > 256) throw new Unparseable('a brace expansion too large to check');
      return out;
    }
  }
  return [s];
}

interface Env { role: Role; ctx: PolicyContext; daemon: RegExp }

/** Null when the write is allowed. `p` is absolute (a glob when `glob`), or null when only known at run time. */
function writeRefusal(p: string | null, glob: boolean, recursive: boolean, what: string, { role, ctx }: Env): string | null {
  if (READ_ONLY.has(role) && !(STAGES.has(role) && p !== null && within(p, ctx.artifactsDir))) return R.readOnlyWrite(role, what);
  if (p === null) return R.unknownTarget(what);
  if (within(p, ctx.artifactsDir)) return null;
  // The worktree lives in the state directory (repos/<name>/worktrees/, D-175); inside it only its own .factory/ is protected.
  if (overlaps(p, resolve(ctx.worktree, '.factory'), glob, recursive)
    || (overlaps(p, resolve(ctx.repoRoot, '.factory'), glob, recursive) && !within(p, ctx.worktree))) return R.factoryDir(what, p, ctx.artifactsDir);
  // The rest of the state directory (the database, other runs' worktrees, every repository's main) and the user config are the daemon's.
  if (ctx.userDirs.some((d) => overlaps(p, d, glob, recursive)) && !within(p, ctx.worktree)) return R.userDir(what, p, ctx.artifactsDir);
  return null;
}

// ---------- shell parsing ----------

/** `lead`: the word starts with an expansion. `tail`: the literal text after its last expansion. */
interface Word { text: string; dynamic: boolean; quoted: boolean; glob: boolean; brace: boolean; lead: boolean; tail: string; subs: Item[][] }
interface Redir { mode: 'read' | 'write' | 'data'; target: Word }
type Node = { kind: 'cmd'; words: Word[]; redirs: Redir[] } | { kind: 'group'; body: Item[] };
type Sep = ';' | '&' | '&&' | '||' | '|';
/** A command and the operator after it (a newline or the end is `;`). */
interface Item { node: Node; sep: Sep }

const REDIR = /(\d*|&)(>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/y;
const literal = (text: string): Word => ({ text, dynamic: false, quoted: false, glob: false, brace: false, lead: false, tail: text, subs: [] });
const unknownWord = (subs: Item[][] = []): Word => ({ ...literal(''), dynamic: true, lead: true, subs });
/** `w` from character `from` on, as an option value. */
const rest = (w: Word, from: number): Word => ({ ...w, text: w.text.slice(from), tail: w.dynamic ? w.tail : w.text.slice(from) });

/** A list of commands and subshells with their operators; command substitutions hang off the words they appear in. */
function parseShell(src: string, home: string): Item[] {
  let i = 0;
  const pending: { delim: string; strip: boolean; expand: boolean; redirs: Redir[] }[] = [];

  const heredocs = () => {
    for (const h of pending.splice(0)) {
      let body = '';
      for (;;) {
        if (i >= src.length) throw new Unparseable(`an unterminated here-document ${h.delim}`);
        let end = src.indexOf('\n', i);
        if (end < 0) end = src.length;
        const line = src.slice(i, end);
        i = end + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
        if (h.expand && /\$\(|`/.test(line)) throw new Unparseable('a here-document with command substitution');
        body += `${line}\n`;
      }
      h.redirs.push({ mode: 'data', target: literal(body) }); // what the command reads on stdin: checked for the daemon's address
    }
  };

  function word(close: string | null): Word | null {
    const start = i;
    let text = '', tail = '', dynamic = false, quoted = false, glob = false, brace = false, lead = false;
    const subs: Item[][] = [];
    const add = (s: string) => { text += s; tail += s; };
    const unknown = () => { if (!dynamic && text === '') lead = true; dynamic = true; tail = ''; };
    const expand = () => {
      if (src[i] === '`') { i++; subs.push(script('`')); unknown(); return; }
      const n = src[i + 1];
      if (n === '(') {
        if (src[i + 2] === '(') {
          const e = src.indexOf('))', i + 3);
          if (e < 0) throw new Unparseable('an unclosed $(( ))');
          if (/\$\(|`/.test(src.slice(i + 3, e))) throw new Unparseable('command substitution inside $(( ))');
          i = e + 2; unknown(); return;
        }
        i += 2; subs.push(script(')')); unknown(); return;
      }
      if (n === '{') {
        const e = src.indexOf('}', i + 2);
        if (e < 0) throw new Unparseable('an unclosed ${');
        const inner = src.slice(i + 2, e);
        if (/\$|`/.test(inner)) throw new Unparseable('an expansion inside ${ }');
        i = e + 1;
        if (inner === 'HOME') add(home); else unknown();
        return;
      }
      const m = /^(?:[A-Za-z_]\w*|[\d?#@*!$-])/.exec(src.slice(i + 1, i + 65));
      if (m) { i += 1 + m[0].length; if (m[0] === 'HOME') add(home); else unknown(); return; }
      if (n === "'") unknown(); // $'…' can spell any name with escapes
      add('$'); i++;
    };
    for (;;) {
      const c = src[i];
      if (c === undefined || ' \t\n;&|()<>'.includes(c) || c === close) break;
      if (c === "'") {
        const e = src.indexOf("'", i + 1);
        if (e < 0) throw new Unparseable('an unclosed quote');
        add(src.slice(i + 1, e)); i = e + 1; quoted = true; continue;
      }
      if (c === '"') {
        i++; quoted = true;
        for (;;) {
          const d = src[i];
          if (d === undefined) throw new Unparseable('an unclosed quote');
          if (d === '"') { i++; break; }
          if (d === '\\' && src[i + 1] !== undefined && '$`"\\\n'.includes(src[i + 1])) { if (src[i + 1] !== '\n') add(src[i + 1]); i += 2; continue; }
          if (d === '$' || d === '`') { expand(); continue; }
          add(d); i++;
        }
        continue;
      }
      if (c === '\\') {
        if (src[i + 1] === undefined) throw new Unparseable('a trailing backslash');
        if (src[i + 1] !== '\n') add(src[i + 1]);
        i += 2; quoted = true; continue;
      }
      if (c === '$' || c === '`') { expand(); continue; }
      if (c === '~' && i === start) {
        const t = /^~[\w.+-]*/.exec(src.slice(i, i + 65))![0];
        if (t === '~' && (src[i + 1] === undefined || ' \t\n;&|)/'.includes(src[i + 1]))) { add(home); i++; continue; }
        if (t.length > 1) { i += t.length; unknown(); continue; } // ~user, ~+, ~-
      }
      if ('*?['.includes(c)) glob = true;
      if (c === '{') brace = true;
      add(c); i++;
    }
    return i === start ? null : { text, dynamic, quoted, glob, brace, lead, tail, subs };
  }

  function simple(close: string | null): Extract<Node, { kind: 'cmd' }> {
    const words: Word[] = [], redirs: Redir[] = [];
    for (;;) {
      const c = src[i];
      if (c === ' ' || c === '\t') { i++; continue; }
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if ((c === '<' || c === '>') && src[i + 1] === '(') { i += 2; words.push(unknownWord([script(')')])); continue; }
      REDIR.lastIndex = i;
      const r = REDIR.exec(src);
      if (r) {
        i += r[0].length;
        while (src[i] === ' ' || src[i] === '\t') i++;
        const op = r[2];
        const target = word(close);
        if (!target) throw new Unparseable(`a ${op} without a target`);
        if (op === '<<' || op === '<<-') { pending.push({ delim: target.text, strip: op === '<<-', expand: !target.quoted, redirs }); continue; }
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

  function script(close: ')' | '`' | null): Item[] {
    const items: Item[] = [];
    let open = false;          // the last item can still take an operator
    let need: string | null = null; // after `&&`, `||` or `|` a command must follow
    const finish = () => { if (need) throw new Unparseable(`nothing after ${need}`); return items; };
    for (;;) {
      const c = src[i];
      if (c === undefined) {
        if (close) throw new Unparseable(`a missing ${close}`);
        if (pending.length) heredocs();
        return finish();
      }
      if (c === close) { i++; return finish(); }
      if (c === ' ' || c === '\t') { i++; continue; }
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '\n') { i++; heredocs(); open = false; continue; } // a newline ends a command, or continues after `&&`, `||`, `|`
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      const op = /^(?:&&|\|\||;;|\|&|[;&|])/.exec(src.slice(i, i + 2))?.[0];
      if (op) {
        if (op === ';;') throw new Unparseable('`;;` outside `case`');
        if (!open) throw new Unparseable(`an unexpected ${op}`);
        i += op.length;
        items[items.length - 1].sep = op === '|&' ? '|' : op as Sep;
        open = false;
        need = op === '&&' || op === '||' || op === '|' || op === '|&' ? op : null;
        continue;
      }
      if (c === ')') throw new Unparseable('an unbalanced )');
      if (c === '(') {
        if (src[i + 1] === '(') throw new Unparseable('arithmetic (( ))');
        if (open) throw new Unparseable('an unexpected (');
        i++;
        const body = script(')');
        if (!body.length) throw new Unparseable('an empty subshell');
        items.push({ node: { kind: 'group', body }, sep: ';' }); open = true; need = null; continue;
      }
      const n = simple(close);
      if (open && n.words.length) throw new Unparseable('a word after )'); // only redirects may follow a subshell
      items.push({ node: n, sep: ';' }); open = true; need = null;
    }
  }

  return script(null);
}

// ---------- shell judging ----------

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time']);
const ASSIGN = /^[A-Za-z_]\w*\+?=/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const NPX = new Set(['npx', 'bunx', 'pnpx']);
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node']);
/** Wrappers that run their operand as a command, with the options that take a value. */
const PREFIX: Record<string, string[]> = {
  command: [], builtin: [], exec: ['-a'], nohup: [], time: ['-f', '-o'], setsid: [], stdbuf: ['-i', '-o', '-e'], nice: ['-n'], ionice: ['-c', '-n', '-p'],
  sudo: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-R', '--user', '--group', '--close-from', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user', '--chroot'],
  doas: ['-u', '-C'],
};
const WRITERS = new Set(['rm', 'rmdir', 'touch', 'mkdir', 'chmod', 'chown', 'chgrp', 'truncate', 'tee', 'unlink', 'shred', 'patch', 'sqlite3']);
/** Writers whose flag makes them act on everything under a directory operand. */
const RECURSIVE: Record<string, RegExp> = { rm: /^-[^-]*[rR]|^--recursive$/, chmod: /^-[^-]*R|^--recursive$/, chown: /^-[^-]*R|^--recursive$/, chgrp: /^-[^-]*R|^--recursive$/ };
const TO_LAST = new Set(['mv', 'cp', 'install', 'ln', 'rsync']);
/** Commands that read the files their operands name: an operand known only at run time could be a credential file. */
const READERS = new Set(['cat', 'tac', 'nl', 'head', 'tail', 'less', 'more', 'bat', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk', 'gawk',
  'cut', 'sort', 'uniq', 'wc', 'od', 'xxd', 'hexdump', 'base64', 'base32', 'strings', 'jq', 'yq', 'source', '.', 'cp', 'mv', 'scp', 'rsync', 'tar', 'zip',
  'diff', 'cmp', 'comm', 'paste', 'column', 'file', 'md5sum', 'sha256sum', 'openssl', 'gpg']);
const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'blame', 'annotate', 'grep', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
  'merge-base', 'cat-file', 'describe', 'shortlog', 'show-ref', 'for-each-ref', 'name-rev', 'whatchanged', 'help', 'version']);
const BRANCH_LIST = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current', '--verbose', '--no-color']);
const ENTRY = /\/factory\/src\/(cli|daemon)\/main\.ts$/;
const ENTRY_TAIL = /(^|\/)(cli|daemon)\/main\.ts$/; // under a directory the policy could not follow
const DEVICES = /^\/dev\/(null|stdout|stderr|fd\/\d+)$/;

/** At most 16 possible directories are followed; past that the directory is unknown. */
const settle = (cs: Cwd[]): Cwd[] => { const u = [...new Set(cs)]; return u.length > 16 ? [null] : u; };
const chdir = (d: Word | undefined, cwds: Cwd[]): Cwd[] => (!d || d.dynamic || d.glob || d.brace ? [null] : settle(cwds.map((c) => resolveIn(d.text, c))));
const texts = (w: Word): string[] => (w.brace ? braces(w.text) : [w.text]);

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

/** Values of the given options: `short` letters (inside a cluster too, value attached or next) and `long` names (`=value` or next; a unique prefix counts, as getopt allows). */
function optValues(args: Word[], short: string, long: string[]): Word[] {
  const out: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (t === '--') break;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const flag = eq < 0 ? t : t.slice(0, eq);
      if (flag.length < 4 || !long.some((l) => l.startsWith(flag))) continue;
      const v = eq < 0 ? args[++k] : rest(args[k], eq + 1);
      if (v) out.push(v);
    } else if (short && /^-[^-]/.test(t)) {
      const j = [...t].findIndex((c, n) => n > 0 && short.includes(c));
      if (j < 0) continue;
      const v = j + 1 < t.length ? rest(args[k], j + 1) : args[++k];
      if (v) out.push(v);
    }
  }
  return out;
}

/** What a wrapper runs: an argv or a script, with the directory it runs in when the wrapper changes it; undefined when `w` is not a wrapper. */
type Inner = ({ argv: Word[] } | { script: string }) & { cwds?: Cwd[] };

function npxArgv(w: Word[], from: number): Inner {
  let k = from;
  for (; k < w.length && w[k].text.startsWith('-'); k++) {
    const t = w[k].text;
    if (t === '-c' || t === '--call') return { script: joinScript(w.slice(k + 1, k + 2)) };
    const c = /^(?:-c|--call)=/.exec(t);
    if (c) return { script: joinScript([rest(w[k], c[0].length)]) };
    if (t === '-p' || t === '--package') k++;
    if (t === '--') { k++; break; }
  }
  const tail = w.slice(k);
  if (!tail.length) return { argv: [] };
  return { argv: [{ ...tail[0], text: tail[0].text.replace(/(.)@[^/]*$/, '$1') }, ...tail.slice(1)] }; // pkg@1.2, @scope/pkg@latest
}

function envInner(w: Word[], cwds: Cwd[]): Inner {
  let dir: Word | undefined, moved = false, k = 1;
  const where = () => (moved ? { cwds: chdir(dir, cwds) } : {});
  for (; k < w.length; k++) {
    const t = w[k].text;
    if (t === '-') continue;
    if (t === '--') { k++; break; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const flag = eq < 0 ? t : t.slice(0, eq);
      if (flag === '--split-string') return { script: joinScript(eq < 0 ? w.slice(k + 1) : [rest(w[k], eq + 1), ...w.slice(k + 1)]), ...where() };
      if (flag === '--chdir') { dir = eq < 0 ? w[++k] : rest(w[k], eq + 1); moved = true; } else if (flag === '--unset' && eq < 0) k++;
      continue;
    }
    if (t.startsWith('-')) {
      for (let j = 1; j < t.length; j++) {
        const c = t[j];
        if ('i0v'.includes(c)) continue;
        if (!'uCS'.includes(c)) throw new Unparseable(`env -${c}`);
        const v = j + 1 < t.length ? rest(w[k], j + 1) : w[++k];
        if (c === 'S') return { script: joinScript(v ? [v, ...w.slice(k + 1)] : []), ...where() };
        if (c === 'C') { dir = v; moved = true; }
        break;
      }
      continue;
    }
    if (!ASSIGN.test(t)) break;
  }
  return { argv: w.slice(k), ...where() };
}

function unwrap(name: string, w: Word[], cwds: Cwd[]): Inner | undefined {
  if (Object.hasOwn(PREFIX, name)) {
    const k = afterOptions(w, 1, PREFIX[name]);
    const d = name === 'sudo' ? optValues(w.slice(1, k), 'D', ['--chdir']).at(-1) : undefined;
    return { argv: w.slice(k), ...(d ? { cwds: chdir(d, cwds) } : {}) };
  }
  if (name === 'timeout') return { argv: w.slice(afterOptions(w, 1, ['-s', '--signal', '-k', '--kill-after']) + 1) };
  if (name === 'xargs') {
    const tail = w.slice(afterOptions(w, 1, ['-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-s', '-a']));
    return { argv: [...(tail.length ? tail : [literal('echo')]), unknownWord()] }; // stdin supplies more arguments
  }
  if (name === 'eval') return { script: joinScript(w.slice(1)) };
  if (NPX.has(name)) return npxArgv(w, 1);
  if (RUNNERS.has(name) && ['exec', 'x', 'dlx'].includes(w[1]?.text ?? '')) return npxArgv(w, 2);
  if (name === 'env') return envInner(w, cwds);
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
      return { script: w[k].text };
    }
    if (flags.includes('s') || k >= w.length) throw new Unparseable(`${name} reading commands from stdin`);
    return { argv: [] }; // a script file: not readable from a pure function
  }
  return undefined;
}

function operands(args: Word[]): Word[] {
  const ops: Word[] = [];
  let all = false;
  for (const a of args) {
    if (!all && a.text === '--') all = true;
    else if (all || !a.text.startsWith('-') || a.text === '-') ops.push(a);
  }
  return ops;
}

/** `dest/<basename of src>`: where a copy or move into a directory lands. A source known only at run time may be any name, dotfiles included. */
function into(dest: Word, src: Word): Word[] {
  const names = src.dynamic ? ['.*', '*'] : [basename(src.text)];
  return names.map((n) => ({ ...dest, text: join(dest.text, n), glob: dest.glob || src.glob || src.dynamic, brace: dest.brace || src.brace }));
}

/** Paths a file utility writes; `recursive` when it acts on everything under them. Null when `name` is not a file utility. */
function writeTargets(name: string, args: Word[]): { w: Word; recursive: boolean }[] | null {
  const ops = operands(args);
  if (WRITERS.has(name)) {
    const recursive = Object.hasOwn(RECURSIVE, name) && args.some((a) => RECURSIVE[name].test(a.text));
    return ops.map((w) => ({ w, recursive }));
  }
  if (TO_LAST.has(name)) {
    const t = args.findIndex((a) => a.text === '-t' || a.text === '--target-directory');
    const long = args.find((a) => a.text.startsWith('--target-directory='));
    const dest = long ? rest(long, 19) : t >= 0 ? args[t + 1] : ops.at(-1);
    if (!dest) return [];
    // A recursive copy brings a tree the policy cannot see: where it lands is checked with everything under it.
    const tree = (name === 'cp' || name === 'rsync') && args.some((a) => /^-[^-]*[rRa]|^--(?:recursive|archive)$/.test(a.text));
    const merge = tree && args.some((a) => /^-[^-]*T|^--no-target-directory$/.test(a.text)); // `cp -rT src dest`: src's contents into dest
    const out = [{ w: dest, recursive: merge || (name === 'rsync' && args.some((a) => a.text.startsWith('--del'))) }];
    for (const s of ops.filter((o) => o !== dest)) {
      // `rsync src/ dest`: the contents of src land in dest itself (as `cp -r src/. dest` does, through `into`)
      const lands = name === 'rsync' && s.text.endsWith('/') ? [dest] : into(dest, s);
      out.push(...lands.map((w) => ({ w, recursive: tree })));
      if (name === 'mv') out.push({ w: s, recursive: true }); // moving a directory moves everything under it
    }
    return out;
  }
  if (name === 'find') {
    if (!args.some((a) => a.text === '-delete')) return null;
    let k = 0;
    while (['-H', '-L', '-P'].includes(args[k]?.text)) k++;
    const starts: Word[] = [];
    for (; k < args.length && !/^[-(!]/.test(args[k].text); k++) starts.push(args[k]);
    return (starts.length ? starts : [literal('.')]).map((w) => ({ w, recursive: true }));
  }
  if (name === 'dd') return args.filter((a) => a.text.startsWith('of=')).map((a) => ({ w: rest(a, 3), recursive: false }));
  if ((name === 'sed' || name === 'perl') && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a.text))) return ops.map((w) => ({ w, recursive: false }));
  return null;
}

/** Files a command writes through an output option (or, for `wget` and `curl -O`, into the current directory). `-` is stdout. */
function outputTargets(name: string, args: Word[]): Word[] {
  let out: Word[] = [];
  if (name === 'curl') {
    const dir = optValues(args, '', ['--output-dir']);
    const remote = args.some((a) => /^-[^-]*O|^--remote-name/.test(a.text));
    out = [...optValues(args, 'oDc', ['--output', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--libcurl', '--etag-save']),
      ...dir, ...(remote && !dir.length ? [literal('.')] : [])];
  } else if (name === 'wget') {
    const doc = optValues(args, 'O', ['--output-document']);
    const dir = optValues(args, 'P', ['--directory-prefix']);
    const cwd = !doc.length && !args.some((a) => a.text === '--spider') && !dir.length ? [literal('.')] : [];
    out = [...doc, ...dir, ...optValues(args, 'oa', ['--output-file', '--append-output']), ...cwd];
  } else if (name === 'sort') out = optValues(args, 'o', ['--output']);
  return out.filter((w) => w.text !== '-');
}

/** `stream`: the target is written as an output stream, so a device such as /dev/null is fine. */
function writeCheck(w: Word, what: string, cwds: Cwd[], env: Env, recursive: boolean, stream: boolean): void {
  if (stream && !w.dynamic && DEVICES.test(w.text)) return;
  for (const x of w.dynamic ? [null] : texts(w)) {
    for (const cwd of cwds) {
      const r = writeRefusal(x === null ? null : resolveIn(x, cwd), w.glob, recursive, what, env);
      if (r) deny(r);
    }
  }
}

/** Refuses `w` when it can name a credential file. `reader` names the command when it reads its operands: then a path the policy cannot resolve is refused too. */
function credentialCheck(w: Word, cwds: Cwd[], env: Env, reader: string | null): void {
  if (w.dynamic) {
    for (const t of w.brace ? braces(w.tail) : [w.tail]) if (tailIsCredential(t, w.glob)) deny(R.credential(`…${t}`));
    if (reader) deny(R.unknownRead(reader)); // a variable may hold any directory (`$D/hosts.yml`) or a `..`
    return;
  }
  let unresolved = false;
  for (const x of texts(w)) {
    for (const s of new Set([x, x.slice(x.indexOf('=') + 1)].flatMap((y) => [y, y.replace(/^@/, '')]))) { // --file=PATH, curl's @PATH
      for (const cwd of cwds) {
        const p = resolveIn(s, cwd);
        if (p === null ? tailIsCredential(s, w.glob) : isCredential(p, env.ctx.home, w.glob)) deny(R.credential(s));
        if (p === null) unresolved = true;
      }
    }
  }
  if (unresolved && reader) deny(R.unknownRead(reader)); // relative to a directory the policy could not follow
}

/** Whether `w` names a factory entrypoint (`factory/src/cli/main.ts` or `…/daemon/main.ts`), resolved against the directory it runs in. */
function runsEntry(w: Word, cwds: Cwd[]): boolean {
  if (w.dynamic) return false;
  const x = w.text.slice(w.text.indexOf('=') + 1); // --import=PATH
  return cwds.some((c) => { const p = resolveIn(x, c); return p === null ? ENTRY_TAIL.test(x) : ENTRY.test(p); });
}

const NODE_PRELOAD = /^(?:-r|--require|--import|--loader|--experimental-loader)$/;

/** Whether node's options, up to the script operand, ask for a syntax check. A dynamic word or an option whose value is the next word ends the scan (not check mode), except a preload, whose value is skipped. */
function nodeChecks(args: Word[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.dynamic || !a.text.startsWith('-') || a.text === '--' || a.text === '-') return false;
    if (a.text === '-c' || a.text === '--check') return true;
    if (NODE_PRELOAD.test(a.text)) k++;
    else if (/^(?:-e|-p|--eval|--print|-pe)$/.test(a.text)) return false; // inline code runs
  }
  return false;
}

/** Whether an interpreter runs a factory entrypoint. `node [options] --check FILE` only parses FILE, but its preloads still run. */
function interpreterRuns(name: string, args: Word[], cwds: Cwd[]): boolean {
  if ((name === 'node' || name === 'nodejs') && nodeChecks(args)) {
    return args.some((a, k) => (NODE_PRELOAD.test(a.text.split('=')[0]) || NODE_PRELOAD.test(args[k - 1]?.text ?? '')) && runsEntry(a, cwds));
  }
  return args.some((a) => runsEntry(a, cwds));
}

function judgeGit(args: Word[], cwds: Cwd[], env: Env): void {
  const { role } = env;
  let k = 0;
  for (; k < args.length && args[k].text.startsWith('-'); k++) {
    const t = args[k].text;
    if (t === '-c' && (args[k + 1]?.dynamic || /^alias\./i.test(args[k + 1]?.text ?? ''))) throw new Unparseable('a git alias set on the command line');
    if (t === '-C') cwds = chdir(args[++k], cwds);
    else if (['-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(t)) k++;
  }
  const sub = args[k];
  if (!sub) return;
  if (sub.dynamic) throw new Unparseable('a git subcommand that is not a literal');
  if (sub.text === 'push') deny(R.push(role));
  if (sub.text === 'worktree') deny(R.worktree);
  const after = args.slice(k + 1);
  const outs = optValues(after, sub.text === 'format-patch' ? 'o' : '', ['--output', '--output-directory']);
  if (sub.text === 'format-patch' && !outs.length && !after.some((a) => a.text === '--stdout')) outs.push(literal('.'));
  if (READ_ONLY.has(role)) {
    const read = !outs.length && (sub.text === 'branch' ? after.every((a) => BRANCH_LIST.has(a.text))
      : sub.text === 'stash' ? ['list', 'show'].includes(after[0]?.text ?? '')
      : GIT_READS.has(sub.text));
    if (!read) deny(R.readOnlyGit(role, sub.text));
    return;
  }
  for (const o of outs) writeCheck(o, `\`git ${sub.text}\` writing ${o.text || '?'}`, cwds, env, false, true);
}

const GH_API_SHORT: Record<string, string> = { X: '--method', f: '--raw-field', F: '--field', H: '--header', q: '--jq', t: '--template', p: '--preview' };
const GH_API_VALUE = new Set(Object.values(GH_API_SHORT).concat('--input', '--hostname', '--cache'));
const GH_API_BOOL = new Set(['--include', '--paginate', '--silent', '--slurp', '--verbose', '--help']);

function judgeGh(args: Word[], role: Role): void {
  const sub = args[0];
  if (!sub) return;
  if (sub.dynamic) throw new Unparseable('a gh subcommand that is not a literal');
  if (sub.text === 'pr') deny(R.pr(role));
  if (sub.text !== 'api') return;
  // Parsed as gh's flag parser does: an option that takes a value takes the next argument whatever it looks like.
  let method: string | null = null, body = false;
  for (let k = 1; k < args.length; k++) {
    const a = args[k], t = a.text;
    if (a.dynamic && (a.lead || t.startsWith('-'))) throw new Unparseable('a gh api argument that is not a literal'); // `--$X` too
    if (t === '--') break;
    let flag: string, v: Word | undefined;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      flag = eq < 0 ? t : t.slice(0, eq);
      if (GH_API_BOOL.has(flag)) continue;
      if (!GH_API_VALUE.has(flag)) throw new Unparseable(`gh api ${flag}`);
      v = eq < 0 ? args[++k] : rest(a, eq + 1);
    } else if (t.startsWith('-') && t !== '-') {
      let j = 1;
      while (t[j] === 'i') j++; // --include
      if (j === t.length) continue;
      if (!Object.hasOwn(GH_API_SHORT, t[j])) throw new Unparseable(`gh api -${t[j]}`);
      flag = GH_API_SHORT[t[j]];
      v = j + 1 < t.length ? rest(a, t[j + 1] === '=' ? j + 2 : j + 1) : args[++k];
    } else continue;
    if (flag === '--method') method = !v || v.dynamic ? '?' : v.text.toUpperCase();
    else if (flag === '--raw-field' || flag === '--field' || flag === '--input') body = true;
  }
  // gh's own rule: GET unless a body is given, then POST.
  if ((method ?? (body ? 'POST' : 'GET')) !== 'GET') deny(R.ghApi);
}

/**
 * Judges one simple command run in any of `outer`; returns the directories it leaves the shell in when it succeeds.
 * `stdinData`: the command's stdin is a here-document or here-string, whose text was checked with its arguments.
 */
function judgeArgv(words: Word[], outer: Cwd[], env: Env, stdinData = false): Cwd[] {
  let w = words, cwds = outer, inShell = true; // inShell: not yet inside a wrapper that runs a separate process
  let name: string;
  for (;;) {
    let k = 0;
    while (k < w.length && !w[k].dynamic && (ASSIGN.test(w[k].text) || (!w[k].quoted && KEYWORDS.has(w[k].text)))) k++;
    w = w.slice(k);
    if (!w.length) return outer;
    if (w[0].dynamic) throw new Unparseable('a command name that is not a literal');
    name = basename(w[0].text);
    if (['case', 'function', 'coproc', 'select'].includes(name)) throw new Unparseable(`\`${name}\``);
    if (name === 'for') return outer; // the loop body follows as its own commands
    const inner = unwrap(name, w, cwds);
    if (!inner) break;
    if ('script' in inner) {
      const end = judgeList(parseShell(inner.script, env.ctx.home), inner.cwds ?? cwds, env);
      return name === 'eval' && inShell ? end : outer;
    }
    if (name !== 'command' && name !== 'builtin') inShell = false;
    w = inner.argv;
    cwds = inner.cwds ?? cwds;
  }
  const args = w.slice(1);
  if (name === 'cd' || name === 'pushd' || name === 'popd') {
    if (!inShell) return outer; // `env cd`, `sudo cd`: a child process, the shell stays put
    const to = args.find((a) => !a.text.startsWith('-') || a.text === '-');
    if (name === 'popd' || (name === 'pushd' && !to)) return [null];
    if (!to) return [env.ctx.home];
    return to.text === '-' ? [null] : chdir(to, cwds);
  }
  if (name === 'factory' || runsEntry(w[0], cwds) || (INTERPRETERS.has(name) && interpreterRuns(name, args, cwds))) deny(R.factory);
  // Options or URLs read from stdin can name the daemon; only a here-document or here-string is checked.
  const config = name === 'curl' ? optValues(args, 'K', ['--config']) : name === 'wget' ? optValues(args, 'i', ['--input-file']) : [];
  if (!stdinData && config.some((c) => c.dynamic || ['-', '/dev/stdin', '/dev/fd/0'].includes(c.text))) deny(R.daemonStdin(name, env.ctx.port));
  const reader = READERS.has(name) ? `\`${name}\`` : null;
  for (const a of w) credentialCheck(a, cwds, env, a === w[0] ? null : reader);
  if (name === 'git') { judgeGit(args, cwds, env); return outer; }
  if (name === 'gh') { judgeGh(args, env.role); return outer; }
  const targets = writeTargets(name, args);
  if (targets && !targets.length && READ_ONLY.has(env.role)) deny(R.readOnlyWrite(env.role, `\`${name}\``));
  const stream = name === 'tee' || name === 'dd'; // they write data to their targets; other file utilities change the files themselves
  for (const { w: t, recursive } of targets ?? []) writeCheck(t, `\`${name}\` on ${t.text || '?'}`, cwds, env, recursive, stream);
  for (const t of outputTargets(name, args)) writeCheck(t, `\`${name}\` on ${t.text || '?'}`, cwds, env, false, true);
  return outer;
}

function judgeCmd(n: Extract<Node, { kind: 'cmd' }>, cwds: Cwd[], env: Env): Cwd[] {
  // A here-document that plain `git` reads is text it stores (`git commit -F -`), never a destination: it may name the daemon address.
  const inert = n.words.length > 0 && !n.words[0].dynamic && basename(n.words[0].text) === 'git';
  const subsOf = [...n.words, ...n.redirs.map((r) => r.target)];
  for (const w of subsOf) for (const s of w.subs) judgeList(s, cwds, env);
  const all = [...n.words, ...n.redirs.filter((r) => !(inert && r.mode === 'data')).map((r) => r.target)];
  // The destination as the program receives it: after quoting, brace expansion, and across adjacent arguments (`nc host port`).
  if (env.daemon.test(all.flatMap(texts).join(' '))) deny(R.daemon(env.ctx.port));
  for (const { mode, target: t } of n.redirs) {
    if (mode === 'read') credentialCheck(t, cwds, env, 'a `<` redirect');
    if (mode === 'write') writeCheck(t, `a redirect to ${t.text || '?'}`, cwds, env, false, true);
  }
  return judgeArgv(n.words, cwds, env, n.redirs.some((r) => r.mode === 'data'));
}

/**
 * Judges a command list run in any of `cwds`; returns the directories it may leave the shell in. A `cd` counts only where it
 * runs in the shell itself (not in a pipeline, a background job or a subshell), and the commands after it see both the
 * directory it changed to and, where it can have failed or been skipped (`;`, `||`), the one before.
 */
function judgeList(items: Item[], cwds: Cwd[], env: Env): Cwd[] {
  let i = 0;
  while (i < items.length) {
    let ok = cwds, fail: Cwd[] = [], op: Sep = '&&';
    for (;;) {
      const pipe: Node[] = [];
      let it: Item;
      do { it = items[i++]; pipe.push(it.node); } while (it.sep === '|');
      const run = op === '&&' ? ok : fail;
      let r = { ok: run, fail: run };
      if (pipe.length > 1) for (const n of pipe) judgeNode(n, run, env);
      else r = judgeNode(pipe[0], run, env);
      if (op === '&&') { ok = r.ok; fail = settle([...fail, ...r.fail]); } else { fail = r.fail; ok = settle([...ok, ...r.ok]); }
      op = it.sep;
      if (op === ';' || op === '&') break;
    }
    if (op === ';') cwds = settle([...ok, ...fail]); // `&`: a background list leaves the shell where it was
  }
  return cwds;
}

/** `! cmd` inverts its status, so a `||` after it runs where it succeeded (after a `cd`, in the new directory). */
function negated(words: Word[]): boolean {
  let neg = false;
  for (const w of words) {
    if (w.dynamic || w.quoted || !KEYWORDS.has(w.text)) break;
    if (w.text === '!') neg = !neg;
  }
  return neg;
}

function judgeNode(n: Node, cwds: Cwd[], env: Env): { ok: Cwd[]; fail: Cwd[] } {
  if (n.kind === 'group') { judgeList(n.body, cwds, env); return { ok: cwds, fail: cwds }; }
  const ok = judgeCmd(n, cwds, env);
  return negated(n.words) ? { ok: cwds, fail: ok } : { ok, fail: cwds };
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

function judgeCall(role: Role, call: ToolCall, ctx: PolicyContext): void {
  // Any loopback address with the daemon port: URLs, curl/nc arguments, /dev/tcp paths.
  const env: Env = { role, ctx, daemon: new RegExp(`(?:localhost|127(?:\\.\\d{1,3}){3}|0\\.0\\.0\\.0|\\[?::1?\\]?)[:/ \\t]+${ctx.port}(?!\\d)`, 'i') };
  const input = call.input ?? {};
  // Bash is checked per parsed command; file content is no call, so writing a doc that names the port is fine.
  if (!['bash', 'write', 'edit', 'ast_edit'].includes(call.toolName) && env.daemon.test(JSON.stringify(input))) deny(R.daemon(ctx.port));
  const toolPath = (p: string) => resolve(ctx.worktree, p === '~' || p.startsWith('~/') ? ctx.home + p.slice(1) : p);
  switch (call.toolName) {
    case 'ask': return deny(R.ask);
    case 'eval': return deny(R.eval(role));
    case 'github': case 'gitlab': return deny(R.forge(call.toolName, role));
    case 'bash':
      if (typeof input.command !== 'string') throw new Unparseable('no command string');
      judgeList(parseShell(input.command, ctx.home), [ctx.worktree], env);
      return;
    case 'write': case 'edit': case 'ast_edit': {
      const paths = editedPaths(input);
      if (!paths.length) throw new Unparseable(`a ${call.toolName} call that names no file`);
      const tree = call.toolName === 'ast_edit'; // takes directories and globs, and edits everything under them
      for (const p of paths) {
        const r = writeRefusal(toolPath(p), tree && GLOB.test(p), tree, `\`${call.toolName}\` on ${p}`, env);
        if (r) deny(r);
      }
      return;
    }
    case 'debug':
      if (READ_ONLY.has(role)) deny(R.readOnlyDebug(role));
      if (input.action === 'launch' && typeof input.program === 'string') {
        judgeArgv([literal(input.program), ...strings(input.args).map(literal)], [ctx.worktree], env);
      }
      return;
    default:
      for (const key of ['path', 'paths', 'file', 'files', 'cwd']) {
        for (const raw of strings(input[key]).flatMap((s) => s.split(';'))) {
          const p = raw.trim().replace(/^!/, '').replace(/:(?:raw|-?\d)[^/]*$/, ''); // drop read selectors like `:50-80`
          if (!p || /^[a-z][\w+.-]*:\/\//i.test(p)) continue;
          for (const x of braces(p)) if (isCredential(toolPath(x), ctx.home, GLOB.test(x))) deny(R.credential(raw.trim()));
        }
      }
  }
}

export function decide(role: Role, call: ToolCall, ctx: PolicyContext): Decision {
  try {
    judgeCall(role, call, ctx);
    return { allow: true };
  } catch (e) {
    if (e instanceof Denied) return { allow: false, reason: e.message };
    if (e instanceof Unparseable) return { allow: false, reason: R.unparseable(e.message) };
    throw e;
  }
}
