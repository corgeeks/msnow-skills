import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';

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

export interface IngestedFile { name: string; mime: string; size: number; sha256: string }
export interface Ingested { files: IngestedFile[]; skipped: { name: string; reason: string }[] }

/** Copies the staging dir's top-level regular files with an allowed name, type and size into `blobsDir/<sha256>`. A missing staging dir yields nothing. */
export function ingest(stagingDir: string, blobsDir: string): Ingested {
  const out: Ingested = { files: [], skipped: [] };
  let names: string[];
  try { names = readdirSync(stagingDir).sort(); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw e;
  }
  let total = 0;
  for (const name of names) {
    const skip = (reason: string) => out.skipped.push({ name, reason });
    if (!NAME.test(name)) { skip('invalid name'); continue; }
    const path = join(stagingDir, name);
    const st = lstatSync(path);
    if (!st.isFile()) { skip('not a regular file'); continue; }
    const mime = MIME[extname(name).toLowerCase()];
    if (!mime) { skip('unsupported type'); continue; }
    if (st.size > MAX_FILE) { skip('over 20 MiB'); continue; }
    if (out.files.length >= MAX_FILES) { skip('over 50 files'); continue; }
    if (total + st.size > MAX_TOTAL) { skip('over 100 MiB total'); continue; }
    const data = readFileSync(path);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const blob = join(blobsDir, sha256);
    if (!existsSync(blob)) {
      mkdirSync(blobsDir, { recursive: true });
      const tmp = `${blob}.${process.pid}.tmp`;
      writeFileSync(tmp, data);
      renameSync(tmp, blob);
    }
    total += data.length;
    out.files.push({ name, mime, size: data.length, sha256 });
  }
  return out;
}
