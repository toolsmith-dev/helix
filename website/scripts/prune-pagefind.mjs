import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pagefindDir = path.join(path.resolve(__dirname, '..'), 'dist', 'pagefind');
const entryPath = path.join(pagefindDir, 'pagefind-entry.json');

// Pagefind's defaults UI bundles are never fetched by the custom search modal.
const UNUSED_UI_FILES = [
  'pagefind-ui.js',
  'pagefind-ui.css',
  'pagefind-modular-ui.js',
  'pagefind-modular-ui.css',
  'pagefind-component-ui.js',
  'pagefind-component-ui.css',
  'pagefind-highlight.js',
];

if (!fs.existsSync(pagefindDir)) {
  console.error(`Pagefind output directory not found: ${pagefindDir}`);
  process.exit(1);
}

const removed = [];

for (const name of UNUSED_UI_FILES) {
  const file = path.join(pagefindDir, name);
  if (fs.existsSync(file)) {
    fs.rmSync(file);
    removed.push(name);
  }
}

// Keep only the wasm bundles referenced by indexed languages. If a language
// entry does not name its wasm bundle, Pagefind falls back to `wasm.unknown`,
// so leave all wasm bundles in that case.
if (fs.existsSync(entryPath)) {
  const entry = JSON.parse(fs.readFileSync(entryPath, 'utf-8'));
  const languages = Object.values(entry.languages || {});
  const allLanguagesDeclareWasm =
    languages.length > 0 &&
    languages.every((language) => typeof language?.wasm === 'string' && language.wasm.length > 0);
  if (allLanguagesDeclareWasm) {
    const usedWasm = new Set(languages.map((language) => language.wasm));
    for (const name of fs.readdirSync(pagefindDir)) {
      const match = name.match(/^wasm\.(.+)\.pagefind$/);
      if (match && !usedWasm.has(match[1])) {
        fs.rmSync(path.join(pagefindDir, name));
        removed.push(name);
      }
    }
  }
}

console.log(
  removed.length > 0
    ? `Pruned ${removed.length} unused Pagefind asset(s): ${removed.join(', ')}`
    : 'No unused Pagefind assets to prune.'
);
