import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const ssrDir = path.join(rootDir, 'dist-ssr');

const template = fs.readFileSync(path.join(distDir, 'index.html'), 'utf-8');
const docsIndex = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'content', 'docs', 'index.json'), 'utf-8')
);

const serverEntryUrl = pathToFileURL(path.join(ssrDir, 'entry-server.js')).href;
const { render } = await import(serverEntryUrl);

const routes = [
  { routePath: '/', outFile: path.join(distDir, 'index.html') },
  {
    routePath: '/api/',
    outFile: path.join(distDir, 'api', 'index.html'),
  },
  {
    routePath: '/docs/',
    outFile: path.join(distDir, 'docs', 'index.html'),
  },
  ...docsIndex.articles.map((article) => ({
    routePath: `/docs/${article.slug}/`,
    outFile: path.join(distDir, 'docs', article.slug, 'index.html'),
  })),
];

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

for (const { routePath, outFile } of routes) {
  const { html, head, title, description } = render(routePath);
  let pageHtml = template
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/>/,
      () => `<meta name="description" content="${escapeHtml(description)}" />`
    )
    .replace('<!--app-head-->', () => head)
    .replace('<!--app-html-->', () => html);

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, pageHtml, 'utf-8');
  console.log(`Prerendered ${routePath} -> ${path.relative(rootDir, outFile)}`);
}

// Copy OpenAPI 3.1 spec and vendored Scalar standalone bundle into dist/
const repoRoot = path.resolve(rootDir, '..');
const openApiSrc = path.join(repoRoot, 'docs', 'openapi.json');
const openApiDest = path.join(distDir, 'openapi.json');
fs.copyFileSync(openApiSrc, openApiDest);
console.log(
  `Copied ${path.relative(repoRoot, openApiSrc)} -> ${path.relative(rootDir, openApiDest)}`
);

const scalarSrc = path.join(
  rootDir,
  'node_modules',
  '@scalar',
  'api-reference',
  'dist',
  'browser',
  'standalone.js'
);
const scalarDest = path.join(distDir, 'vendor', 'scalar-api-reference.js');
fs.mkdirSync(path.dirname(scalarDest), { recursive: true });
fs.copyFileSync(scalarSrc, scalarDest);
console.log(
  `Copied ${path.relative(rootDir, scalarSrc)} -> ${path.relative(rootDir, scalarDest)}`
);

// Create 404.html for GitHub Pages fallback
const fallbackRender = render('/');
const fallbackHtml = template
  .replace('<!--app-head-->', () => fallbackRender.head)
  .replace('<!--app-html-->', () => fallbackRender.html);
fs.writeFileSync(path.join(distDir, '404.html'), fallbackHtml, 'utf-8');

// Disable Jekyll processing on GitHub Pages
fs.writeFileSync(path.join(distDir, '.nojekyll'), '', 'utf-8');

// Clean up temporary SSR build directory
fs.rmSync(ssrDir, { recursive: true, force: true });
console.log('Static prerender complete.');
