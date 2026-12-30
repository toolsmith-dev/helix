import { Github } from 'lucide-react';
import { DOC_ARTICLES } from '../lib/docs';
import { REPO_URL } from '../lib/landing';
import { withBase } from '../lib/media';

interface FooterProps {
  onNavigate?: (path: string) => void;
}

export function Footer({ onNavigate }: FooterProps) {
  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  return (
    <footer className="border-t border-white/[0.07] bg-surface-950" data-pagefind-ignore="all">
      <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-10 md:grid-cols-4">
          <div className="md:col-span-2 space-y-3.5">
            <div className="flex items-center gap-2.5">
              <img
                src={withBase('favicon.svg')}
                alt="Helix logo"
                className="h-7 w-7 rounded-md"
                width={28}
                height={28}
              />
              <span className="font-display text-base font-bold tracking-tight text-white">
                Helix
              </span>
              <span className="inline-flex items-center rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-400">
                ACP
              </span>
            </div>
            <p className="max-w-md text-sm leading-relaxed text-zinc-400">
              Local-first desktop and headless server workspace for Workspace &amp; Project
              Captains, Mission Control Kanban, Simple &amp; Advanced Mode, multi-model Agent
              Teamwork, and Telegram connectors.
            </p>
            <div className="pt-1">
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
              >
                <Github className="h-4 w-4" aria-hidden="true" />
                <span className="font-mono text-xs">toolsmith-dev/helix</span>
              </a>
            </div>
          </div>

          <div>
            <h3 className="mb-3.5 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-400">
              Help Center
            </h3>
            <ul className="space-y-2.5">
              {DOC_ARTICLES.map((doc) => (
                <li key={doc.slug}>
                  <a
                    href={withBase(`docs/${doc.slug}/`)}
                    onClick={(e) => handleNav(e, `/docs/${doc.slug}/`)}
                    className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                  >
                    {doc.title}
                  </a>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="mb-3.5 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-400">
              Resources
            </h3>
            <ul className="space-y-2.5">
              <li>
                <a
                  href={`${withBase('')}#captains`}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  Workspace &amp; Project Captains
                </a>
              </li>
              <li>
                <a
                  href={`${withBase('')}#modes-and-board`}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  Modes &amp; Mission Control
                </a>
              </li>
              <li>
                <a
                  href={`${withBase('')}#connectors`}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  Telegram Connectors
                </a>
              </li>
              <li>
                <a
                  href={`${withBase('')}#workflows`}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  Workflows &amp; Human Gates
                </a>
              </li>
              <li>
                <a
                  href={`${withBase('')}#demos`}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  Feature Demo Videos
                </a>
              </li>
              <li>
                <a
                  href={`${withBase('')}#quickstart`}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  Quickstart CLI
                </a>
              </li>
              <li>
                <a
                  href={withBase('docs/getting-started/')}
                  onClick={(e) => handleNav(e, '/docs/getting-started/')}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  All Documentation
                </a>
              </li>
              <li>
                <a
                  href={withBase('api/')}
                  onClick={(e) => handleNav(e, '/api/')}
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  API Reference (OpenAPI 3.1)
                </a>
              </li>
              <li>
                <a
                  href={`${REPO_URL}/releases`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm text-zinc-400 transition-colors duration-150 hover:text-zinc-100"
                >
                  GitHub Releases
                </a>
              </li>
            </ul>
          </div>
        </div>

        <div className="mt-10 flex flex-col sm:flex-row items-center justify-between gap-3 border-t border-white/[0.06] pt-6 font-mono text-[11px] text-zinc-400">
          <p>Tauri v2 · React 19 · TypeScript · Rust · SQLite</p>
          <p>Helix: Local-First ACP Agent Harness</p>
        </div>
      </div>
    </footer>
  );
}
