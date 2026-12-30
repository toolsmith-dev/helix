import { Marked, Renderer } from 'marked';
import docsIndex from '../../content/docs/index.json';
import { getMediaAsset, withBase } from './media';

export interface DocMeta {
  slug: string;
  title: string;
  description: string;
  category: string;
  order: number;
  readingTime: string;
  file: string;
  media: string[];
}

export interface TocItem {
  id: string;
  text: string;
  level: 2 | 3;
}

export interface ParsedDoc extends DocMeta {
  html: string;
  toc: TocItem[];
  demoVideo?: {
    filename: string;
    posterFilename: string;
    title: string;
    caption: string;
  };
}

const rawDocModules = import.meta.glob('../../content/docs/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

export const DOC_ARTICLES: DocMeta[] = [...(docsIndex.articles as DocMeta[])].sort(
  (a, b) => a.order - b.order
);

const DOC_SLUGS = new Set(DOC_ARTICLES.map((d) => d.slug));

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z0-9#]+;/gi, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function rewriteHref(href: string): string {
  if (!href) return '#';
  if (
    href.startsWith('http://') ||
    href.startsWith('https://') ||
    href.startsWith('#') ||
    href.startsWith('mailto:')
  ) {
    return href;
  }
  const clean = href
    .replace(/^(?:\.\.\/)+/, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\.md$/, '');
  if (clean === 'api' || clean === 'api/') {
    return withBase('api/');
  }
  const withoutDocs = clean.replace(/^docs\//, '');
  if (DOC_SLUGS.has(withoutDocs)) {
    return withBase(`docs/${withoutDocs}/`);
  }
  if (clean.startsWith('media/')) {
    return withBase(clean);
  }
  return withBase(clean);
}

const HEADING_LINK_ICON = `<svg class="heading-anchor-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>`;
const HEADING_CHECK_ICON = `<svg class="heading-anchor-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 6 9 17l-5-5" /></svg>`;

function extractDemoVideo(raw: string): {
  cleanedMarkdown: string;
  demoVideo?: ParsedDoc['demoVideo'];
} {
  const demoSectionRegex =
    /\n### (?:Demo Video|Watch It in Action)\s*\n-\s+\*\*([^*]+)\*\*:\s*`(media\/[^`]+\.mp4)`\s*\(Poster:\s*`(media\/[^`]+\.png)`\)\s*$/m;
  const match = raw.match(demoSectionRegex);
  if (!match) {
    return { cleanedMarkdown: raw };
  }
  const title = match[1].trim();
  const videoPath = match[2].trim();
  const posterPath = match[3].trim();
  const asset = getMediaAsset(videoPath);
  const cleanedMarkdown = raw.replace(demoSectionRegex, '').trimEnd();

  return {
    cleanedMarkdown,
    demoVideo: {
      filename: videoPath.replace(/^media\//, ''),
      posterFilename: posterPath.replace(/^media\//, ''),
      title,
      caption: asset?.caption || title,
    },
  };
}

export function getParsedDoc(slug: string): ParsedDoc | undefined {
  const meta = DOC_ARTICLES.find((a) => a.slug === slug);
  if (!meta) return undefined;

  const moduleKey = `../../content/docs/${slug}.md`;
  const raw = rawDocModules[moduleKey];
  if (!raw) return undefined;

  const { cleanedMarkdown, demoVideo } = extractDemoVideo(raw);

  // Strip top-level H1 since the DocPage renders the title in a structured header
  const markdownWithoutH1 = cleanedMarkdown.replace(/^#\s+[^\n]+\n+/, '');

  const toc: TocItem[] = [];
  const usedIds = new Map<string, number>();

  const renderer = new Renderer();

  renderer.heading = function ({ tokens, depth }) {
    const innerHtml = this.parser.parseInline(tokens);
    const plainText = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, '').trim());

    let id = slugify(plainText);
    const count = usedIds.get(id) ?? 0;
    usedIds.set(id, count + 1);
    if (count > 0) {
      id = `${id}-${count}`;
    }

    if (depth === 2 || depth === 3) {
      toc.push({ id, text: plainText, level: depth });
    }

    const linkLabel = `Copy link to ${plainText}`;

    return `<h${depth} id="${id}">${innerHtml}<a class="heading-anchor" data-copy-heading-link="${id}" href="#${id}" aria-label="${escapeHtml(linkLabel)}" title="Copy link to section">${HEADING_LINK_ICON}${HEADING_CHECK_ICON}</a></h${depth}>\n`;
  };

  renderer.link = function ({ href, title, tokens }) {
    const text = this.parser.parseInline(tokens);
    const resolved = rewriteHref(href || '');
    const isExternal = resolved.startsWith('http://') || resolved.startsWith('https://');
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    const relAttr = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${escapeHtml(resolved)}"${titleAttr}${relAttr}>${text}</a>`;
  };

  renderer.image = ({ href, title, text }) => {
    const resolvedSrc = href?.startsWith('media/') ? withBase(href) : href || '';
    const asset = href ? getMediaAsset(href) : undefined;
    const altText = asset?.alt || text || '';
    const captionText = title || asset?.caption || text || '';
    const widthAttr = asset?.width ? ` width="${asset.width}"` : '';
    const heightAttr = asset?.height ? ` height="${asset.height}"` : '';

    return `<figure class="doc-figure">
  <img src="${escapeHtml(resolvedSrc)}" alt="${escapeHtml(altText)}"${widthAttr}${heightAttr} loading="lazy" data-lightbox-src="${escapeHtml(resolvedSrc)}" data-lightbox-alt="${escapeHtml(altText)}" data-lightbox-caption="${escapeHtml(captionText)}" />
  ${captionText ? `<figcaption><span>${escapeHtml(captionText)}</span><span class="font-mono text-[11px] text-zinc-400 shrink-0">Click to zoom</span></figcaption>` : ''}
</figure>\n`;
  };

  renderer.table = function (token) {
    const tableHtml = Renderer.prototype.table.call(this, token);
    return `<div class="my-6 overflow-x-auto rounded-xl border border-white/[0.08]">\n${tableHtml}</div>\n`;
  };

  renderer.code = ({ text, lang }) => {
    const language = (lang || 'text').trim();
    const encoded = encodeURIComponent(text);
    return `<div class="code-block-wrapper" data-code-block="true">
  <div class="code-block-header">
    <span>${escapeHtml(language)}</span>
    <button type="button" class="copy-code-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.04] hover:border-white/[0.16] hover:bg-white/[0.08] text-zinc-300 hover:text-white transition-colors duration-150 text-[11px] font-sans font-medium" data-copy-code="${encoded}">Copy</button>
  </div>
  <pre><code class="language-${escapeHtml(language)}">${escapeHtml(text)}</code></pre>
</div>\n`;
  };

  const markedInstance = new Marked({
    gfm: true,
    breaks: false,
    renderer,
  });

  const html = markedInstance.parse(markdownWithoutH1) as string;

  return {
    ...meta,
    html,
    toc,
    demoVideo,
  };
}

export function getAdjacentDocs(slug: string): {
  prev?: DocMeta;
  next?: DocMeta;
} {
  const index = DOC_ARTICLES.findIndex((d) => d.slug === slug);
  if (index === -1) return {};
  return {
    prev: index > 0 ? DOC_ARTICLES[index - 1] : undefined,
    next: index < DOC_ARTICLES.length - 1 ? DOC_ARTICLES[index + 1] : undefined,
  };
}
