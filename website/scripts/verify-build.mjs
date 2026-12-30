import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const basePath = process.env.VITE_BASE_PATH || '/helix/';

const docsIndex = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'content', 'docs', 'index.json'), 'utf-8')
);
const mediaManifest = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'content', 'media-manifest.json'), 'utf-8')
);

const errors = [];

function assertFileExists(relPath) {
  const full = path.join(distDir, relPath);
  if (!fs.existsSync(full)) {
    errors.push(`Missing expected file: ${relPath}`);
  }
}

// 1. Check required HTML & Pages files
assertFileExists('index.html');
assertFileExists('404.html');
assertFileExists('.nojekyll');
assertFileExists('api/index.html');
assertFileExists('openapi.json');
assertFileExists('vendor/scalar-api-reference.js');
assertFileExists('docs/index.html');
assertFileExists('favicon.svg');
assertFileExists('og-image.png');

// 1a. Verify copied OpenAPI 3.1 spec matches ../docs/openapi.json byte-for-byte
const repoRoot = path.resolve(rootDir, '..');
const sourceOpenApiPath = path.join(repoRoot, 'docs', 'openapi.json');
const distOpenApiPath = path.join(distDir, 'openapi.json');
if (!fs.existsSync(sourceOpenApiPath)) {
  errors.push('Missing source OpenAPI spec: ../docs/openapi.json');
} else if (fs.existsSync(distOpenApiPath)) {
  const sourceBytes = fs.readFileSync(sourceOpenApiPath);
  const distBytes = fs.readFileSync(distOpenApiPath);
  if (!sourceBytes.equals(distBytes)) {
    errors.push('dist/openapi.json does not match ../docs/openapi.json byte-for-byte');
  }
}

const distScalarPath = path.join(distDir, 'vendor', 'scalar-api-reference.js');
if (fs.existsSync(distScalarPath) && fs.statSync(distScalarPath).size === 0) {
  errors.push('vendor/scalar-api-reference.js is empty');
}

for (const article of docsIndex.articles) {
  assertFileExists(path.join('docs', article.slug, 'index.html'));
}

// 1b. Check Pagefind output exists and indexed every docs article
const pagefindDir = path.join(distDir, 'pagefind');
assertFileExists('pagefind/pagefind.js');
assertFileExists('pagefind/pagefind-entry.json');

let pagefindIndexChunks = [];
try {
  pagefindIndexChunks = fs
    .readdirSync(path.join(pagefindDir, 'index'))
    .filter((name) => name.endsWith('.pf_index'));
} catch {
  errors.push('Missing Pagefind index chunk directory: pagefind/index');
}

if (fs.existsSync(path.join(pagefindDir, 'index')) && pagefindIndexChunks.length === 0) {
  errors.push('Pagefind index directory contains no .pf_index chunks');
}

assertFileExists('pagefind/pagefind-worker.js');

// Unused default Pagefind UI bundles must be pruned from the shipped output.
for (const prunedFile of [
  'pagefind-ui.js',
  'pagefind-ui.css',
  'pagefind-modular-ui.js',
  'pagefind-modular-ui.css',
  'pagefind-component-ui.js',
  'pagefind-component-ui.css',
  'pagefind-highlight.js',
]) {
  if (fs.existsSync(path.join(pagefindDir, prunedFile))) {
    errors.push(`Unused Pagefind UI bundle still shipped: pagefind/${prunedFile}`);
  }
}

const pagefindEntryPath = path.join(pagefindDir, 'pagefind-entry.json');
if (fs.existsSync(pagefindEntryPath)) {
  try {
    const entry = JSON.parse(fs.readFileSync(pagefindEntryPath, 'utf-8'));
    const languageEntries = Object.values(entry.languages || {});
    const indexedPages = languageEntries.reduce(
      (sum, language) => sum + (Number(language.page_count) || 0),
      0
    );
    if (indexedPages !== docsIndex.articles.length) {
      errors.push(
        `Pagefind indexed ${indexedPages} pages, expected ${docsIndex.articles.length} docs articles`
      );
    }

    const usedWasm = new Set();
    for (const language of languageEntries) {
      if (typeof language?.hash === 'string' && language.hash.length > 0) {
        assertFileExists(path.join('pagefind', `pagefind.${language.hash}.pf_meta`));
      }
      if (typeof language?.wasm === 'string' && language.wasm.length > 0) {
        usedWasm.add(language.wasm);
        assertFileExists(path.join('pagefind', `wasm.${language.wasm}.pagefind`));
      } else {
        errors.push('Pagefind language entry is missing its wasm bundle name');
      }
    }

    if (languageEntries.length > 0 && fs.existsSync(pagefindDir)) {
      for (const name of fs.readdirSync(pagefindDir)) {
        const match = name.match(/^wasm\.(.+)\.pagefind$/);
        if (match && usedWasm.size > 0 && !usedWasm.has(match[1])) {
          errors.push(`Unused Pagefind wasm bundle still shipped: pagefind/${name}`);
        }
      }
    }
  } catch (error) {
    errors.push(`Invalid Pagefind entry JSON: ${error.message}`);
  }
}

// 2. Check all manifest media assets + VTT captions
for (const asset of mediaManifest.assets) {
  assertFileExists(asset.path);
  if (asset.type === 'video') {
    const vttPath = asset.path.replace(/\.mp4$/, '.vtt');
    assertFileExists(vttPath);
  }
}

// 3. Scan all generated HTML files for broken local links/assets, SEO tags, and video attributes
function walkHtml(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkHtml(full));
    } else if (entry.name.endsWith('.html')) {
      results.push(full);
    }
  }
  return results;
}

const htmlFiles = walkHtml(distDir);
for (const htmlFile of htmlFiles) {
  const relHtml = path.relative(distDir, htmlFile);
  const content = fs.readFileSync(htmlFile, 'utf-8');

  // SEO / OpenGraph checks
  for (const tag of [
    '<title>',
    'name="description"',
    'property="og:title"',
    'property="og:image"',
    'property="og:image:width"',
    'property="og:image:height"',
    'property="og:image:alt"',
    'name="twitter:card"',
    'name="twitter:image"',
    'rel="canonical"',
  ]) {
    if (!content.includes(tag)) {
      errors.push(`${relHtml}: missing SEO/OG tag (${tag})`);
    }
  }

  // Video accessibility checks
  const videoMatches = content.match(/<video\b[^>]*>[\s\S]*?<\/video>/g) || [];
  for (const videoTag of videoMatches) {
    if (!videoTag.includes('controls')) errors.push(`${relHtml}: <video> missing controls`);
    if (!videoTag.includes('playsinline') && !videoTag.includes('playsInline')) {
      errors.push(`${relHtml}: <video> missing playsinline`);
    }
    if (!videoTag.includes('preload="metadata"')) {
      errors.push(`${relHtml}: <video> missing preload="metadata"`);
    }
    if (!videoTag.includes('poster="')) errors.push(`${relHtml}: <video> missing poster`);
    if (!videoTag.includes('<track')) errors.push(`${relHtml}: <video> missing <track> captions`);
    if (/<track\b[^>]*\bdefault\b/i.test(videoTag)) {
      errors.push(`${relHtml}: <video> <track> should not enable captions by default`);
    }
  }

  // Internal src / href / poster resolution
  const attrRegex = /(?:src|href|poster)="([^"]+)"/g;
  let match;
  while ((match = attrRegex.exec(content)) !== null) {
    const url = match[1];
    if (
      url.startsWith('http://') ||
      url.startsWith('https://') ||
      url.startsWith('#') ||
      url.startsWith('mailto:') ||
      url.startsWith('data:')
    ) {
      continue;
    }

    const cleanUrl = url.split('#')[0].split('?')[0];
    if (!cleanUrl.startsWith(basePath)) {
      errors.push(`${relHtml}: local URL "${url}" does not start with basePath "${basePath}"`);
      continue;
    }

    const relTarget = cleanUrl.slice(basePath.length);
    let targetPath = path.join(distDir, relTarget);
    if (relTarget === '' || relTarget.endsWith('/')) {
      targetPath = path.join(targetPath, 'index.html');
    }
    if (!fs.existsSync(targetPath)) {
      errors.push(`${relHtml}: broken reference "${url}" -> ${path.relative(distDir, targetPath)} not found`);
    }
  }
}

if (errors.length > 0) {
  console.error('Build verification failed with errors:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Verified ${htmlFiles.length} HTML pages, ${mediaManifest.assets.length} media assets, and ${pagefindIndexChunks.length} Pagefind index chunk(s) with zero broken references.`
);
