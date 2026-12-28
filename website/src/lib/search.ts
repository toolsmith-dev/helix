export interface PagefindAnchor {
  element: string;
  id: string;
  title?: string;
  text?: string;
  location: number;
}

export interface PagefindSubResult {
  title: string;
  url: string;
  locations: number[];
  weighted_locations: unknown[];
  excerpt: string;
  plain_excerpt: string;
  anchor?: PagefindAnchor;
}

export interface PagefindSearchFragment {
  url: string;
  raw_url?: string;
  content: string;
  excerpt: string;
  plain_excerpt: string;
  sub_results: PagefindSubResult[];
  anchors: PagefindAnchor[];
  meta: Record<string, string>;
  filters: Record<string, string[]>;
  word_count: number;
}

export interface PagefindSearchResult {
  id: string;
  score: number;
  data: () => Promise<PagefindSearchFragment>;
}

export interface PagefindSearchResponse {
  results: PagefindSearchResult[];
  unfilteredResultCount?: number;
}

export interface PagefindOptions {
  baseUrl?: string;
  basePath?: string;
  excerptLength?: number;
  excerptEllipsis?: string;
}

export interface PagefindSearchOptions {
  filters?: Record<string, string | string[]>;
  preload?: boolean;
}

export interface PagefindModule {
  options?: (options: PagefindOptions) => Promise<void>;
  init?: () => Promise<void>;
  preload?: (term: string, options?: PagefindSearchOptions) => Promise<void>;
  search: (term: string, options?: PagefindSearchOptions) => Promise<PagefindSearchResponse>;
  destroy?: () => Promise<void> | void;
}

export interface ExcerptSegment {
  text: string;
  highlight: boolean;
}

export interface SearchHit {
  docTitle: string;
  category: string;
  sectionTitle?: string;
  href: string;
  excerpt: string;
}

export interface BuildSearchHitsOptions {
  maxResults?: number;
  maxSectionsPerPage?: number;
}

export const SEARCH_DEBOUNCE_MS = 180;
export const MAX_SEARCH_RESULTS = 12;
export const MAX_SECTIONS_PER_PAGE = 2;
export const MAX_PAGE_RESULTS_TO_LOAD = 10;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = (baseUrl || '/').trim();
  if (!trimmed) return '/';
  let base = trimmed;
  if (!/^https?:\/\//i.test(base) && !base.startsWith('/')) {
    base = `/${base}`;
  }
  return base.endsWith('/') ? base : `${base}/`;
}

export function getPagefindBundleUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}pagefind/pagefind.js`;
}

export function getSearchShortcutHint(signals: {
  platform?: string;
  userAgent?: string;
}): string {
  const identity = `${signals.platform ?? ''} ${signals.userAgent ?? ''}`;
  return /mac/i.test(identity) ? '⌘K' : 'Ctrl K';
}

export interface SearchShortcutEvent {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

export function isSearchShortcut(event: SearchShortcutEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  // Use the physical key so shortcuts work on non-Latin keyboard layouts.
  if (event.code === 'KeyK') return true;
  return typeof event.key === 'string' && event.key.toLowerCase() === 'k';
}

export function decodeExcerptEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity: string) => {
    if (entity[0] === '#') {
      const isHex = entity[1]?.toLowerCase() === 'x';
      const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

/**
 * Convert Pagefind's `<mark>`-annotated excerpt into plain text segments.
 * Rendering these as React text nodes keeps any non-mark HTML inert.
 */
export function parseExcerptSegments(excerpt: string): ExcerptSegment[] {
  const segments: ExcerptSegment[] = [];
  const source = excerpt || '';
  const markTag = /<(\/?)mark\s*>/gi;
  let lastIndex = 0;
  let highlight = false;

  const push = (raw: string, isHighlight: boolean) => {
    if (!raw) return;
    const text = decodeExcerptEntities(raw);
    if (!text) return;
    const previous = segments[segments.length - 1];
    if (previous && previous.highlight === isHighlight) {
      previous.text += text;
    } else {
      segments.push({ text, highlight: isHighlight });
    }
  };

  let match: RegExpExecArray | null;
  while ((match = markTag.exec(source)) !== null) {
    push(source.slice(lastIndex, match.index), highlight);
    highlight = match[1] !== '/';
    lastIndex = match.index + match[0].length;
  }
  push(source.slice(lastIndex), highlight);

  return segments;
}

function cleanMetaValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join(', ');
  }
  if (typeof value === 'string') return value.trim();
  return '';
}

function sectionHref(pageUrl: string, subResult: PagefindSubResult): string {
  if (subResult.url && subResult.url.includes('#')) {
    return subResult.url;
  }
  if (subResult.anchor?.id) {
    return `${pageUrl}#${subResult.anchor.id}`;
  }
  return subResult.url || pageUrl;
}

/**
 * Flatten Pagefind pages into page-level hits followed by matched section
 * hits, each with its document title/category and capped for the modal.
 */
export function buildSearchHits(
  fragments: PagefindSearchFragment[],
  options: BuildSearchHitsOptions = {}
): SearchHit[] {
  const maxResults = options.maxResults ?? MAX_SEARCH_RESULTS;
  const maxSectionsPerPage = options.maxSectionsPerPage ?? MAX_SECTIONS_PER_PAGE;
  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  const addHit = (hit: SearchHit): boolean => {
    if (hits.length >= maxResults) return false;
    if (seen.has(hit.href)) return true;
    seen.add(hit.href);
    hits.push(hit);
    return true;
  };

  for (const fragment of fragments) {
    if (hits.length >= maxResults) break;
    const meta = fragment.meta ?? {};
    const pageUrl = fragment.url || cleanMetaValue(meta.url);
    if (!pageUrl) continue;

    const docTitle =
      cleanMetaValue(meta.title) || cleanMetaValue(meta.Title) || 'Helix Docs';
    const category =
      cleanMetaValue(meta.category) || cleanMetaValue(meta.categories) || 'Docs';

    addHit({
      docTitle,
      category,
      href: pageUrl,
      excerpt: fragment.excerpt || fragment.plain_excerpt || '',
    });

    let sectionsAdded = 0;
    for (const sub of fragment.sub_results ?? []) {
      if (sectionsAdded >= maxSectionsPerPage) break;
      if (!sub.anchor) continue;
      const href = sectionHref(pageUrl, sub);
      if (!href || href === pageUrl) continue;
      const sectionTitle =
        cleanMetaValue(sub.title) || cleanMetaValue(sub.anchor.text) || docTitle;
      const added = addHit({
        docTitle,
        category,
        sectionTitle,
        href,
        excerpt: sub.excerpt || sub.plain_excerpt || fragment.excerpt || '',
      });
      if (!added) break;
      sectionsAdded += 1;
    }
  }

  return hits;
}

export type PagefindModuleImporter = (
  bundleUrl: string
) => Promise<Partial<PagefindModule> & { default?: Partial<PagefindModule> }>;

export interface PagefindLoader {
  load: (baseUrl: string) => Promise<PagefindModule>;
  reset: () => Promise<void>;
}

export function createPagefindLoader(
  importModule: PagefindModuleImporter = (bundleUrl) =>
    import(/* @vite-ignore */ bundleUrl) as Promise<
      Partial<PagefindModule> & { default?: Partial<PagefindModule> }
    >
): PagefindLoader {
  let modulePromise: Promise<PagefindModule> | null = null;
  let moduleInstance: PagefindModule | null = null;
  let resetPromise: Promise<void> | null = null;

  const reset = (): Promise<void> => {
    modulePromise = null;
    if (resetPromise) return resetPromise;
    const instance = moduleInstance;
    moduleInstance = null;
    if (!instance || typeof instance.destroy !== 'function') {
      return Promise.resolve();
    }
    resetPromise = (async () => {
      try {
        await instance.destroy?.();
      } catch {
        // Teardown is best-effort; the next load creates a fresh instance.
      } finally {
        resetPromise = null;
      }
    })();
    return resetPromise;
  };

  const load = (baseUrl: string): Promise<PagefindModule> => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return Promise.reject(new Error('Pagefind is only available in the browser'));
    }

    if (modulePromise) {
      return modulePromise;
    }

    const bundleUrl = getPagefindBundleUrl(baseUrl);
    const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
    const pendingReset = resetPromise;
    let promise: Promise<PagefindModule>;
    promise = (async () => {
      if (pendingReset) await pendingReset;
      // Pagefind emits pagefind.js after Vite builds and its URL depends on the
      // runtime base path, so a static import cannot resolve it at build time.
      const imported = await importModule(bundleUrl);
      const candidate = imported.default ?? imported;
      if (typeof candidate.search !== 'function') {
        throw new Error('Pagefind module did not expose search()');
      }
      const pagefind = candidate as PagefindModule;
      moduleInstance = pagefind;
      if (typeof pagefind.options === 'function') {
        await pagefind.options({
          baseUrl: normalizedBaseUrl,
          excerptLength: 32,
          excerptEllipsis: '…',
        });
      }
      if (typeof pagefind.init === 'function') {
        await pagefind.init();
      }
      return pagefind;
    })().catch((error) => {
      if (modulePromise === promise) modulePromise = null;
      throw error;
    });
    modulePromise = promise;
    return promise;
  };

  return { load, reset };
}

const defaultPagefindLoader = createPagefindLoader();

export function loadPagefind(baseUrl: string): Promise<PagefindModule> {
  return defaultPagefindLoader.load(baseUrl);
}

export function resetPagefind(): Promise<void> {
  return defaultPagefindLoader.reset();
}

export function preloadPagefind(baseUrl: string): void {
  if (typeof window === 'undefined') return;
  void loadPagefind(baseUrl).catch(() => {});
}
