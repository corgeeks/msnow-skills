import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { Store } from './store.ts';
import type { ItemOutputs, WorkItem } from '../shared/types.ts';

// D-112: review material an agent stages in `runs/<run_id>/` is copied into a content-addressed blob store when a gate opens.

// ponytail: blobs are never garbage-collected (only the per-run staging dir is removed); add a sweep of unreferenced blobs if the store grows too large.
export const MAX_FILE = 20 << 20;
export const MAX_FILES = 50;
export const MAX_TOTAL = 100 << 20;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.html': 'text/html', '.md': 'text/markdown', '.mmd': 'text/vnd.mermaid',
  '.diff': 'text/x-diff', '.patch': 'text/x-diff', '.txt': 'text/plain',
};

/** The gate-artifact MIME type of a file name, undefined for a type the store does not take. */
export const artifactMime = (name: string): string | undefined => MIME[extname(name).toLowerCase()];

export interface IngestedFile { name: string; mime: string; size: number; sha256: string }
/** A file stored from memory; `data` null: larger than MAX_FILE, so it was not read. */
export interface Generated { name: string; data: Buffer | null }
export interface Ingested { files: IngestedFile[]; skipped: { name: string; reason: string }[] }

/** Reads at most `limit` bytes of a regular file without following a final symlink; undefined if it is not one (or changed since lstat). */
function readRegular(path: string, limit: number): Buffer | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    if (['ELOOP', 'ENOENT', 'ENXIO'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit) return undefined;
    const buf = Buffer.alloc(st.size); // a file that grows after fstat is cut at this size; one that shrinks yields fewer bytes
    let n = 0;
    while (n < buf.length) {
      const r = readSync(fd, buf, n, buf.length - n, n);
      if (r === 0) break;
      n += r;
    }
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

/** Reads `blob` back and compares it to the bytes it should hold; unreadable counts as not intact. */
const intact = (blob: string, data: Buffer): boolean => {
  try { return readRegular(blob, data.length)?.equals(data) ?? false; } catch { return false; }
};

/** Makes `blobsDir/<sha256>` hold `data`. An existing regular file is reused only if it reads back identical; a truncated, altered, unreadable or non-regular entry (symlink, ...) is replaced by rename. A directory is left untouched and returned as a skip reason. The temp file is created exclusively and removed if publication fails. */
function storeBlob(blobsDir: string, sha256: string, data: Buffer): string | undefined {
  const blob = join(blobsDir, sha256);
  const st = lstatSync(blob, { throwIfNoEntry: false });
  if (st?.isDirectory()) return 'blob path is a directory';
  if (st?.isFile() && intact(blob, data)) return;
  mkdirSync(blobsDir, { recursive: true });
  const tmp = `${blob}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: 'wx' });
    renameSync(tmp, blob);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** The first of `paths` that is a symlink. The store root and its directories (`runs`, `blobs`) must be real: a write or recursive delete through a link would leave the store. */
export const symlinked = (...paths: string[]): string | undefined => paths.find((p) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink());

/** Copies the staging dir's top-level regular files with an allowed name, type and size into `blobsDir/<sha256>`. `generated` (the merge gate's diff, a design or decision gate's committed draft files) is stored from memory, first and independent of the staging dir, so it gets the first slots and survives an unusable staging dir; a staged file of such a name is ignored. Generated files pass the same name, type, size and count rules. A missing staging dir yields nothing; a symlinked staging dir, store root, `runs` or `blobs` dir is refused; an unreadable staging dir is reported as skipped. */
export function ingest(stagingDir: string, blobsDir: string, generated: Generated | Generated[] = []): Ingested {
  const gen = [generated].flat();
  const out: Ingested = { files: [], skipped: [] };
  try {
    const storeLink = symlinked(dirname(blobsDir), blobsDir);
    if (storeLink) { out.skipped.push({ name: basename(storeLink), reason: 'symlinked store directory' }); return out; }
  } catch (e) { // an unsearchable store root: open the gate with a notice rather than fail the run
    out.skipped.push({ name: '(artifact store)', reason: `unreadable: ${(e as NodeJS.ErrnoException).code ?? 'error'}` });
    return out;
  }
  let total = 0;
  const add = (name: string, data: Buffer) => {
    const mime = MIME[extname(name).toLowerCase()];
    const sha256 = createHash('sha256').update(data).digest('hex');
    const bad = storeBlob(blobsDir, sha256, data);
    if (bad) { out.skipped.push({ name, reason: bad }); return; }
    total += data.length;
    out.files.push({ name, mime, size: data.length, sha256 });
  };
  for (const { name, data } of gen) {
    const reason = !NAME.test(name) ? 'invalid name' : !MIME[extname(name).toLowerCase()] ? 'unsupported type' : !data || data.length > MAX_FILE ? 'over 20 MiB'
      : out.files.length >= MAX_FILES ? 'over 50 files' : total + data.length > MAX_TOTAL ? 'over 100 MiB total' : undefined;
    if (reason || !data) { out.skipped.push({ name, reason: reason! }); continue; }
    try { add(name, data); } catch (e) { out.skipped.push({ name, reason: `unreadable: ${(e as NodeJS.ErrnoException).code ?? 'error'}` }); }
  }
  let names: string[];
  try {
    const link = symlinked(dirname(stagingDir)); // `runs` first: lstat of the run dir would traverse it
    if (link) { out.skipped.push({ name: basename(link), reason: 'symlinked store directory' }); return out; }
    const dir = lstatSync(stagingDir, { throwIfNoEntry: false });
    if (!dir) return out;
    if (!dir.isDirectory()) { out.skipped.push({ name: '(staging dir)', reason: 'not a directory' }); return out; }
    names = readdirSync(stagingDir).sort();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') out.skipped.push({ name: '(staging dir)', reason: `unreadable: ${code ?? 'error'}` }); // vanished after lstat = nothing staged
    return out;
  }
  for (const name of names) {
    if (gen.some((g) => g.name === name)) continue;
    const skip = (reason: string) => out.skipped.push({ name, reason });
    if (!NAME.test(name)) { skip('invalid name'); continue; }
    try {
      const path = join(stagingDir, name);
      const st = lstatSync(path);
      if (!st.isFile()) { skip('not a regular file'); continue; }
      if (!MIME[extname(name).toLowerCase()]) { skip('unsupported type'); continue; }
      if (st.size > MAX_FILE) { skip('over 20 MiB'); continue; }
      if (out.files.length >= MAX_FILES) { skip('over 50 files'); continue; }
      if (total + st.size > MAX_TOTAL) { skip('over 100 MiB total'); continue; }
      const data = readRegular(path, MAX_FILE);
      if (!data) { skip('not a regular file'); continue; }
      if (total + data.length > MAX_TOTAL) { skip('over 100 MiB total'); continue; } // the file may have grown since lstat
      add(name, data);
    } catch (e) { skip(`unreadable: ${(e as NodeJS.ErrnoException).code ?? 'error'}`); } // one bad file never aborts the gate
  }
  return out;
}

// D-120: what a finished item commits under `docs/factory/artifacts/<id>-<slug>/` reaches its later siblings by path.
const ARTIFACTS = 'docs/factory/artifacts';

/**
 * The PR title of an item, which is also the squash subject on `main` (D-171). An item title that is a Conventional Commit header
 * (`type(scope)!: description`) keeps its prefix, with the item id after it: `feat(factory): #170 move items`. Any other title is `#170 title`.
 */
export const CONVENTIONAL_HEADER = /^([a-z]+(?:\([^()\s]+\))?!?): +(\S.*)$/s;
export const prTitle = (id: number, title: string) => {
  const m = CONVENTIONAL_HEADER.exec(title);
  return m ? `${m[1]}: #${id} ${m[2]}` : `#${id} ${title}`;
};

/** A title as one Markdown-escaped line: line breaks become spaces, and inline syntax (code spans, emphasis, links, HTML, heading markers) is backslash-escaped. */
export const oneLine = (text: string) => text.replace(/\r\n?|\n/g, ' ').replace(/[\\`*_[\]<>|~&#]/g, '\\$&');
/** A path as literal one-line text: plain names pass, anything else is JSON-quoted. */
const literal = (path: string) => /^[\w.\/-]+$/.test(path) ? path : JSON.stringify(path);

/** Free text (body, proposal, gate note, retro notes or finding) as a fenced block. The fence is longer than any backtick run in the text, so nothing inside can close it, and the text stays literal: reference definitions and escapes in it are not parsed. CRLF and bare CR are line breaks to Markdown, so they are normalized to LF; nothing else changes. One string per block keeps huge inputs off the argument list. */
export const fence = (text: string) => {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}\n${text.replace(/\r\n?/g, '\n')}\n${f}`;
};

export const slug = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');

export const artifactDir = (item: Pick<WorkItem, 'id' | 'title'>): string => `${ARTIFACTS}/${item.id}-${slug(item.title)}`;

/** The folder for item `id` whatever its title was when it was committed (the slug is not stable, the id is). */
export function findArtifactDir(cwd: string, id: number): string | undefined {
  try {
    const name = readdirSync(join(cwd, ARTIFACTS), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith(`${id}-`)).map((e) => e.name).sort()[0];
    return name && `${ARTIFACTS}/${name}`;
  } catch { return undefined; }
}

/** Files under `dir` (relative to `cwd`), relative to `dir`, sorted, at most MAX_FILES. */
export function listArtifactFiles(cwd: string, dir: string): string[] {
  try {
    return readdirSync(join(cwd, dir), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(join(cwd, dir).length + 1)).sort().slice(0, MAX_FILES);
  } catch { return []; }
}

/** Markdown lines for the done siblings of `item` (same parent), in id order; '' for a root item or when none is done. */
export function siblingOutputs(store: Store, cwd: string, item: WorkItem): string {
  if (item.parent_id === null) return '';
  return store.getChildren(item.parent_id).filter((s) => s.id !== item.id && s.status === 'done').map((s) => {
    const pr = store.listRuns({ item_id: s.id }).findLast((r) => r.status === 'completed')?.pr_url ?? 'none';
    const dir = findArtifactDir(cwd, s.id);
    return `- #${s.id} ${oneLine(s.title)} (template ${s.template}) — PR ${pr}` + (dir ? `\n  outputs: ${literal(`${dir}/`)} — ${listArtifactFiles(cwd, dir).map(literal).join(', ')}` : '');
  }).join('\n');
}

export const MAX_README = 256 << 10;

/** Item `id`'s committed folder under `mainDir` with its files and README.md (regular file only, first 256 KiB), or null when it has no folder or a path component of it is a symlink (D-126). */
export function itemOutputs(mainDir: string, id: number): ItemOutputs | null {
  const dir = findArtifactDir(mainDir, id);
  if (!dir) return null;
  const parts = dir.split('/');
  if (symlinked(...parts.map((_, i) => join(mainDir, ...parts.slice(0, i + 1))))) return null; // never list or read outside the worktree
  let readme: string | null = null;
  try {
    const fd = openSync(join(mainDir, dir, 'README.md'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); // O_NONBLOCK: a FIFO must not block the daemon
    try {
      if (fstatSync(fd).isFile()) {
        const buf = Buffer.alloc(MAX_README);
        readme = buf.toString('utf8', 0, readSync(fd, buf, 0, MAX_README, 0));
      }
    } finally { closeSync(fd); }
  } catch { /* no README, a symlink or a FIFO: none */ }
  return { dir, files: listArtifactFiles(mainDir, dir), readme };
}

// D-121: an artifact template is the `change` loop whose deliverable is the committed folder `artifactDir(item)`, not code.
export interface ArtifactProfile {
  /** `prompts/templates/<brief>.md`: the executor's `## Output` section, rendered with `artifact_dir`. */
  brief: string;
  /** The reviewer's `## Focus` section, rendered with `artifact_dir`. */
  reviewFocus: string;
  /** Pure: why the branch fails the check, [] if it passes. `changedFiles` are repo-relative; `readFile` returns undefined for a file that is missing or not a regular file. */
  checkArtifact(changedFiles: string[], readFile: (path: string) => string | undefined, dir: string): string[];
  /** D-179: the loop ends at a `research` gate, whose Accept commits the folder to the base branch: no PR, no merge gate, the branch is never pushed. */
  commitOnAccept?: true;
  /**
   * D-122: an options phase ahead of the loop (options draft → decision gate): the session's brief, the check its committed draft must pass,
   * and the gate: its `kind`, its question, and its recommendation from the draft README and the names of the files beside it.
   */
  options?: {
    brief: string; check: ArtifactProfile['checkArtifact'];
    gate: { kind: string; question(id: number, title: string): string; recommendation(readme: string, files: string[], dir: string): string };
  };
}

/** The lines of a Markdown document outside fenced code blocks and indented code (up to 3 spaces of indent), trimmed. */
function blockLines(md: string): Set<string> {
  const out = new Set<string>();
  let fence: string | undefined; // the opening run of ` or ~ while inside a fence
  for (const line of md.split('\n')) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = undefined;
    } else if (f && !(f[1][0] === '`' && f[2].includes('`'))) fence = f[1];
    else if (/^ {0,3}\S/.test(line)) out.add(line.trim());
  }
  return out;
}

const readmeOf = (readFile: (path: string) => string | undefined, dir: string) => {
  const readme = readFile(`${dir}/README.md`);
  return readme === undefined ? undefined : blockLines(readme);
};
const MISSING = (dir: string) => `${dir}/README.md is missing or not a regular file`;

/** A check that `dir/README.md` is a regular file with every line of `lines` (headings, a status line) outside code, and that no changed file is outside `dir/` except the `also` paths. */
const folderCheck = (lines: string[], also: string[] = []): ArtifactProfile['checkArtifact'] => (changedFiles, readFile, dir) => {
  const found = readmeOf(readFile, dir);
  return [
    ...(!found ? [MISSING(dir)] : lines.filter((h) => !found.has(h)).map((h) => `${dir}/README.md has no \`${h}\` ${h.startsWith('#') ? 'heading' : 'line'}`)),
    ...changedFiles.filter((f) => !f.startsWith(`${dir}/`) && !also.includes(f)).map((f) => `${f} is outside ${dir}/`),
  ];
};

export const RESEARCH: ArtifactProfile = {
  brief: 'research',
  reviewFocus: 'This is a research item. Its deliverable is the document `{{artifact_dir}}/README.md`, with any supporting files beside it, not code: do not review code. Read it against its sources: open the `path:line`s and URLs; read a cited command before running it, rerun it only if it is a safe read-only check, and otherwise say you could not verify it. Tell the human about claims that cite no source or a source that does not say what is claimed, citations you could not verify, findings the question needs but the document lacks, confidence stated higher than the evidence supports, a recommendation that does not follow from the findings, and changes outside `{{artifact_dir}}/` or beyond the question.',
  checkArtifact: folderCheck(['## Question', '## Findings', '## Options and implications', '## Confidence and unknowns', '## Recommendation']),
  commitOnAccept: true,
};

/** D-122: the decision log a decision ADR may add its entry to. */
const ARCHITECTURE = 'docs/factory/architecture.md';
const OPTION = /^### Option \d+: \S/;

export const DECISION: ArtifactProfile = {
  brief: 'decision',
  reviewFocus: 'This is a decision item. Its deliverable is the architecture decision record `{{artifact_dir}}/README.md` and, if present, its entry in `docs/factory/architecture.md`, not code: do not review code. The human decided at the decision gate on the draft committed in `{{draft_sha}}` (`git show {{draft_sha}}:{{artifact_dir}}/README.md`). Their choice is their note from the decision gate under the human\'s notes; with no such note, the draft\'s Recommendation stands. Tell the human if `## Decision` records anything other than that choice, if a rejected option was dropped, if `## Consequences` does not follow from the decision or leaves out its costs, if a claim in Context or Options cites no source or a source that does not say what is claimed, if the architecture entry does not match the record or does not link it, and about changes outside `{{artifact_dir}}/` and `docs/factory/architecture.md`.',
  checkArtifact: folderCheck(['Status: Accepted', '## Context', '## Options', '## Decision', '## Consequences'], [ARCHITECTURE]),
  options: {
    brief: 'decision-options',
    gate: { kind: 'decision', question: (id, title) => `Decide #${id} ${title}: which option?`, recommendation: (readme) => readme },
    check: (_changed, readFile, dir) => {
      const found = readmeOf(readFile, dir);
      if (!found) return [MISSING(dir)];
      const n = [...found].filter((l) => OPTION.test(l)).length;
      return n >= 2 ? [] : [`${dir}/README.md has ${n} \`### Option N: <name>\` heading${n === 1 ? '' : 's'}, at least 2 are needed`];
    },
  },
};

/** D-123: `design`. A wireframe is an SVG, a static HTML page or a mermaid Markdown file; options are `option-<n>`, the final one is `wireframe`. */
const WIREFRAME = /^option-(\d+)\.(?:svg|html|md)$/;
const EXTS = ['svg', 'html', 'md'];

export const DESIGN: ArtifactProfile = {
  brief: 'design',
  reviewFocus: 'This is a design item. Its deliverable is the folder `{{artifact_dir}}/`: `README.md`, a `wireframe.svg`, `wireframe.html` or `wireframe.md` (a mermaid diagram), and the option wireframes, not code: do not review code. The human chose at the design gate among the options in the draft committed in `{{draft_sha}}` (`git show {{draft_sha}}:{{artifact_dir}}/README.md`). Their choice is their note from the design gate under the human\'s notes; with no such note, the draft\'s recommendation stands. Open the wireframes. Tell the human if `## Chosen design` is not that choice or the wireframe does not show it, if the routes and components do not match the wireframe or the repository\'s existing UI conventions, if `## States` leaves out empty, loading or error, if `## Accessibility` is generic and names no concrete keyboard, focus, label or contrast decision, if an option file was dropped, if an HTML wireframe has a script, an event handler attribute or any external request (a `src`, `href`, `@import` or `url()` to another origin), and for changes outside `{{artifact_dir}}/`.',
  checkArtifact: (changed, readFile, dir) => [
    ...folderCheck(['## Chosen design', '## Routes and components', '## States', '## Accessibility'])(changed, readFile, dir),
    ...(EXTS.some((x) => readFile(`${dir}/wireframe.${x}`) !== undefined) ? [] : [`${dir}/wireframe.svg, wireframe.html or wireframe.md is missing or not a regular file`]),
  ],
  options: {
    brief: 'design-options',
    check: (changed, readFile, dir) => {
      const found = readmeOf(readFile, dir);
      if (!found) return [MISSING(dir)];
      const heads = [...found].flatMap((l) => /^### Option (\d+): \S/.exec(l)?.[1] ?? []);
      const files = new Map<string, number>(); // option number → regular-file wireframes
      for (const f of changed) {
        const n = f.startsWith(`${dir}/`) && WIREFRAME.exec(f.slice(dir.length + 1))?.[1];
        if (n && readFile(f) !== undefined) files.set(n, (files.get(n) ?? 0) + 1);
      }
      const nums = new Set(heads);
      return [
        ...(nums.size >= 2 ? [] : [`${dir}/README.md has ${nums.size} distinct \`### Option N: <name>\` heading${nums.size === 1 ? '' : 's'}, at least 2 are needed`]),
        ...(nums.size === heads.length ? [] : [`${dir}/README.md repeats an option number`]),
        ...[...nums].filter((n) => !files.has(n)).map((n) => `${dir}/option-${n}.svg, option-${n}.html or option-${n}.md is missing for \`### Option ${n}\``),
        ...[...files].filter(([n, c]) => c > 1 && nums.has(n)).map(([n]) => `${dir}/option-${n} has more than one wireframe file`),
        ...[...files.keys()].filter((n) => !nums.has(n)).map((n) => `${dir}/option-${n}.* has no \`### Option ${n}\` heading`),
      ];
    },
    gate: {
      kind: 'design', question: (id, title) => `Choose a design for #${id} ${title}`,
      recommendation: (readme, files, dir) => `${readme}\n\n## Wireframes\n\n${files.filter((f) => WIREFRAME.test(f)).sort().map((f) => `- \`${dir}/${f}\``).join('\n')}`,
    },
  },
};
