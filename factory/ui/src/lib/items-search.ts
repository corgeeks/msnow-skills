import type { ItemStatus } from '@/lib/api';

const ITEM: Record<ItemStatus, true> = { draft: true, ready: true, queued: true, active: true, blocked: true, done: true, cancelled: true };
export const ITEM_STATUSES = Object.keys(ITEM) as ItemStatus[];
export const SORT_KEYS = ['id', 'opened', 'closed', 'updated'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
// Defaults are stored as undefined so they stay out of the URL.
export type ItemsSearch = { type?: string[]; status?: ItemStatus[]; project?: string[]; repository?: string[]; q?: string; parents?: false; done?: true; sort?: SortKey; dir?: 'desc' };

const str = (v: unknown) => (typeof v === 'number' ? String(v) : typeof v === 'string' && v.trim() ? v : undefined);
// Accepts a scalar (old `?status=ready`) or an array (`?status=["ready","done"]`).
const list = (v: unknown) => {
  const out = [...new Set((Array.isArray(v) ? v : [v]).map(str).filter((s): s is string => !!s))];
  return out.length ? out : undefined;
};

const statuses = (v?: string[]) => {
  const ok = v?.filter((x): x is ItemStatus => ITEM_STATUSES.includes(x as ItemStatus));
  return ok?.length ? ok : undefined;
};

export const validateItemsSearch = (s: Record<string, unknown>): ItemsSearch => ({
  type: list(s.type),
  status: statuses(list(s.status)),
  project: list(s.project),
  repository: list(s.repository),
  q: str(s.q),
  parents: s.parents === false || s.parents === 'false' ? false : undefined,
  done: s.done === true || s.done === 'true' ? true : undefined,
  sort: SORT_KEYS.find((k) => k === s.sort && k !== 'id'),
  dir: s.dir === 'desc' ? 'desc' : undefined,
});
