import { useCallback, useEffect, useState } from 'react';
import { Footer } from './components/Footer';
import { Navbar } from './components/Navbar';
import { DOC_ARTICLES, getParsedDoc } from './lib/docs';
import { SITE_DESCRIPTION, SITE_TITLE } from './lib/landing';
import { getBaseUrl, withBase } from './lib/media';
import { ApiReferencePage } from './pages/ApiReferencePage';
import { DocPage } from './pages/DocPage';
import { LandingPage } from './pages/LandingPage';

const API_REFERENCE_TITLE = 'API Reference (OpenAPI 3.1) | Helix Docs';
const API_REFERENCE_DESCRIPTION =
  'Interactive OpenAPI 3.1 reference for the Helix headless server HTTP API, declarative workflows, human approval gates, and signed inbound or outbound webhooks.';

function normalizeRoutePath(pathname: string): string {
  const base = getBaseUrl();
  let rel = pathname;
  if (rel.startsWith(base)) {
    rel = '/' + rel.slice(base.length);
  } else if (rel.startsWith(base.slice(0, -1))) {
    rel = '/' + rel.slice(base.length - 1);
  }
  if (!rel.startsWith('/')) rel = '/' + rel;
  if (rel === '/index.html') return '/';
  if (rel.endsWith('/index.html')) {
    rel = rel.slice(0, -'index.html'.length);
  }
  return rel;
}

export function resolveRoute(routePath: string): {
  type: 'landing' | 'doc' | 'api';
  slug?: string;
  title: string;
  description: string;
} {
  const clean = routePath.replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === '') {
    return {
      type: 'landing',
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
    };
  }

  if (clean === '/api') {
    return {
      type: 'api',
      title: API_REFERENCE_TITLE,
      description: API_REFERENCE_DESCRIPTION,
    };
  }

  if (clean === '/docs') {
    const first = DOC_ARTICLES[0];
    return {
      type: 'doc',
      slug: first.slug,
      title: `${first.title} | Helix Docs`,
      description: first.description,
    };
  }

  if (clean.startsWith('/docs/')) {
    const slug = clean.slice('/docs/'.length).replace(/\/+$/, '');
    const doc = getParsedDoc(slug);
    if (doc) {
      return {
        type: 'doc',
        slug: doc.slug,
        title: `${doc.title} | Helix Docs`,
        description: doc.description,
      };
    }
    return {
      type: 'doc',
      slug,
      title: 'Page Not Found | Helix Docs',
      description: SITE_DESCRIPTION,
    };
  }

  return {
    type: 'landing',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
  };
}

interface AppProps {
  initialPath?: string;
}

export function App({ initialPath }: AppProps) {
  const [routePath, setRoutePath] = useState<string>(() => {
    if (initialPath) return initialPath;
    if (typeof window !== 'undefined') {
      return normalizeRoutePath(window.location.pathname);
    }
    return '/';
  });

  const route = resolveRoute(routePath);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = route.title;
      const metaDesc = document.querySelector('meta[name="description"]');
      if (metaDesc) {
        metaDesc.setAttribute('content', route.description);
      }
    }
  }, [route.title, route.description]);

  useEffect(() => {
    const onPopState = () => {
      setRoutePath(normalizeRoutePath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((targetRelPath: string) => {
    const normalized = targetRelPath.startsWith('/') ? targetRelPath : `/${targetRelPath}`;
    const fullUrl = withBase(normalized.slice(1));
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', fullUrl);
      setRoutePath(normalized);
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    }
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-surface-950 text-zinc-100">
      <Navbar currentPath={routePath} onNavigate={navigate} />
      <div className="flex-1">
        {route.type === 'doc' && route.slug ? (
          <DocPage slug={route.slug} onNavigate={navigate} />
        ) : route.type === 'api' ? (
          <ApiReferencePage onNavigate={navigate} />
        ) : (
          <LandingPage onNavigate={navigate} />
        )}
      </div>
      <Footer onNavigate={navigate} />
    </div>
  );
}
