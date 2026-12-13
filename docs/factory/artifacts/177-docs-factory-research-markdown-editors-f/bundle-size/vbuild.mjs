import { build } from 'vite'; import react from '@vitejs/plugin-react';
import { gzipSync } from 'node:zlib'; import { readFileSync, readdirSync, rmSync } from 'node:fs'; import { dirname, join } from 'node:path';
const gz = (p) => gzipSync(readFileSync(p)).length;
function closure(file, seen = new Set()) { if (seen.has(file)) return seen; seen.add(file); const s = readFileSync(file, 'utf8'); for (const m of s.matchAll(/(?:from\s*|import\s*)["'](\.\/[^"']+\.js)["']/g)) closure(join(dirname(file), m[1]), seen); return seen; }
for (const f of readdirSync('entries')) {
  const n = f.replace(/\.(jsx|js)$/, ''); const out = `vout/${n}`; rmSync(out, { recursive: true, force: true });
  try {
    const r = await build({ logLevel: 'silent', configFile: false, plugins: [react()], build: { outDir: out, emptyOutDir: true, rollupOptions: { input: `entries/${f}`, output: { entryFileNames: 'e-[hash].js', chunkFileNames: 'c-[hash].js' } } } });
    const files = readdirSync(out).filter((x) => x.endsWith('.js')); const entry = files.find((x) => x.startsWith('e-'));
    const init = [...closure(join(out, entry))].reduce((a, p) => a + gz(p), 0); const tot = files.reduce((a, x) => a + gz(join(out, x)), 0);
    console.log(`${n}: initial=${(init/1024).toFixed(0)} KB gz, lazy=${((tot-init)/1024).toFixed(0)} KB gz, js files=${files.length}`);
  } catch (e) { console.log(n, 'FAIL', String(e.message).split('\n')[0].slice(0, 200)); }
}
