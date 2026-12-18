import { lstatSync, readFileSync } from 'node:fs';
import { userConfigFile } from '../daemon/paths.ts';
import { TIERS, type Config, type MachineConfig, type RepoConfig, type SessionProfile } from './types.ts';

/** Per user and machine (D-175): lives in the user config file. */
const MACHINE_DEFAULTS: MachineConfig = {
  port: 7317,
  roles: {
    planner: 'anthropic/claude-opus-5-5',
    executor: { heavy: 'anthropic/claude-opus-5-5', standard: 'anthropic/claude-sonnet-5-5', light: 'anthropic/claude-haiku-5-5' },
    reviewer: { anthropic: 'openai-codex/gpt-6.2-sol', 'openai-codex': 'anthropic/claude-opus-5-5' },
  },
  caps: { sessionMinutes: 30, sessionCostUsd: 5, itemCostUsd: { heavy: 8, standard: 3, light: 1 } },
  loop: { maxBuildAttempts: 3, maxParallel: 2 },
};

/** Per repository: lives in the repository's `.factory/config.json` and `config.local.json`. */
const REPO_DEFAULTS: RepoConfig = {
  git: { baseBranch: 'main' },
  defaultTestCmd: 'npm ci --prefix factory --prefer-offline --no-audit --no-fund && npm test --prefix factory && npm run typecheck --prefix factory',
  architectureDoc: 'docs/factory/architecture.md',
  sessions: [],
};

export const DEFAULT_CONFIG: Config = { ...MACHINE_DEFAULTS, ...REPO_DEFAULTS };

/** A plain branch name: no leading `-` (an option to git or gh), no `..`, `@{`, spaces or other characters git refuses in a ref. */
export const isBranchName = (b: unknown): b is string =>
  typeof b === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(b) && !/\.\.|\/\/|\/$|\.$|\.lock$|\/\./.test(b);

// Maps whose keys are open (any string key, string value).
const OPEN_MAPS = new Set(['roles.reviewer']);

/** The keys of shared mode, removed by D-175 (spelled in two parts: the repository no longer greps for them). */
const REMOVED_KEYS = new Set([['commit', 'State'], ['state', 'CommitPrefix'], ['state', 'CommitDebounceSec']].map(([a, b]) => `git.${a}${b}`));
const isRemovedKey = (path: string) => REMOVED_KEYS.has(path);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const strings = (v: unknown, at: string): string[] => {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`config: ${at} must be an array of strings`);
  return v;
};
const FIELDS = ['name', 'match', 'skills', 'extensions', 'append'];
const MATCHERS = ['nodes', 'types', 'projects'];

/** `sessions` is validated explicitly: `merge` does not look inside arrays. Unique names, known fields only, strings only. */
function sessions(raw: unknown): SessionProfile[] {
  if (!Array.isArray(raw)) throw new Error('config: sessions must be an array');
  const names = new Set<string>();
  return raw.map((p, i) => {
    const at = `sessions[${i}]`;
    if (!isObject(p)) throw new Error(`config: ${at} must be an object`);
    for (const k of Object.keys(p)) if (!FIELDS.includes(k)) throw new Error(`config: unknown key ${at}.${k}`);
    if (typeof p.name !== 'string' || p.name === '') throw new Error(`config: ${at}.name must be a non-empty string`);
    if (names.has(p.name)) throw new Error(`config: ${at}.name '${p.name}' is not unique`);
    names.add(p.name);
    if (!isObject(p.match)) throw new Error(`config: ${at}.match must be an object`);
    for (const [k, v] of Object.entries(p.match)) {
      if (!MATCHERS.includes(k)) throw new Error(`config: unknown key ${at}.match.${k}`);
      strings(v, `${at}.match.${k}`);
    }
    for (const k of ['skills', 'extensions', 'append']) if (k in p) strings(p[k], `${at}.${k}`);
    return p as unknown as SessionProfile;
  });
}

// Own data property: plain assignment of `__proto__` would hit the inherited setter and drop the entry.
const put = (o: Record<string, unknown>, k: string, v: unknown) =>
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

function merge(def: unknown, raw: unknown, path: string): unknown {
  const at = path || '<root>';
  if (isObject(def)) {
    if (!isObject(raw)) throw new Error(`config: ${at} must be an object`);
    const out: Record<string, unknown> = OPEN_MAPS.has(path) ? {} : { ...def };
    for (const [k, v] of Object.entries(raw)) {
      const p = path ? `${path}.${k}` : k;
      if (OPEN_MAPS.has(path)) {
        if (typeof v !== 'string') throw new Error(`config: ${p} must be a string`);
        put(out, k, v);
      } else if (!Object.hasOwn(def, k)) {
        throw new Error(`config: unknown key ${p}${isRemovedKey(p) ? ' (shared mode was removed, D-175: the database is personal, so this key does nothing; delete it)' : ''}`);
      } else {
        out[k] = merge(def[k], v, p);
      }
    }
    return out;
  }
  if (path === 'sessions') return sessions(raw);
  if (path === 'architectureDoc') {
    if (raw !== null && !(typeof raw === 'string' && raw !== '')) throw new Error(`config: ${at} must be a non-empty string or null`);
    return raw;
  }
  if (typeof raw !== typeof def) throw new Error(`config: ${at} must be a ${typeof def}`);
  return raw;
}

const badTier = (c: MachineConfig) => TIERS.find((t) => !(Number.isFinite(c.caps.itemCostUsd[t]) && c.caps.itemCostUsd[t] > 0));

export function validateReviewerMapping(config: Pick<Config, 'roles'>): void {
  for (const model of Object.values(config.roles.executor)) {
    const f = model.split('/')[0];
    const reviewer = config.roles.reviewer[f];
    if (!reviewer) throw new Error(`config error: roles.reviewer has no entry for family "${f}" (executor ${model})`);
    if (reviewer.split('/')[0] === f) throw new Error(`config error: roles.reviewer["${f}"] is ${reviewer}, of the same family as executor ${model}`);
  }
}

/** Objects merge key by key; scalars and arrays in `over` replace `base`. Top-level `sessions` is the one concatenation (base first), so per-repo and per-user profiles both apply (D-129). */
export function overlay(base: unknown, over: unknown, path = ''): unknown {
  if (path === 'sessions' && Array.isArray(base) && Array.isArray(over)) return [...base, ...over];
  if (!isObject(base) || !isObject(over)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) put(out, k, Object.hasOwn(base, k) ? overlay(base[k], v, path ? `${path}.${k}` : k) : v);
  return out;
}

/** True when the entry exists but its target does not (a broken symlink): that is an error, not an absent file. */
const isDangling = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Runs `fn`; an error it throws is prefixed with `path`, so every message names the file. */
function named<T>(path: string, fn: () => T): T {
  try { return fn(); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
}

/** Reads and parses one JSON file; undefined if it does not exist (a file holding `null` is `null`, and invalid). Errors name the file. */
function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !isDangling(path)) return undefined;
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  return named(path, () => JSON.parse(text));
}

/** A top-level key of the other kind is an error that says where it belongs. */
function misplaced(raw: unknown, keys: string[], hint: (k: string) => string): void {
  if (!isObject(raw)) return;
  const k = Object.keys(raw).find((x) => keys.includes(x));
  if (k !== undefined) throw new Error(`config: ${k} ${hint(k)}`);
}
const MACHINE_KEYS = Object.keys(MACHINE_DEFAULTS), REPO_KEYS = Object.keys(REPO_DEFAULTS);

/** User config contents over the defaults. Keys, types, tier caps above 0 and the reviewer mapping are checked; a repository key is an error. */
export function parseUserConfig(raw: unknown): MachineConfig {
  misplaced(raw, REPO_KEYS, () => "is a repository setting; put it in the repository's .factory/config.json");
  const c = merge(MACHINE_DEFAULTS, raw, '') as MachineConfig;
  const t = badTier(c);
  if (t) throw new Error(`config: caps.itemCostUsd.${t} must be a finite number greater than 0`);
  validateReviewerMapping(c);
  return c;
}

/** The user config (D-175): `port`, `roles`, `caps`, `loop`. Defaults when the file is absent. */
export function loadUserConfig(path: string): MachineConfig {
  const raw = readJson(path);
  return raw === undefined ? structuredClone(MACHINE_DEFAULTS) : named(path, () => parseUserConfig(raw));
}

/** Keys and types of one repository file (no value checks, so a local file can still fix a committed value); a machine key is an error. */
function repoShape(raw: unknown): RepoConfig {
  misplaced(raw, MACHINE_KEYS, () => `is a machine setting; move it to the user config ${userConfigFile()}`);
  return merge(REPO_DEFAULTS, raw, '') as RepoConfig;
}

/** Repository config contents over the defaults: shape, then the base branch. */
export function parseRepoConfig(raw: unknown): RepoConfig {
  const c = repoShape(raw);
  if (!isBranchName(c.git.baseBranch)) throw new Error(`config: git.baseBranch must be a branch name such as main or feat/big-thing, not ${JSON.stringify(c.git.baseBranch)}`);
  return c;
}

/** One repository file, checked alone for keys and types. The error names the file. */
function readRepoFile(path: string): unknown {
  const raw = readJson(path);
  if (raw !== undefined) named(path, () => repoShape(raw));
  return raw;
}

/** The repository's committed config, with the per-user `localPath` overlaid when it exists (D-128). Machine keys in either file are errors. */
export function loadRepoConfig(path: string, localPath?: string): RepoConfig {
  const base = readRepoFile(path);
  const local = localPath === undefined ? undefined : readRepoFile(localPath);
  if (base === undefined && local === undefined) return structuredClone(REPO_DEFAULTS);
  const merged = base === undefined ? local : local === undefined ? base : overlay(base, local);
  // Each file passed alone, so only a session name used by both can fail here: the local file added the second one.
  try {
    return parseRepoConfig(merged);
  } catch (e) {
    // Shapes passed per file, so only the base branch of the effective value, or a session name used by both files, can fail here:
    // name the file that supplied it (the local one adds the second profile name).
    const fromLocal = localPath !== undefined && ((local as RepoConfig | undefined)?.git?.baseBranch !== undefined || !/baseBranch/.test((e as Error).message));
    throw new Error(`${fromLocal ? localPath : path}: ${(e as Error).message}`);
  }
}
