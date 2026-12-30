import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { App, resolveRoute } from './App';
import { withBase } from './lib/media';

const SITE_ORIGIN = 'https://toolsmith-dev.github.io';

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function render(routePath: string) {
  const route = resolveRoute(routePath);
  const html = renderToString(
    <StrictMode>
      <App initialPath={routePath} />
    </StrictMode>
  );

  const canonicalPath =
    routePath === '/' ? withBase('') : withBase(routePath.replace(/^\/+/, ''));
  const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`;
  const ogImageUrl = `${SITE_ORIGIN}${withBase('og-image.png')}`;
  const ogImageAlt =
    route.type === 'landing'
      ? 'Helix ACP Harness: Every Coding Agent. Collapsed into Helix.'
      : route.type === 'api'
        ? 'Helix OpenAPI 3.1 Interactive API Reference'
        : `${route.title} | Helix ACP Harness`;

  const head = [
    `<link rel="canonical" href="${escapeAttr(canonicalUrl)}" />`,
    `<meta property="og:type" content="${route.type === 'doc' ? 'article' : 'website'}" />`,
    `<meta property="og:site_name" content="Helix ACP Harness" />`,
    `<meta property="og:title" content="${escapeAttr(route.title)}" />`,
    `<meta property="og:description" content="${escapeAttr(route.description)}" />`,
    `<meta property="og:url" content="${escapeAttr(canonicalUrl)}" />`,
    `<meta property="og:image" content="${escapeAttr(ogImageUrl)}" />`,
    `<meta property="og:image:width" content="1280" />`,
    `<meta property="og:image:height" content="640" />`,
    `<meta property="og:image:alt" content="${escapeAttr(ogImageAlt)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeAttr(route.title)}" />`,
    `<meta name="twitter:description" content="${escapeAttr(route.description)}" />`,
    `<meta name="twitter:image" content="${escapeAttr(ogImageUrl)}" />`,
    `<meta name="twitter:image:alt" content="${escapeAttr(ogImageAlt)}" />`,
  ].join('\n    ');

  return {
    html,
    head,
    title: route.title,
    description: route.description,
  };
}
