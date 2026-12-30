import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Clock,
  List,
  Menu,
  X,
} from 'lucide-react';
import { Lightbox } from '../components/Lightbox';
import { VideoEmbed } from '../components/VideoEmbed';
import { DOC_ARTICLES, getAdjacentDocs, getParsedDoc } from '../lib/docs';
import { withBase } from '../lib/media';

interface DocPageProps {
  slug: string;
  onNavigate?: (path: string) => void;
}

async function copyTextToClipboard(text: string): Promise<void> {
  const clipboard = navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // Clipboard API can be unavailable in non-secure contexts or denied by permissions.
    }
  }

  const previouslyFocused = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);

  let copied = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
    if (previouslyFocused instanceof HTMLElement) {
      previouslyFocused.focus({ preventScroll: true });
    }
  }

  if (!copied) {
    throw new Error('Failed to copy text to clipboard');
  }
}

export function DocPage({ slug, onNavigate }: DocPageProps) {
  const doc = getParsedDoc(slug);
  const { prev, next } = getAdjacentDocs(slug);
  const contentRef = useRef<HTMLDivElement>(null);
  const [activeTocId, setActiveTocId] = useState<string>('');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [lightbox, setLightbox] = useState<{
    src: string;
    alt: string;
    caption?: string;
  } | null>(null);

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
      setMobileSidebarOpen(false);
    } else {
      setMobileSidebarOpen(false);
    }
  };

  // Scrollspy for in-page TOC
  useEffect(() => {
    if (!doc || doc.toc.length === 0) return;
    setActiveTocId(doc.toc[0].id);

    const headingElements = doc.toc
      .map((item) => document.getElementById(item.id))
      .filter((el): el is HTMLElement => el !== null);

    if (headingElements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible?.target.id) {
          setActiveTocId(visible.target.id);
        }
      },
      {
        rootMargin: '-84px 0px -65% 0px',
        threshold: 0,
      }
    );

    headingElements.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [slug]);

  // Hydrate copy buttons, heading permalinks, internal doc links, and screenshot lightbox clicks
  useEffect(() => {
    const container = contentRef.current;
    if (!container) return;

    let active = true;
    let feedbackTimer: number | null = null;
    let copiedAnchor: HTMLAnchorElement | null = null;

    const clearCopyFeedback = () => {
      if (feedbackTimer !== null) {
        window.clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
      if (copiedAnchor) {
        copiedAnchor.classList.remove('is-copied');
        copiedAnchor = null;
      }
      setCopyStatus('');
    };

    const handleClick = async (e: MouseEvent) => {
      const target = e.target as HTMLElement;

      // Copy code button
      const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code]');
      if (copyBtn) {
        const encoded = copyBtn.getAttribute('data-copy-code') || '';
        const text = decodeURIComponent(encoded);
        try {
          await copyTextToClipboard(text);
        } catch {
          return;
        }
        copyBtn.textContent = 'Copied';
        copyBtn.classList.add('text-emerald-300', 'border-emerald-400/25', 'bg-emerald-500/10');
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('text-emerald-300', 'border-emerald-400/25', 'bg-emerald-500/10');
        }, 1600);
        return;
      }

      // Screenshot lightbox
      const img = target.closest<HTMLImageElement>('img[data-lightbox-src]');
      if (img) {
        setLightbox({
          src: img.getAttribute('data-lightbox-src') || img.src,
          alt: img.getAttribute('data-lightbox-alt') || img.alt,
          caption: img.getAttribute('data-lightbox-caption') || undefined,
        });
        return;
      }

      // Heading permalink: copy the absolute section URL and reflect it in the address bar.
      // Modified and non-primary clicks keep default browser behavior (new tab, etc.).
      const headingAnchor = target.closest<HTMLAnchorElement>(
        'a.heading-anchor[data-copy-heading-link]'
      );
      if (headingAnchor) {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
          return;
        }
        const id = headingAnchor.getAttribute('data-copy-heading-link') || '';
        if (!id) return;
        e.preventDefault();
        const sectionUrl = `${window.location.origin}${window.location.pathname}${window.location.search}#${id}`;
        try {
          await copyTextToClipboard(sectionUrl);
        } catch {
          return;
        }
        if (!active) return;
        window.history.replaceState(window.history.state, '', `#${id}`);

        clearCopyFeedback();
        headingAnchor.classList.add('is-copied');
        copiedAnchor = headingAnchor;
        setCopyStatus('Link copied');
        feedbackTimer = window.setTimeout(() => {
          feedbackTimer = null;
          if (copiedAnchor === headingAnchor) {
            headingAnchor.classList.remove('is-copied');
            copiedAnchor = null;
          }
          setCopyStatus('');
        }, 1600);
        return;
      }

      // Internal doc links inside markdown
      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (anchor && onNavigate) {
        const href = anchor.getAttribute('href') || '';
        const base = withBase('');
        const isFileDownload =
          anchor.hasAttribute('download') ||
          /\.(?:json|yaml|yml|xml|png|jpe?g|svg|webp|mp4|vtt|pdf|zip)$/i.test(href.split('?')[0]);
        if (href.startsWith(base) && !href.includes('#') && !isFileDownload) {
          e.preventDefault();
          const rel = '/' + href.slice(base.length);
          onNavigate(rel);
        }
      }
    };

    container.addEventListener('click', handleClick);
    return () => {
      active = false;
      container.removeEventListener('click', handleClick);
      clearCopyFeedback();
    };
  }, [slug, onNavigate]);

  if (!doc) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-24 text-center sm:px-6">
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-brand-400">
          404 · Not Found
        </p>
        <h1 className="font-display mt-3 text-3xl font-bold tracking-[-0.025em] text-white">
          Documentation page not found.
        </h1>
        <p className="mt-3 text-base text-zinc-400">
          The requested help article could not be found. Choose a guide below to continue.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <a
            href={withBase('docs/getting-started/')}
            onClick={(e) => handleNav(e, '/docs/getting-started/')}
            className="inline-flex items-center gap-2 rounded-lg bg-zinc-50 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition-all duration-150 hover:bg-white"
          >
            Getting Started
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </a>
          <a
            href={withBase('')}
            onClick={(e) => handleNav(e, '/')}
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.04] px-5 py-2.5 text-sm font-medium text-zinc-100 transition-all duration-150 hover:border-white/[0.22] hover:bg-white/[0.08]"
          >
            Back to Home
          </a>
        </div>
      </main>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8 lg:py-12">
      {/* Mobile Docs Sidebar Toggle */}
      <div
        className="surface-card mb-6 flex items-center justify-between gap-3 rounded-xl px-4 py-3 lg:hidden"
        data-pagefind-ignore="all"
      >
        <div className="flex min-w-0 items-center gap-2.5 text-sm font-medium text-zinc-100">
          <BookOpen className="h-4 w-4 shrink-0 text-brand-400" aria-hidden="true" />
          <span className="truncate">{doc.title}</span>
        </div>
        <button
          type="button"
          onClick={() => setMobileSidebarOpen((v) => !v)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.08] hover:text-white"
          aria-expanded={mobileSidebarOpen}
          aria-controls="docs-sidebar-nav"
        >
          {mobileSidebarOpen ? (
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Menu className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          Guides
        </button>
      </div>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
        {/* Left Sidebar */}
        <aside
          id="docs-sidebar-nav"
          className={`lg:col-span-3 ${mobileSidebarOpen ? 'block' : 'hidden'} lg:block`}
          data-pagefind-ignore="all"
        >
          <div className="space-y-6 lg:sticky lg:top-20">
            <div>
              <p className="mb-3 px-3 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-400">
                Help Center
              </p>
              <nav
                className="space-y-1 border-l border-white/[0.08]"
                aria-label="Documentation navigation"
              >
                {DOC_ARTICLES.map((article) => {
                  const isActive = article.slug === doc.slug;
                  return (
                    <a
                      key={article.slug}
                      href={withBase(`docs/${article.slug}/`)}
                      onClick={(e) => handleNav(e, `/docs/${article.slug}/`)}
                      aria-current={isActive ? 'page' : undefined}
                      className={`-ml-px block rounded-r-lg border-l-2 py-2.5 pl-3.5 pr-3 text-sm transition-colors duration-150 ${
                        isActive
                          ? 'border-brand-400 bg-white/[0.06] font-medium text-white'
                          : 'border-transparent text-zinc-400 hover:bg-white/[0.03] hover:text-zinc-100'
                      }`}
                    >
                      <div className="leading-snug">{article.title}</div>
                      <div className="mt-0.5 font-mono text-[11px] font-normal tabular-nums text-zinc-400">
                        {article.category} · {article.readingTime}
                      </div>
                    </a>
                  );
                })}
              </nav>
            </div>

            <div className="surface-card rounded-xl p-4">
              <p className="text-xs font-semibold text-zinc-100">Need a quick overview?</p>
              <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                Watch all three flagship feature demos on the Helix home page.
              </p>
              <a
                href={`${withBase('')}#demos`}
                className="group mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-brand-400 transition-colors hover:text-brand-300"
              >
                Watch feature demos
                <ArrowRight
                  className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </a>
            </div>
          </div>
        </aside>

        {/* Main Article Content */}
        <main
          className="min-w-0 lg:col-span-9 xl:col-span-7"
          data-pagefind-body=""
        >
          {/* Breadcrumb & Header */}
          <header className="mb-8 border-b border-white/[0.08] pb-6">
            <nav
              aria-label="Breadcrumb"
              className="mb-3 flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-400"
              data-pagefind-ignore="all"
            >
              <a
                href={withBase('')}
                onClick={(e) => handleNav(e, '/')}
                className="transition-colors hover:text-zinc-200"
              >
                Home
              </a>
              <span aria-hidden="true">/</span>
              <span>Docs</span>
              <span aria-hidden="true">/</span>
              <span className="text-brand-400">{doc.category}</span>
            </nav>

            <h1
              className="font-display text-3xl font-bold tracking-[-0.025em] text-white sm:text-4xl"
              data-pagefind-meta="title"
            >
              {doc.title}
            </h1>
            <p className="mt-3 text-base leading-[1.65] text-zinc-400">{doc.description}</p>

            <div className="mt-4 flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-zinc-400">
              <span className="inline-flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 text-brand-400" aria-hidden="true" />
                {doc.readingTime}
              </span>
              <span
                className="rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-zinc-300"
                data-pagefind-meta="category"
                data-pagefind-filter="category"
              >
                {doc.category}
              </span>
            </div>
          </header>

          {/* Rendered Markdown */}
          <article
            ref={contentRef}
            className="doc-prose"
            dangerouslySetInnerHTML={{ __html: doc.html }}
          />

          <p role="status" aria-live="polite" className="sr-only">
            {copyStatus}
          </p>

          {/* Embedded Demo Video if present */}
          {doc.demoVideo && (
            <section
              className="mt-12 border-t border-white/[0.08] pt-8"
              data-pagefind-ignore="all"
            >
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-brand-400">
                Feature Demo
              </p>
              <h2 className="font-display mt-2 mb-5 text-xl font-semibold tracking-[-0.015em] text-zinc-100">
                {doc.demoVideo.title}
              </h2>
              <VideoEmbed
                videoFilename={doc.demoVideo.filename}
                posterFilename={doc.demoVideo.posterFilename}
                caption={doc.demoVideo.caption}
                title={doc.demoVideo.title}
              />
            </section>
          )}

          {/* Previous / Next Navigation */}
          <nav
            className="mt-14 grid grid-cols-1 gap-4 border-t border-white/[0.08] pt-8 sm:grid-cols-2"
            aria-label="Adjacent documentation guides"
            data-pagefind-ignore="all"
          >
            {prev ? (
              <a
                href={withBase(`docs/${prev.slug}/`)}
                onClick={(e) => handleNav(e, `/docs/${prev.slug}/`)}
                className="surface-card group flex flex-col rounded-xl p-4 transition-all duration-150 hover:border-white/[0.18]"
              >
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-400">
                  <ArrowLeft
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:-translate-x-0.5"
                    aria-hidden="true"
                  />
                  Previous
                </span>
                <span className="mt-1.5 text-sm font-semibold text-zinc-100 transition-colors group-hover:text-white">
                  {prev.title}
                </span>
              </a>
            ) : (
              <div />
            )}

            {next ? (
              <a
                href={withBase(`docs/${next.slug}/`)}
                onClick={(e) => handleNav(e, `/docs/${next.slug}/`)}
                className="surface-card group flex flex-col items-end rounded-xl p-4 text-right transition-all duration-150 hover:border-white/[0.18]"
              >
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-400">
                  Next
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
                <span className="mt-1.5 text-sm font-semibold text-zinc-100 transition-colors group-hover:text-white">
                  {next.title}
                </span>
              </a>
            ) : (
              <div />
            )}
          </nav>
        </main>

        {/* Right In-Page TOC */}
        <aside className="hidden xl:col-span-2 xl:block" data-pagefind-ignore="all">
          {doc.toc.length > 0 && (
            <div className="sticky top-20">
              <div className="mb-3 flex items-center gap-2 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-400">
                <List className="h-3.5 w-3.5" aria-hidden="true" />
                On this page
              </div>
              <nav
                className="space-y-1 border-l border-white/[0.08]"
                aria-label="Table of contents"
              >
                {doc.toc.map((item) => {
                  const isActive = activeTocId === item.id;
                  return (
                    <a
                      key={item.id}
                      href={`#${item.id}`}
                      aria-current={isActive ? 'location' : undefined}
                      className={`-ml-px block border-l-2 py-1 text-xs leading-snug transition-colors duration-150 ${
                        item.level === 3 ? 'pl-5' : 'pl-3'
                      } ${
                        isActive
                          ? 'border-brand-400 font-medium text-zinc-100'
                          : 'border-transparent text-zinc-400 hover:border-white/[0.2] hover:text-zinc-100'
                      }`}
                    >
                      {item.text}
                    </a>
                  );
                })}
              </nav>
            </div>
          )}
        </aside>
      </div>

      {lightbox && (
        <Lightbox
          src={lightbox.src}
          alt={lightbox.alt}
          caption={lightbox.caption}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
