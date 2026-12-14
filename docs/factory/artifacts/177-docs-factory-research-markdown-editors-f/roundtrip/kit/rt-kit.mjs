import './dom.mjs';
import { createMarkdownBridge } from '@react-markdown-kit/editor';
import { defineMarkdownPreset, gfm } from '@react-markdown-kit/renderer';
export const name = 'react-markdown-kit editor 0.2.0, headless bridge, gfm() preset (load -> getMarkdown, no edit)';
const preset = defineMarkdownPreset({ extensions: [gfm()] });
export async function roundtrip(md) {
  const b = createMarkdownBridge({ preset, headless: true });
  b.load(md); return b.getMarkdown();
}
