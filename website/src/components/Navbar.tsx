import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Github, Menu, Search, X } from 'lucide-react';
import {
  createFallbackReleaseDownloads,
  detectBrowserPlatform,
  detectBrowserPlatformSync,
  fetchLatestReleaseDownloads,
  getDownloadOption,
  type DownloadPlatformId,
  type ResolvedReleaseDownloads,
} from '../lib/downloads';
import { getBaseUrl, withBase } from '../lib/media';
import { REPO_URL } from '../lib/landing';
import { getSearchShortcutHint, isSearchShortcut, preloadPagefind } from '../lib/search';
import { SearchModal } from './SearchModal';

interface NavbarProps {
  currentPath: string;
  onNavigate?: (path: string) => void;
}

export function Navbar({ currentPath, onNavigate }: NavbarProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shortcutHint, setShortcutHint] = useState('Ctrl K');
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const [detectedPlatform, setDetectedPlatform] = useState<DownloadPlatformId | null>(null);
  const [release, setRelease] = useState<ResolvedReleaseDownloads>(() =>
    createFallbackReleaseDownloads()
  );
  const isDocs = currentPath.startsWith('/docs');
  const isApi = currentPath === '/api' || currentPath.startsWith('/api/');

  useEffect(() => {
    let active = true;
    const syncPlatform = detectBrowserPlatformSync();
    if (syncPlatform) setDetectedPlatform(syncPlatform);

    detectBrowserPlatform().then((refined) => {
      if (active && refined) setDetectedPlatform(refined);
    });
    fetchLatestReleaseDownloads().then((resolved) => {
      if (active) setRelease(resolved);
    });
    return () => {
      active = false;
    };
  }, []);

  const primaryOption = detectedPlatform ? getDownloadOption(detectedPlatform) : null;
  const downloadLabel = primaryOption ? primaryOption.primaryLabel : 'Download Helix';
  const downloadHref = primaryOption ? release.urls[primaryOption.id] : release.releaseUrl;
  const isDirectDownload = primaryOption ? release.directFlags[primaryOption.id] : false;

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen]);

  useEffect(() => {
    setShortcutHint(
      getSearchShortcutHint({
        platform: typeof navigator !== 'undefined' ? navigator.platform : '',
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      })
    );
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isSearchShortcut(e)) {
        e.preventDefault();
        setMobileOpen(false);
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const closeSearch = useCallback(() => setSearchOpen(false), []);

  const handleOpenSearch = () => {
    setMobileOpen(false);
    setSearchOpen(true);
  };

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.includes('#')) {
      e.preventDefault();
      onNavigate(path);
      setMobileOpen(false);
    } else {
      setMobileOpen(false);
    }
  };

  return (
    <>
    <header
      className="sticky top-0 z-40 border-b border-white/[0.07] bg-surface-950/80 backdrop-blur-xl"
      data-pagefind-ignore="all"
    >
      <div
        className={`mx-auto flex h-14 items-center justify-between px-4 sm:px-6 lg:px-8 ${
          isDocs || isApi ? 'max-w-7xl' : 'max-w-6xl'
        }`}
      >
        <a
          href={withBase('')}
          onClick={(e) => handleNav(e, '/')}
          className="flex items-center gap-2.5 rounded-md text-white transition-opacity duration-150 hover:opacity-90"
        >
          <img
            src={withBase('favicon.svg')}
            alt="Helix logo"
            className="h-7 w-7 rounded-md"
            width={28}
            height={28}
          />
          <span className="font-display text-base font-bold tracking-tight text-white">Helix</span>
          <span className="hidden sm:inline-flex items-center rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-400">
            ACP
          </span>
        </a>

        {/* Desktop nav */}
        <nav
          className="hidden md:flex items-center gap-0.5 lg:gap-1"
          aria-label="Primary navigation"
        >
          <a
            href={`${withBase('')}#captains`}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-zinc-400 transition-colors duration-150 hover:bg-white/[0.04] hover:text-zinc-100 lg:px-3"
          >
            Captains
          </a>
          <a
            href={`${withBase('')}#modes-and-board`}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-zinc-400 transition-colors duration-150 hover:bg-white/[0.04] hover:text-zinc-100 lg:px-3"
          >
            Board
          </a>
          <a
            href={`${withBase('')}#connectors`}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-zinc-400 transition-colors duration-150 hover:bg-white/[0.04] hover:text-zinc-100 lg:px-3"
          >
            Telegram
          </a>
          <a
            href={`${withBase('')}#demos`}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-zinc-400 transition-colors duration-150 hover:bg-white/[0.04] hover:text-zinc-100 lg:px-3"
          >
            Demos
          </a>
          <a
            href={withBase('docs/getting-started/')}
            onClick={(e) => handleNav(e, '/docs/getting-started/')}
            aria-current={isDocs ? 'page' : undefined}
            className={`rounded-lg px-2 py-1.5 text-sm font-medium transition-colors duration-150 lg:px-3 ${
              isDocs
                ? 'bg-white/[0.06] text-white'
                : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100'
            }`}
          >
            Docs
          </a>
          <a
            href={withBase('api/')}
            onClick={(e) => handleNav(e, '/api/')}
            aria-current={isApi ? 'page' : undefined}
            className={`rounded-lg px-2 py-1.5 text-sm font-medium transition-colors duration-150 lg:px-3 ${
              isApi
                ? 'bg-white/[0.06] text-white'
                : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100'
            }`}
          >
            API
          </a>
          <a
            href={`${withBase('')}#faq`}
            className="rounded-lg px-2 py-1.5 text-sm font-medium text-zinc-400 transition-colors duration-150 hover:bg-white/[0.04] hover:text-zinc-100 lg:px-3"
          >
            FAQ
          </a>
        </nav>

        <div className="flex items-center gap-1.5 md:gap-2.5">
          <button
            ref={searchTriggerRef}
            type="button"
            onClick={handleOpenSearch}
            onMouseEnter={() => preloadPagefind(getBaseUrl())}
            onFocus={() => preloadPagefind(getBaseUrl())}
            aria-label="Search documentation"
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+K Meta+K"
            title="Search documentation"
            data-search-trigger="true"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.03] px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition-all duration-150 hover:border-white/[0.18] hover:bg-white/[0.07] hover:text-white"
          >
            <Search className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Search</span>
            <kbd className="hidden items-center rounded border border-white/[0.1] bg-white/[0.04] px-1 py-0.5 font-mono text-[10px] text-zinc-400 lg:inline-flex">
              {shortcutHint}
            </kbd>
          </button>
          <div className="hidden md:flex items-center gap-2.5">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden lg:inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-zinc-300 transition-all duration-150 hover:border-white/[0.18] hover:bg-white/[0.07] hover:text-white"
            >
              <Github className="h-3.5 w-3.5" aria-hidden="true" />
              GitHub
            </a>
            <a
              href={downloadHref}
              target={isDirectDownload ? undefined : '_blank'}
              rel={isDirectDownload ? undefined : 'noopener noreferrer'}
              title={downloadLabel}
              aria-label={downloadLabel}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-50 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 shadow-[0_0_20px_rgba(0,217,255,0.16)] transition-all duration-150 hover:bg-white"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Download
            </a>
          </div>
          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            className="md:hidden inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent p-2 text-zinc-300 transition-colors duration-150 hover:border-white/[0.08] hover:bg-white/[0.05] hover:text-white"
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileOpen}
            aria-controls="mobile-nav-drawer"
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {/* Mobile menu */}
      {mobileOpen && (
        <nav
          id="mobile-nav-drawer"
          aria-label="Mobile navigation"
          className="md:hidden border-t border-white/[0.07] bg-surface-950/95 backdrop-blur-xl px-4 py-4 space-y-1.5"
        >
          <a
            href={`${withBase('')}#captains`}
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            Captains
          </a>
          <a
            href={`${withBase('')}#modes-and-board`}
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            Modes &amp; Mission Control
          </a>
          <a
            href={`${withBase('')}#connectors`}
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            Telegram Connectors
          </a>
          <a
            href={`${withBase('')}#demos`}
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            Demos
          </a>
          <a
            href={`${withBase('')}#capabilities`}
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            Capabilities
          </a>
          <a
            href={withBase('docs/getting-started/')}
            onClick={(e) => handleNav(e, '/docs/getting-started/')}
            aria-current={isDocs ? 'page' : undefined}
            className={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
              isDocs
                ? 'bg-white/[0.06] text-white'
                : 'text-zinc-300 hover:bg-white/[0.05] hover:text-white'
            }`}
          >
            Docs
          </a>
          <a
            href={withBase('api/')}
            onClick={(e) => handleNav(e, '/api/')}
            aria-current={isApi ? 'page' : undefined}
            className={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
              isApi
                ? 'bg-white/[0.06] text-white'
                : 'text-zinc-300 hover:bg-white/[0.05] hover:text-white'
            }`}
          >
            API
          </a>
          <a
            href={`${withBase('')}#faq`}
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            FAQ
          </a>
          <div className="pt-3 mt-2 flex flex-col gap-2 border-t border-white/[0.07]">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/[0.1] bg-white/[0.03] px-4 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-white/[0.07] hover:text-white"
            >
              <Github className="h-4 w-4" aria-hidden="true" />
              View on GitHub
            </a>
            <a
              href={downloadHref}
              target={isDirectDownload ? undefined : '_blank'}
              rel={isDirectDownload ? undefined : 'noopener noreferrer'}
              onClick={() => setMobileOpen(false)}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-zinc-50 px-4 py-2 text-sm font-semibold text-zinc-950 transition-colors hover:bg-white"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              {downloadLabel}
            </a>
          </div>
        </nav>
      )}
    </header>
    {searchOpen && (
      <SearchModal onClose={closeSearch} returnFocusRef={searchTriggerRef} />
    )}
    </>
  );
}
