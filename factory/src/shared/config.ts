import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TIERS, type Config, type SessionProfile } from './types.ts';

export const DEFAULT_CONFIG: Config = {
  port: 7317,
  roles: {
    planner: 'anthropic/claude-opus-5-5',
    executor: { heavy: 'anthropic/claude-opus-5-5', standard: 'anthropic/claude-sonnet-5-5', light: 'anthropic/claude-haiku-5-5' },
    reviewer: { anthropic: 'openai-codex/gpt-6.2-sol', 'openai-codex': 'anthropic/claude-opus-5-5' },
  },
  caps: { sessionMinutes: 30, sessionCostUsd: 5, itemCostUsd: { heavy: 8, standard: 3, light: 1 } },
  loop: { maxBuildAttempts: 3, maxReviewRounds: 2, maxParallel: 2 },
  git: { stateCommitPrefix: 'factory: state', stateCommitDebounceSec: 60, commitState: true },
  defaultTestCmd: 'npm ci --prefix factory --prefer-offline --no-audit --no-fund && npm test --prefix factory && npm run typecheck --prefix factory',
  architectureDoc: 'docs/factory/architecture.md',
  sessions: [],
};

// Maps whose keys are open (any string key, string value).
const OPEN_MAPS = new Set(['roles.reviewer']);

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

function merge(def: unknown, raw: unknown, path: string): unknown {
  const at = path || '<root>';
  if (isObject(def)) {
    if (!isObject(raw)) throw new Error(`config: ${at} must be an object`);
    const out: Record<string, unknown> = OPEN_MAPS.has(path) ? {} : { ...def };
    for (const [k, v] of Object.entries(raw)) {
      const p = path ? `${path}.${k}` : k;
      if (OPEN_MAPS.has(path)) {
        if (typeof v !== 'string') throw new Error(`config: ${p} must be a string`);
        out[k] = v;
      } else if (!Object.hasOwn(def, k)) {
        throw new Error(`config: unknown key ${p}`);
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

export function parseConfig(raw: unknown): Config {
  const c = merge(DEFAULT_CONFIG, raw, '') as Config;
  for (const t of TIERS) {
    const v = c.caps.itemCostUsd[t];
    if (!(Number.isFinite(v) && v > 0)) throw new Error(`config: caps.itemCostUsd.${t} must be a finite number greater than 0`);
  }
  return c;
}

/** Reads a JSON file; undefined if it does not exist. */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** `local` over `base`: objects merge key by key, anything else is replaced; `sessions` is the one concatenation (base first), so per-repo and per-user profiles both apply. */
function overlay(base: unknown, local: unknown, path = ''): unknown {
  if (path === 'sessions' && Array.isArray(base) && Array.isArray(local)) return [...base, ...local];
  if (!isObject(base) || !isObject(local)) return local;
  const out = { ...base };
  for (const [k, v] of Object.entries(local)) out[k] = Object.hasOwn(base, k) ? overlay(base[k], v, path ? `${path}.${k}` : k) : v;
  return out;
}

/** The committed config, with the sibling `config.local.json` (per user, uncommitted) laid over it. Either may be missing. Each present source is validated on its own before the overlay (a bad committed value must not be masked by a local one); the combined result is validated again, which also enforces `sessions` name uniqueness across both. */
export function loadConfig(path: string): Config {
  const base = readJson(path);
  const local = readJson(join(dirname(path), 'config.local.json'));
  if (base !== undefined) parseConfig(base);
  if (local === undefined) return parseConfig(base ?? {});
  parseConfig(local);
  return parseConfig(overlay(base ?? {}, local));
}
