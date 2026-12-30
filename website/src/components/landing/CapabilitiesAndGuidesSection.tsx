import { useCallback, useState } from 'react';
import {
  Activity,
  ArrowRight,
  BookOpen,
  Clock,
  Code2,
  Database,
  FileCode2,
  FolderKanban,
  GitBranch,
  Globe,
  Monitor,
  Palette,
  Plug,
  Search,
  Sparkles,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { DOC_ARTICLES } from '../../lib/docs';
import {
  CAPABILITIES,
  THEME_SWATCHES,
  type CapabilityIconKey,
  type ThemeSwatch,
} from '../../lib/landing';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

interface CapabilitiesAndGuidesSectionProps {
  onNavigate?: (path: string) => void;
}

const CAPABILITY_ICONS: Record<CapabilityIconKey, LucideIcon> = {
  'folder-kanban': FolderKanban,
  'git-branch': GitBranch,
  clock: Clock,
  terminal: Terminal,
  'code-2': Code2,
  search: Search,
  database: Database,
  plug: Plug,
  globe: Globe,
  palette: Palette,
  activity: Activity,
  monitor: Monitor,
};

export function CapabilitiesAndGuidesSection({ onNavigate }: CapabilitiesAndGuidesSectionProps) {
  const [activeTheme, setActiveTheme] = useState<ThemeSwatch>(THEME_SWATCHES[0]);
  const [gridPointer, setGridPointer] = useState<{ x: number; y: number; active: boolean }>({
    x: 50,
    y: 50,
    active: false,
  });

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  const handleGridMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    setGridPointer({
      x: ((e.clientX - rect.left) / rect.width) * 100,
      y: ((e.clientY - rect.top) / rect.height) * 100,
      active: true,
    });
  }, []);

  const handleGridLeave = useCallback(() => {
    setGridPointer((prev) => ({ ...prev, active: false }));
  }, []);

  return (
    <>
      {/* ================================================================ */}
      {/* COMPLETE HARNESS BENTO WITH LIVE HELIX THEME TINT & SPOTLIGHT    */}
      {/* ================================================================ */}
      <section
        id="capabilities"
        className="relative overflow-hidden border-b border-white/[0.06] bg-[#070a13] py-24 sm:py-32"
      >
        {/* Dynamic theme-tinted top halo */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-[380px] transition-all duration-500"
          style={{
            background: `radial-gradient(ellipse 60% 48% at 50% 0%, ${activeTheme.glow}, transparent 75%)`,
          }}
          aria-hidden="true"
        />

        <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <ScrollReveal>
            <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
              <div className="max-w-2xl">
                <p
                  className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] transition-colors duration-300"
                  style={{ color: activeTheme.accent }}
                >
                  Complete Engineering Harness
                </p>
                <h2 className="font-display mt-3 text-3xl font-extrabold leading-[1.06] tracking-[-0.035em] text-white sm:text-5xl">
                  Everything your agents need, built right in.
                </h2>
                <p className="mt-3.5 text-sm leading-relaxed text-zinc-400 sm:text-base">
                  Git-tracked YAML workflows, Human Approval Gates, signed webhooks &amp; OpenAPI
                  3.1, scheduled cron Automations, unattended Task Queue, OAuth 2.1 MCP servers,
                  cross-session memory, CDP browser, offline Parakeet v3 voice, and AI themes.
                </p>
              </div>

              {/* Interactive Live Theme Swatch Strip */}
              <div className="rounded-2xl border border-white/[0.09] bg-[#0b0f1c]/90 p-3.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-zinc-400">
                    <Sparkles
                      className="h-3.5 w-3.5"
                      style={{ color: activeTheme.accent }}
                      aria-hidden="true"
                    />
                    Live Theme Preview
                  </span>
                  <span
                    className="font-mono text-[10.5px] font-semibold"
                    style={{ color: activeTheme.accent }}
                  >
                    {activeTheme.label}
                  </span>
                </div>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {THEME_SWATCHES.map((swatch) => {
                    const selected = swatch.id === activeTheme.id;
                    return (
                      <button
                        key={swatch.id}
                        type="button"
                        onClick={() => setActiveTheme(swatch)}
                        aria-pressed={selected}
                        className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-all duration-150"
                        style={{
                          borderColor: selected ? swatch.accent : 'rgba(255,255,255,0.08)',
                          backgroundColor: selected ? `${swatch.accent}1f` : 'rgba(255,255,255,0.03)',
                          color: selected ? '#ffffff' : '#a1a1aa',
                        }}
                      >
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{
                            backgroundColor: swatch.accent,
                            boxShadow: selected ? `0 0 10px ${swatch.accent}` : 'none',
                          }}
                        />
                        <span>{swatch.label}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 font-mono text-[10.5px] text-zinc-500">{activeTheme.tagline}</p>
              </div>
            </div>
          </ScrollReveal>

          {/* Mouse-Spotlight Architectural Bento Grid */}
          <ScrollReveal delayMs={80}>
            <div
              onPointerMove={handleGridMove}
              onPointerLeave={handleGridLeave}
              className="relative mt-10 overflow-hidden rounded-3xl border border-white/[0.09] bg-white/[0.07] p-px shadow-2xl"
            >
              {/* Dynamic pointer spotlight behind the grid hairlines */}
              <div
                className="pointer-events-none absolute inset-0 transition-opacity duration-300"
                style={{
                  opacity: gridPointer.active ? 1 : 0,
                  background: `radial-gradient(560px circle at ${gridPointer.x}% ${gridPointer.y}%, ${activeTheme.accent}55, transparent 60%)`,
                }}
                aria-hidden="true"
              />

              <div className="relative grid grid-cols-1 gap-px overflow-hidden rounded-[23px] sm:grid-cols-2 lg:grid-cols-4">
                {CAPABILITIES.map((row) => {
                  const Icon = CAPABILITY_ICONS[row.icon];
                  return (
                    <div
                      key={row.capability}
                      className="group relative flex flex-col justify-between p-6 transition-colors duration-200 hover:bg-[#0e1424]"
                      style={{ backgroundColor: activeTheme.bg }}
                    >
                      <div>
                        <div
                          className="mb-4 inline-flex h-10 w-10 items-center justify-center rounded-xl border transition-all duration-200 group-hover:scale-105"
                          style={{
                            borderColor: `${activeTheme.accent}35`,
                            backgroundColor: `${activeTheme.accent}12`,
                            color: activeTheme.accent,
                          }}
                        >
                          <Icon className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-zinc-100 group-hover:text-white">
                          {row.capability}
                        </h3>
                        <p className="mt-2 text-xs leading-relaxed text-zinc-400 sm:text-[13px]">
                          {row.description}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </ScrollReveal>
        </div>
      </section>

      {/* ================================================================ */}
      {/* HELP CENTER GUIDES BENTO                                         */}
      {/* ================================================================ */}
      <section className="border-b border-white/[0.06] bg-[#050811] py-20 sm:py-28">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <ScrollReveal>
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
              <div className="max-w-2xl">
                <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                  Help Center
                </p>
                <h2 className="font-display mt-3 text-3xl font-extrabold leading-[1.1] tracking-[-0.03em] text-white sm:text-4xl">
                  In-depth configuration guides.
                </h2>
                <p className="mt-3 text-sm leading-relaxed text-zinc-400 sm:text-base">
                  Step-by-step walkthroughs with real screenshots, CLI flags, and embedded demos.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-4 shrink-0">
                <a
                  href={withBase('api/')}
                  onClick={(e) => handleNav(e, '/api/')}
                  className="group inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-cyan-300 transition-colors hover:text-cyan-200"
                >
                  <FileCode2 className="h-4 w-4" aria-hidden="true" />
                  Interactive API Reference
                  <ArrowRight
                    className="h-4 w-4 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </a>
                <a
                  href={withBase('docs/getting-started/')}
                  onClick={(e) => handleNav(e, '/docs/getting-started/')}
                  className="group inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-zinc-300 transition-colors hover:text-white"
                >
                  <BookOpen className="h-4 w-4 text-cyan-400" aria-hidden="true" />
                  Browse all docs
                  <ArrowRight
                    className="h-4 w-4 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </a>
              </div>
            </div>
          </ScrollReveal>

          <ScrollReveal delayMs={70}>
            <div className="mt-10 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-6">
              {DOC_ARTICLES.map((doc, idx) => (
                <a
                  key={doc.slug}
                  href={withBase(`docs/${doc.slug}/`)}
                  onClick={(e) => handleNav(e, `/docs/${doc.slug}/`)}
                  className={`surface-card group flex flex-col justify-between rounded-2xl p-6 transition-all duration-200 hover:-translate-y-1 hover:border-cyan-400/30 ${
                    idx < 2 ? 'lg:col-span-3' : 'lg:col-span-2'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 font-mono text-[11px] text-cyan-300">
                        {doc.category}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                        {doc.readingTime}
                      </span>
                    </div>
                    <h3 className="mt-4 text-[16px] font-semibold tracking-[-0.015em] text-zinc-100 transition-colors group-hover:text-white">
                      {doc.title}
                    </h3>
                    <p className="mt-2 text-sm leading-relaxed text-zinc-400">{doc.description}</p>
                  </div>
                  <div className="mt-5 inline-flex items-center gap-1.5 text-xs font-medium text-cyan-400 transition-colors group-hover:text-cyan-300">
                    Read guide
                    <ArrowRight
                      className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </div>
                </a>
              ))}
            </div>
          </ScrollReveal>
        </div>
      </section>
    </>
  );
}
