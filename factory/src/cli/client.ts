import { setTimeout as sleep } from 'node:timers/promises';
import type { Activity, FactoryEvent } from '../shared/types.ts';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class DaemonUnreachableError extends Error {
  constructor() { super('factory daemon is not running — start it with: factory daemon'); }
}

export interface Client {
  get(path: string, signal?: AbortSignal): Promise<any>;
  text(path: string): Promise<string>;
  post(path: string, body: unknown): Promise<any>;
  patch(path: string, body: unknown): Promise<any>;
  del(path: string): Promise<any>;
  /** SSE frames after event `after`; reconnects with `?after=<last seq>` when the stream drops. Ends when `signal` aborts. */
  follow(after: number, signal: AbortSignal): AsyncGenerator<Frame>;
}

export type Frame = { kind: 'event'; event: FactoryEvent } | { kind: 'activity'; activity: Activity };

function parseFrame(block: string): Frame | undefined {
  let name = 'message', data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trimStart();
  }
  if (!data) return undefined;
  const json = JSON.parse(data);
  return name === 'activity' ? { kind: 'activity', activity: json } : { kind: 'event', event: json };
}

/** Runs `fn`, retrying every 500 ms while the daemon is unreachable or failing (5xx); other errors, and an abort, propagate. For lookups made after streaming began. */
export async function retryTransient<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (;;) {
    try { return await fn(); } catch (e) {
      if (signal.aborted || (e instanceof ApiError && e.status < 500)) throw e;
      await sleep(500, undefined, { signal });
    }
  }
}

/** Pages of persisted events with seq in (`after`, `upTo`] (the last page may run past `upTo`), oldest first. Pages are small: one event can carry a body near 1 MiB, and a page of them must stay below the JSON string limit. */
export async function* eventPages(api: Client, after: number, upTo: number, signal?: AbortSignal): AsyncGenerator<FactoryEvent[]> {
  while (after < upTo) {
    const page: FactoryEvent[] = await api.get(`/api/events?after=${after}&limit=50`, signal);
    if (!page.length) return;
    yield page;
    after = page[page.length - 1].seq;
  }
}

/** Highest event seq so far (0 when none), found with single-event probes (`?after=N&limit=1`): gallop up, then bisect. Never downloads history. */
export async function latestSeq(api: Client, signal?: AbortSignal): Promise<number> {
  const next = async (after: number): Promise<number | undefined> => (await api.get(`/api/events?after=${after}&limit=1`, signal))[0]?.seq;
  let lo: number | undefined = await next(0); // invariant: lo is an existing seq, head is in [lo, hi]
  if (lo === undefined) return 0;
  let hi: number | undefined;
  for (let step = 1; hi === undefined; step *= 2) {
    const s = await next(lo + step);
    if (s === undefined) hi = lo + step; else lo = s;
  }
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2); // not `>> 1`: seqs may pass 2^31
    const s = await next(mid - 1); // first seq >= mid, if any
    if (s === undefined) hi = mid - 1; else lo = s;
  }
  return lo;
}

export function createClient(port: number): Client {
  const base = `http://127.0.0.1:${port}`;
  async function req(method: string, path: string, body?: unknown, text = false, signal?: AbortSignal): Promise<any> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DaemonUnreachableError(); // refused, reset or dropped before headers: the daemon is not answering
    }
    let raw: string | null;
    try { raw = await res.text(); } catch (e) {
      if (signal?.aborted) throw e;
      if (method === 'GET' && res.ok) throw new DaemonUnreachableError(); // a read needs its body: a drop mid-body is a transport failure too
      raw = null; // the daemon answered: a mutation, or an error response, keeps its status without the body
    }
    let data: any = raw;
    if (raw !== null && (!text || !res.ok)) try { data = JSON.parse(raw); } catch { data = null; }
    if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'http_error', data?.error?.message ?? `HTTP ${res.status}`);
    return data;
  }
  async function* follow(after: number, signal: AbortSignal): AsyncGenerator<Frame> {
    let last = after;
    while (!signal.aborted) {
      try {
        const res = await fetch(`${base}/events?after=${last}`, { signal });
        if (!res.ok && res.status < 500 && res.status !== 408 && res.status !== 429) { // permanent: retrying cannot help
          const data = await res.json().catch(() => null);
          throw new ApiError(res.status, data?.error?.code ?? 'http_error', data?.error?.message ?? `HTTP ${res.status}`);
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true }).replaceAll('\r\n', '\n');
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const frame = parseFrame(buf.slice(0, i));
            buf = buf.slice(i + 2);
            if (frame?.kind === 'event') {
              if (frame.event.seq <= last) continue;
              last = frame.event.seq;
            }
            if (frame) yield frame;
          }
        }
      } catch (e) {
        if (e instanceof ApiError) throw e;
        /* dropped, refused or 5xx: reconnect from `last` below; abort ends the loop */
      }
      await sleep(500, undefined, { signal }).catch(() => {});
    }
  }
  return {
    get: (path: string, signal?: AbortSignal) => req('GET', path, undefined, false, signal),
    text: (path: string) => req('GET', path, undefined, true),
    post: (path: string, body: unknown) => req('POST', path, body),
    patch: (path: string, body: unknown) => req('PATCH', path, body),
    del: (path: string) => req('DELETE', path),
    follow,
  };
}
