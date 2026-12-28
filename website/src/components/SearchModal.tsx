import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  CornerDownLeft,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import { getBaseUrl } from '../lib/media';
import {
  buildSearchHits,
  loadPagefind,
  MAX_PAGE_RESULTS_TO_LOAD,
  MAX_SEARCH_RESULTS,
  parseExcerptSegments,
  SEARCH_DEBOUNCE_MS,
  type SearchHit,
} from '../lib/search';

interface SearchModalProps {
  onClose: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}

type SearchStatus = 'idle' | 'loading' | 'ready' | 'error';

const SUGGESTED_QUERIES = ['remote access', 'tls', 'mcp', 'port 7878'];
const RESULT_ID_PREFIX = 'docs-search-result';

function renderExcerpt(excerpt: string) {
  const segments = parseExcerptSegments(excerpt);
  if (segments.length === 0) return null;
  return segments.map((segment, index) =>
    segment.highlight ? (
      <mark
        key={index}
        className="rounded-[3px] bg-[var(--search-mark-bg)] px-0.5 text-[var(--search-mark-fg)]"
      >
        {segment.text}
      </mark>
    ) : (
      <span key={index}>{segment.text}</span>
    )
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'textarea:not([disabled])',
    'select:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => {
      if (element.tabIndex < 0) return false;
      if (element.getAttribute('aria-hidden') === 'true') return false;
      return (
        element.getClientRects().length > 0 ||
        element.offsetWidth > 0 ||
        element.offsetHeight > 0
      );
    }
  );
}

const KBD_CLASS =
  'inline-flex h-5 min-w-5 items-center justify-center rounded border border-[var(--search-kbd-border)] bg-[var(--search-kbd-bg)] px-1.5 font-mono text-[10px] font-medium text-[var(--search-muted)]';

export function SearchModal({ onClose, returnFocusRef }: SearchModalProps) {
  const baseUrl = useMemo(() => getBaseUrl(), []);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [retryToken, setRetryToken] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previousActive =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = 'hidden';
    inputRef.current?.focus();
    void loadPagefind(baseUrl).catch(() => {});
    return () => {
      document.body.style.overflow = previousOverflow;
      const target = returnFocusRef.current ?? previousActive;
      target?.focus({ preventScroll: true });
    };
  }, [baseUrl, returnFocusRef]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  useEffect(() => {
    const term = query.trim();
    const seq = ++requestSeqRef.current;
    if (!term) {
      setHits([]);
      setStatus('idle');
      setSelectedIndex(-1);
      return;
    }

    setHits([]);
    setStatus('loading');
    setSelectedIndex(-1);

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const pagefind = await loadPagefind(baseUrl);
        const response = await pagefind.search(term);
        const pageResults = response.results.slice(0, MAX_PAGE_RESULTS_TO_LOAD);
        const fragments = await Promise.all(
          pageResults.map((result) => result.data())
        );
        if (cancelled || requestSeqRef.current !== seq) return;
        const nextHits = buildSearchHits(fragments, {
          maxResults: MAX_SEARCH_RESULTS,
        });
        setHits(nextHits);
        setSelectedIndex(nextHits.length > 0 ? 0 : -1);
        setStatus('ready');
      } catch {
        if (cancelled || requestSeqRef.current !== seq) return;
        setHits([]);
        setSelectedIndex(-1);
        setStatus('error');
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, baseUrl, retryToken]);

  useEffect(() => {
    if (selectedIndex < 0) return;
    const element = resultRefs.current[selectedIndex];
    if (element && typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex, hits]);

  const activeDescendant =
    hits.length > 0 && selectedIndex >= 0
      ? `${RESULT_ID_PREFIX}-${selectedIndex}`
      : undefined;

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      if (hits.length === 0) return;
      event.preventDefault();
      setSelectedIndex((prev) =>
        prev < 0 || prev >= hits.length - 1 ? 0 : prev + 1
      );
    } else if (event.key === 'ArrowUp') {
      if (hits.length === 0) return;
      event.preventDefault();
      setSelectedIndex((prev) => (prev <= 0 ? hits.length - 1 : prev - 1));
    } else if (event.key === 'Enter') {
      if (hits.length === 0 || selectedIndex < 0) return;
      event.preventDefault();
      const target = resultRefs.current[selectedIndex];
      if (target) target.click();
    }
  };

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const container = dialogRef.current;
    if (!container) return;
    const focusable = getFocusableElements(container);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (!active || active === first || !container.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !container.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleResultClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    // Let the anchor's default navigation (or hash scroll) happen first.
    window.setTimeout(onClose, 0);
  };

  const handleClear = () => {
    setQuery('');
    inputRef.current?.focus();
  };

  const handleSuggestion = (term: string) => {
    setQuery(term);
    inputRef.current?.focus();
  };

  const handleRetry = () => {
    setRetryToken((token) => token + 1);
    inputRef.current?.focus();
  };

  const trimmedQuery = query.trim();
  let body: ReactNode;

  if (status === 'loading') {
    body = (
      <div className="flex items-center justify-center gap-2.5 px-4 py-10 text-sm text-[var(--search-muted)]">
        <Loader2 className="h-4 w-4 animate-spin text-[var(--search-accent)]" aria-hidden="true" />
        <span>Searching...</span>
      </div>
    );
  } else if (status === 'error') {
    body = (
      <div className="px-4 py-10 text-center" role="alert">
        <p className="text-sm font-semibold text-[var(--search-title-fg)]">
          Search unavailable
        </p>
        <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-[var(--search-muted)]">
          The docs index could not be loaded. Check your connection and try again.
        </p>
        <button
          type="button"
          onClick={handleRetry}
          className="mt-4 inline-flex items-center rounded-lg border border-[var(--search-panel-border)] bg-[var(--search-hover-bg)] px-3 py-1.5 text-xs font-medium text-[var(--search-panel-fg)] transition-colors hover:bg-[var(--search-selected-bg)]"
        >
          Try again
        </button>
      </div>
    );
  } else if (status === 'ready' && hits.length === 0) {
    body = (
      <div className="px-4 py-10 text-center">
        <p className="text-sm font-semibold text-[var(--search-title-fg)]">
          No results for &ldquo;{trimmedQuery}&rdquo;
        </p>
        <p className="mt-1.5 text-xs text-[var(--search-muted)]">
          Try a broader term, or search for remote access, MCP, or TLS.
        </p>
      </div>
    );
  } else if (status === 'ready') {
    body = (
      <ul
        id="docs-search-results"
        role="listbox"
        aria-label="Search results"
        className="space-y-1.5 p-2 sm:p-2.5"
      >
        {hits.map((hit, index) => {
          const selected = index === selectedIndex;
          const heading = hit.sectionTitle || hit.docTitle;
          return (
            <li key={`${hit.href}-${index}`} role="presentation">
              <a
                id={`${RESULT_ID_PREFIX}-${index}`}
                ref={(element) => {
                  resultRefs.current[index] = element;
                }}
                href={hit.href}
                role="option"
                aria-selected={selected}
                tabIndex={-1}
                data-selected={selected ? 'true' : 'false'}
                onMouseEnter={() => setSelectedIndex(index)}
                onClick={handleResultClick}
                className={`block rounded-xl border px-3.5 py-3 transition-colors duration-100 ${
                  selected
                    ? 'border-[var(--search-selected-border)] bg-[var(--search-selected-bg)]'
                    : 'border-transparent hover:border-[var(--search-panel-border)] hover:bg-[var(--search-hover-bg)]'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="inline-flex shrink-0 items-center rounded-md border border-[var(--search-chip-border)] bg-[var(--search-chip-bg)] px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.1em] text-[var(--search-chip-fg)]">
                    {hit.category}
                  </span>
                  <span className="truncate text-[11px] font-medium text-[var(--search-muted)]">
                    {hit.sectionTitle ? hit.docTitle : 'Guide'}
                  </span>
                </div>
                <div className="mt-1.5 text-[14px] font-semibold leading-snug tracking-[-0.01em] text-[var(--search-title-fg)]">
                  {heading}
                </div>
                <p className="mt-1 break-words text-[12.5px] leading-relaxed text-[var(--search-muted)]">
                  {renderExcerpt(hit.excerpt)}
                </p>
              </a>
            </li>
          );
        })}
      </ul>
    );
  } else {
    body = (
      <div className="px-4 py-7 sm:px-5">
        <p className="text-sm font-medium text-[var(--search-panel-fg)]">
          Search the Helix documentation
        </p>
        <p className="mt-1.5 text-xs leading-relaxed text-[var(--search-muted)]">
          Find guides for remote access, ACP agents, MCP servers, TLS,
          automations, and more. Results link directly to the relevant section.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          {SUGGESTED_QUERIES.map((term) => (
            <button
              key={term}
              type="button"
              onClick={() => handleSuggestion(term)}
              className="rounded-lg border border-[var(--search-chip-border)] bg-[var(--search-suggestion-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--search-panel-fg)] transition-colors hover:border-[var(--search-selected-border)] hover:bg-[var(--search-suggestion-hover-bg)]"
            >
              {term}
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto px-3 py-4 sm:px-6 sm:py-10"
      data-search-overlay="true"
    >
      <div
        className="fixed inset-0 bg-[var(--search-backdrop)] backdrop-blur-[2px]"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="docs-search-title"
        data-search-dialog="true"
        onKeyDown={handleDialogKeyDown}
        className="relative z-10 flex max-h-[calc(100vh-2rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--search-panel-border)] bg-[var(--search-panel-bg)] text-[var(--search-panel-fg)] shadow-[0_24px_90px_rgba(0,0,0,0.55)] sm:max-h-[calc(100vh-5rem)]"
      >
        <h2 id="docs-search-title" className="sr-only">
          Search documentation
        </h2>
        <div className="flex items-center gap-2.5 border-b border-[var(--search-panel-border)] px-4 py-3 sm:gap-3 sm:px-5 sm:py-3.5">
          <Search
            className="h-4 w-4 shrink-0 text-[var(--search-accent)]"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={hits.length > 0}
            aria-controls={hits.length > 0 ? 'docs-search-results' : undefined}
            aria-autocomplete="list"
            aria-activedescendant={activeDescendant}
            aria-label="Search documentation"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Search documentation..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
            className="min-w-0 flex-1 bg-transparent text-[15px] font-medium text-[var(--search-panel-fg)] placeholder:text-[var(--search-muted)] outline-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              aria-label="Clear search"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--search-muted)] transition-colors hover:bg-[var(--search-hover-bg)] hover:text-[var(--search-panel-fg)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--search-panel-border)] text-[var(--search-muted)] transition-colors hover:bg-[var(--search-hover-bg)] hover:text-[var(--search-panel-fg)]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-[var(--search-panel-border)] px-4 py-2.5 font-mono text-[10px] text-[var(--search-muted)] sm:px-5">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className={KBD_CLASS}>
                <ArrowUp className="h-3 w-3" aria-hidden="true" />
              </kbd>
              <kbd className={KBD_CLASS}>
                <ArrowDown className="h-3 w-3" aria-hidden="true" />
              </kbd>
              navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className={KBD_CLASS}>
                <CornerDownLeft className="h-3 w-3" aria-hidden="true" />
              </kbd>
              open
            </span>
          </div>
          <span className="inline-flex items-center gap-1">
            <kbd className={KBD_CLASS}>Esc</kbd>
            close
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
}
