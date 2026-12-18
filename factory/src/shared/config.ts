import { lstatSync, readFileSync } from 'node:fs';
import { TIERS, type Config, type SessionProfile } from './types.ts';

export const DEFAULT_CONFIG: Config = {
  port: 7317,
  roles: {
    planner: 'anthropic/claude-opus-5-5',
    executor: { heavy: 'anthropic/claude-opus-5-5', standard: 'anthropic/claude-sonnet-5-5', light: 'anthropic/claude-haiku-5-5' },
    reviewer: { anthropic: 'openai-codex/gpt-6.2-sol', 'openai-codex': 'anthropic/claude-opus-5-5' },
  },
  caps: { sessionMinutes: 30, sessionCostUsd: 5, itemCostUsd: { heavy: 8, standard: 3, light: 1 } },
  loop: { maxBuildAttempts: 3, maxParallel: 2 },
  git: { baseBranch: 'main' },
  defaultTestCmd: 'npm ci --prefix factory --prefer-offline --no-audit --no-fund && npm test --prefix factory && npm run typecheck --prefix factory',
  architectureDoc: 'docs/factory/architecture.md',
  sessions: [],
};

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

/** Keys and types only (no range checks), so each file can be checked alone before overlaying. */
const checkShape = (raw: unknown) => merge(DEFAULT_CONFIG, raw, '') as Config;

const badTier = (c: Config) => TIERS.find((t) => !(Number.isFinite(c.caps.itemCostUsd[t]) && c.caps.itemCostUsd[t] > 0));

export function parseConfig(raw: unknown): Config {
  const c = checkShape(raw);
  const t = badTier(c);
  if (t) throw new Error(`config: caps.itemCostUsd.${t} must be a finite number greater than 0`);
  if (!isBranchName(c.git.baseBranch)) throw new Error(`config: git.baseBranch must be a branch name such as main or feat/big-thing, not ${JSON.stringify(c.git.baseBranch)}`);
  return c;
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

/** Reads one config file and checks its keys and types (ranges are checked on the merged result); null if it does not exist. Errors name the file. */
function readRaw(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !isDangling(path)) return null;
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  try {
    const raw = JSON.parse(text);
    checkShape(raw);
    return raw;
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
}

/** Committed config, with the per-user `localPath` overlaid when it exists (D-128). */
export function loadConfig(path: string, localPath?: string): Config {
  const base = readRaw(path);
  const local = localPath === undefined ? null : readRaw(localPath);
  if (base === null && local === null) return structuredClone(DEFAULT_CONFIG);
  const merged = base === null ? local : local === null ? base : overlay(base, local);
  try {
    return parseConfig(merged);
  } catch (e) {
    // Keys and types passed per file, so only two things can fail here. A profile name used by both files fails the shape check of the
    // combination: the local file added the second one. Otherwise it is a tier cap: name the file that supplied the effective value.
    let t: (typeof TIERS)[number];
    try { t = badTier(checkShape(merged))!; } catch { throw new Error(`${localPath}: ${(e as Error).message}`); }
    const fromLocal = ((local as Config | null)?.caps?.itemCostUsd?.[t]) !== undefined;
    throw new Error(`${fromLocal ? localPath : path}: ${(e as Error).message}`);
  }
}
