import { useEffect, useRef, useState } from 'react';
import { AlertCircle, BookOpen, Download, FileCode2, Loader2 } from 'lucide-react';
import { DOC_ARTICLES } from '../lib/docs';
import { withBase } from '../lib/media';

interface ApiReferencePageProps {
  onNavigate?: (path: string) => void;
}

interface ScalarInstance {
  destroy?: () => void;
}

interface ScalarGlobal {
  createApiReference?: (
    element: HTMLElement,
    configuration: Record<string, unknown>
  ) => ScalarInstance | void;
}

declare global {
  interface Window {
    Scalar?: ScalarGlobal;
  }
}

const SCALAR_CUSTOM_CSS = `
:root,
.dark-mode {
  --scalar-custom-header-height: 3.5rem;
  --scalar-background-1: #09090b;
  --scalar-background-2: #0c0d12;
  --scalar-background-3: #111218;
  --scalar-background-accent: rgba(56, 189, 248, 0.12);
  --scalar-color-1: #f4f4f5;
  --scalar-color-2: #a1a1aa;
  --scalar-color-3: #71717a;
  --scalar-color-accent: #38bdf8;
  --scalar-border-color: rgba(255, 255, 255, 0.08);
  --scalar-sidebar-background-1: #0c0d12;
  --scalar-sidebar-border-color: rgba(255, 255, 255, 0.07);
  --scalar-sidebar-color-1: #f4f4f5;
  --scalar-sidebar-color-2: #a1a1aa;
  --scalar-sidebar-color-active: #38bdf8;
  --scalar-sidebar-item-hover-background: rgba(255, 255, 255, 0.04);
  --scalar-sidebar-item-active-background: rgba(56, 189, 248, 0.1);
  --scalar-sidebar-search-background: #111218;
  --scalar-sidebar-search-border-color: rgba(255, 255, 255, 0.1);
  --scalar-font: "Inter", system-ui, -apple-system, sans-serif;
  --scalar-font-code: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
}
`;

const SCALAR_SCRIPT_ATTR = 'data-helix-scalar-script';
let scalarScriptPromise: Promise<ScalarGlobal> | null = null;

function loadScalarStandalone(scriptUrl: string): Promise<ScalarGlobal> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Scalar can only load in a browser environment.'));
  }

  if (window.Scalar?.createApiReference) {
    return Promise.resolve(window.Scalar);
  }

  if (scalarScriptPromise) {
    return scalarScriptPromise;
  }

  scalarScriptPromise = new Promise<ScalarGlobal>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[${SCALAR_SCRIPT_ATTR}="true"]`
    );

    const onReady = () => {
      if (window.Scalar?.createApiReference) {
        resolve(window.Scalar);
      } else {
        scalarScriptPromise = null;
        reject(new Error('Scalar API Reference loaded without exposing createApiReference.'));
      }
    };

    const onError = () => {
      scalarScriptPromise = null;
      reject(new Error('Failed to load the Scalar API Reference bundle.'));
    };

    if (existing) {
      if (existing.dataset.loaded === 'true') {
        onReady();
        return;
      }
      existing.addEventListener('load', onReady, { once: true });
      existing.addEventListener('error', onError, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.setAttribute(SCALAR_SCRIPT_ATTR, 'true');
    script.addEventListener(
      'load',
      () => {
        script.dataset.loaded = 'true';
        onReady();
      },
      { once: true }
    );
    script.addEventListener('error', onError, { once: true });
    document.head.appendChild(script);
  });

  return scalarScriptPromise;
}

export function ApiReferencePage({ onNavigate }: ApiReferencePageProps) {
  const scalarHostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const openApiUrl = withBase('openapi.json');
  const scalarBundleUrl = withBase('vendor/scalar-api-reference.js');
  const hasWebhooksGuide = DOC_ARTICLES.some((d) => d.slug === 'webhooks-and-api');
  const guideRelPath = hasWebhooksGuide ? '/docs/webhooks-and-api/' : '/docs/getting-started/';
  const guideHref = withBase(guideRelPath.slice(1));

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  useEffect(() => {
    let cancelled = false;
    let instance: ScalarInstance | null = null;
    const host = scalarHostRef.current;

    if (!host) {
      return undefined;
    }

    setStatus('loading');
    setErrorMessage(null);

    loadScalarStandalone(scalarBundleUrl)
      .then((scalar) => {
        if (cancelled || !scalarHostRef.current || !scalar.createApiReference) {
          return;
        }
        const target = scalarHostRef.current;
        target.innerHTML = '';
        const created = scalar.createApiReference(target, {
          url: openApiUrl,
          theme: 'default',
          layout: 'modern',
          darkMode: true,
          forceDarkModeState: 'dark',
          hideDarkModeToggle: true,
          hideClientButton: true,
          hideOpenInAiLinks: true,
          showDeveloperTools: 'never',
          agent: { disabled: true },
          mcp: { disabled: true },
          searchHotKey: 'j',
          withDefaultFonts: false,
          telemetry: false,
          documentDownloadType: 'json',
          customCss: SCALAR_CUSTOM_CSS,
        });
        if (created && typeof created.destroy === 'function') {
          instance = created;
        }
        if (!cancelled) {
          setStatus('ready');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to initialize interactive API reference.'
        );
        setStatus('error');
      });

    return () => {
      cancelled = true;
      if (instance && typeof instance.destroy === 'function') {
        instance.destroy();
      }
      if (host) {
        host.innerHTML = '';
      }
    };
  }, [openApiUrl, scalarBundleUrl]);

  return (
    <main className="min-h-screen bg-surface-950 text-zinc-100" data-pagefind-ignore="all">
      {/* Top Bar */}
      <section className="border-b border-white/[0.08] bg-surface-925/80">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-5 sm:px-6 lg:flex-row lg:items-center lg:justify-between lg:px-8">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-brand-400/25 bg-brand-400/10 px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-wider text-brand-300">
                <FileCode2 className="h-3 w-3" aria-hidden="true" />
                OpenAPI 3.1
              </span>
              <span className="font-mono text-xs text-zinc-400">
                Helix Headless Server &amp; Workflow Webhooks
              </span>
            </div>
            <h1 className="font-display text-2xl font-bold tracking-[-0.025em] text-white sm:text-3xl">
              Helix API Reference
            </h1>
            <p className="max-w-2xl text-sm text-zinc-400">
              Explore every HTTP endpoint, declarative workflow operation, approval gate action,
              and signed inbound or outbound webhook schema in the live OpenAPI 3.1 specification.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <a
              href={guideHref}
              onClick={(e) => handleNav(e, guideRelPath)}
              className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-zinc-200 transition-all duration-150 hover:border-white/[0.22] hover:bg-white/[0.08] hover:text-white"
            >
              <BookOpen className="h-3.5 w-3.5 text-brand-400" aria-hidden="true" />
              Webhooks &amp; API Guide
            </a>
            <a
              href={openApiUrl}
              download="openapi.json"
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-50 px-3.5 py-2 text-xs font-semibold text-zinc-950 shadow-[0_0_20px_rgba(0,217,255,0.14)] transition-all duration-150 hover:bg-white"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Download openapi.json
            </a>
          </div>
        </div>
      </section>

      {/* Scalar interactive container */}
      <section aria-label="Interactive OpenAPI 3.1 Explorer" className="relative bg-surface-950">
        {status === 'loading' && (
          <div className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
            <div className="surface-card flex flex-col items-center justify-center gap-3 rounded-xl p-10 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-brand-400" aria-hidden="true" />
              <p className="font-display text-base font-semibold text-zinc-100">
                Loading interactive API reference...
              </p>
              <p className="max-w-md text-xs text-zinc-400">
                Fetching the Helix OpenAPI 3.1 specification and initializing endpoints and schemas.
              </p>
            </div>
          </div>
        )}

        {status === 'error' && (
          <div className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
            <div className="surface-card rounded-xl border border-amber-400/25 p-8 text-center">
              <AlertCircle className="mx-auto h-7 w-7 text-amber-400" aria-hidden="true" />
              <h2 className="mt-3 font-display text-lg font-semibold text-white">
                Interactive explorer could not load
              </h2>
              <p className="mt-2 text-sm text-zinc-400">
                {errorMessage || 'Please download the raw OpenAPI 3.1 JSON schema directly.'}
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-3">
                <a
                  href={openApiUrl}
                  download="openapi.json"
                  className="inline-flex items-center gap-2 rounded-lg bg-zinc-50 px-4 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-white"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Download openapi.json
                </a>
                <a
                  href={guideHref}
                  onClick={(e) => handleNav(e, guideRelPath)}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.04] px-4 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.08] hover:text-white"
                >
                  <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  Webhooks &amp; API Guide
                </a>
              </div>
            </div>
          </div>
        )}

        {/* Kept strictly empty for client-side Scalar mount (avoids Vue SSR hydration path) */}
        <div
          ref={scalarHostRef}
          id="helix-scalar-api-reference"
          className={status === 'ready' ? 'min-h-[75vh] w-full' : 'hidden'}
        />
      </section>
    </main>
  );
}
