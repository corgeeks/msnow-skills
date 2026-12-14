// Edits one text node in a body with many constructs, via the Lexical editor behind getNativeEditor(), then prints getMarkdown().
import './dom.mjs';
import { createMarkdownBridge } from '@react-markdown-kit/editor';
import { defineMarkdownPreset, gfm } from '@react-markdown-kit/renderer';
import { $getRoot } from 'lexical';
import { writeFileSync } from 'node:fs'; import { execSync } from 'node:child_process';
const preset = defineMarkdownPreset({ extensions: [gfm()] });
const doc = [
  'Setext Title', '=====', '',
  'Intro with a [ref] link and a note[^1].  ', 'Second line after a hard break.', '',
  '* item one', '* item two', '', '* loose item', '',
  '| a | b |', '| - | - |', '| cell1 | cell2 |', '',
  '~~~', 'tilde', '~~~', '',
  '## Done when', '', '- [ ] criterion  ', '- [x] done', '',
  'route 1 committed', 'route 2 skip', '',
  '[ref]: https://example.com', '', '[^1]: the note', ''].join('\n');
const targets = ['Setext Title', 'Intro with a ', 'item one', 'cell1', 'criterion', 'route 1 committed'];
const show = (s) => JSON.stringify(s);
for (const t of targets) {
  const b = createMarkdownBridge({ preset, headless: true }); b.load(doc);
  const ed = b.getNativeEditor(); let hit = false;
  ed.update(() => { for (const n of $getRoot().getAllTextNodes()) if (n.getTextContent().includes(t)) { n.setTextContent(n.getTextContent() + ' EDIT'); hit = true; break; } }, { discrete: true });
  const out = b.getMarkdown();
  console.log(`--- edit text node containing ${show(t)} (found=${hit}); changed lines:`);
  writeFileSync('/tmp/f177-a', doc); writeFileSync('/tmp/f177-b', out);
  let d = ''; try { execSync('diff /tmp/f177-a /tmp/f177-b'); d = '(no change)'; } catch (e) { d = e.stdout.toString(); }
  console.log(d);
}
