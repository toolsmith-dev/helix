import { useState } from 'react';
import {
  ArrowRight,
  Columns3,
  FolderTree,
  GitBranch,
  GitPullRequest,
  Inbox,
  LayoutGrid,
  MessageSquare,
  Plus,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

interface ModesAndMissionControlSectionProps {
  onNavigate?: (path: string) => void;
}

type WorkspacePreviewMode = 'simple' | 'advanced' | 'board';
type TimeframeFilter = '24h' | '7d' | 'All';

interface KanbanCard {
  id: string;
  project: string;
  title: string;
  branch: string;
  meta: string;
  accent: string;
  pr?: string;
}

const KANBAN_COLUMNS: {
  id: string;
  label: string;
  dotColor: string;
  count: number;
  cards: KanbanCard[];
}[] = [
  {
    id: 'queued',
    label: 'Queued',
    dotColor: 'bg-zinc-400',
    count: 1,
    cards: [
      {
        id: 'k-1',
        project: 'helix-cli',
        title: 'Add JSON schema validation tests',
        branch: 'feat/cli-schema',
        meta: 'Waiting for slot',
        accent: 'text-zinc-300 border-white/[0.1] bg-white/[0.03]',
      },
    ],
  },
  {
    id: 'in_progress',
    label: 'In Progress',
    dotColor: 'bg-cyan-400',
    count: 2,
    cards: [
      {
        id: 'k-2',
        project: 'helix-web',
        title: 'Responsive 2-row mobile nav bar',
        branch: 'feat/simple-mobile',
        meta: 'Teamwork 2/4',
        accent: 'text-cyan-300 border-cyan-400/30 bg-cyan-500/10',
      },
      {
        id: 'k-3',
        project: 'helix-core',
        title: 'Telegram /mode inline picker',
        branch: 'feat/tg-commands',
        meta: 'Running',
        accent: 'text-cyan-300 border-cyan-400/30 bg-cyan-500/10',
      },
    ],
  },
  {
    id: 'ready',
    label: 'Ready',
    dotColor: 'bg-amber-400',
    count: 2,
    cards: [
      {
        id: 'k-4',
        project: 'helix-core',
        title: 'Zero-token conditional wakeups',
        branch: 'feat/wakeups',
        meta: 'Needs You',
        accent: 'text-amber-300 border-amber-400/35 bg-amber-500/15',
        pr: 'PR #418',
      },
      {
        id: 'k-5',
        project: 'helix-docs',
        title: 'Mission Control guide & examples',
        branch: 'docs/board',
        meta: 'In Review',
        accent: 'text-violet-300 border-violet-400/30 bg-violet-500/10',
        pr: 'PR #421',
      },
    ],
  },
  {
    id: 'landed',
    label: 'Done',
    dotColor: 'bg-emerald-400',
    count: 2,
    cards: [
      {
        id: 'k-6',
        project: 'helix-core',
        title: 'Auto-cleanup merged git worktrees',
        branch: 'feat/worktree-gc',
        meta: 'Merged',
        accent: 'text-emerald-300 border-emerald-400/30 bg-emerald-500/10',
        pr: 'PR #412',
      },
      {
        id: 'k-7',
        project: 'helix-web',
        title: 'Unified Inbox Markdown rendering',
        branch: 'feat/inbox-md',
        meta: 'Merged',
        accent: 'text-emerald-300 border-emerald-400/30 bg-emerald-500/10',
        pr: 'PR #409',
      },
    ],
  },
];

export function ModesAndMissionControlSection({
  onNavigate,
}: ModesAndMissionControlSectionProps) {
  const [previewMode, setPreviewMode] = useState<WorkspacePreviewMode>('board');
  const [timeframe, setTimeframe] = useState<TimeframeFilter>('7d');

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  return (
    <section
      id="modes-and-board"
      className="relative overflow-hidden border-b border-white/[0.06] bg-[#050811] py-24 sm:py-32"
    >
      <div
        className="pointer-events-none absolute right-[-10%] top-12 h-[420px] w-[420px] rounded-full bg-violet-500/[0.09] blur-[130px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* Section Header + Mode Switcher */}
        <ScrollReveal>
          <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
            <div className="max-w-2xl">
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                Pillar 02 · Simple &amp; Advanced Mode + Mission Control
              </p>
              <h2 className="font-display mt-3 text-3xl font-extrabold leading-[1.06] tracking-[-0.035em] text-white sm:text-5xl">
                <span className="block">Calm when you want focus.</span>
                <span className="mt-1 -mb-[0.16em] block bg-gradient-to-r from-cyan-300 via-sky-200 to-emerald-300 bg-clip-text pb-[0.16em] leading-[1.12] text-transparent">
                  Full power in one click.
                </span>
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-zinc-400 sm:text-base">
                Start in <strong className="text-zinc-200">Simple Mode</strong> for a distraction-free
                Captain workspace on desktop and mobile, switch anytime to{' '}
                <strong className="text-zinc-200">Advanced Mode</strong> for the dedicated{' '}
                <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-xs text-cyan-300">
                  CAPTAINS
                </code>{' '}
                sidebar and terminal tools, and track every running and shipped branch on the live{' '}
                <strong className="text-zinc-200">Mission Control</strong> board.
              </p>
            </div>

            {/* Interactive Segmented Pill Switcher */}
            <div
              role="tablist"
              aria-label="Preview Helix workspace modes"
              className="inline-flex shrink-0 flex-wrap rounded-2xl border border-white/[0.1] bg-[#0a0f1d] p-1 sm:flex-nowrap"
            >
              {(
                [
                  { id: 'simple', label: 'Simple Mode', icon: MessageSquare },
                  { id: 'advanced', label: 'Advanced Mode', icon: SlidersHorizontal },
                  { id: 'board', label: 'Mission Control', icon: Columns3 },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const selected = previewMode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setPreviewMode(tab.id)}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-semibold transition-all duration-150 ${
                      selected
                        ? 'bg-cyan-400 text-slate-950 shadow-[0_0_24px_rgba(0,217,255,0.28)]'
                        : 'text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>
        </ScrollReveal>

        {/* Interactive App Stage */}
        <ScrollReveal delayMs={70}>
          <div className="mt-10 overflow-hidden rounded-3xl border border-white/[0.1] bg-[#080d1a] shadow-[0_32px_90px_-24px_rgba(0,0,0,0.9)]">
            {/* Simulated Helix TitleBar with Simple | Advanced Segmented Pill */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0b1121] px-4 py-2.5">
              <div className="flex items-center gap-2.5">
                <div className="flex items-center gap-1.5" aria-hidden="true">
                  <span className="h-2.5 w-2.5 rounded-full bg-rose-400/60" />
                  <span className="h-2.5 w-2.5 rounded-full bg-amber-400/60" />
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/60" />
                </div>
                <span className="font-mono text-[11px] font-medium text-zinc-300">
                  Helix ·{' '}
                  {previewMode === 'simple'
                    ? 'Simple Mode'
                    : previewMode === 'advanced'
                      ? 'Advanced Mode'
                      : 'Mission Control Kanban'}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-full border border-white/[0.1] bg-[#050811] p-0.5 font-mono text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setPreviewMode('simple')}
                    className={`rounded-full px-2.5 py-0.5 transition-colors ${
                      previewMode === 'simple'
                        ? 'bg-cyan-500/25 text-cyan-200'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Simple
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewMode('advanced')}
                    className={`rounded-full px-2.5 py-0.5 transition-colors ${
                      previewMode === 'advanced'
                        ? 'bg-violet-500/25 text-violet-200'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Advanced
                  </button>
                </div>
              </div>
            </div>

            {/* Stage Body */}
            <div className="p-5 sm:p-6">
              {previewMode === 'board' && (
                <div>
                  {/* Board Controls Bar */}
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/30 bg-cyan-500/10 px-2.5 py-1 font-mono text-[11px] font-semibold text-cyan-200">
                        <Columns3 className="h-3.5 w-3.5" aria-hidden="true" />
                        Board View
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 py-1 font-mono text-[11px] text-zinc-400">
                        <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                        List · Projects · Task Queue
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 font-mono text-[11px]">
                      <span className="text-zinc-500">Done filter:</span>
                      {(['24h', '7d', 'All'] as const).map((tf) => (
                        <button
                          key={tf}
                          type="button"
                          onClick={() => setTimeframe(tf)}
                          className={`rounded-md border px-2 py-0.5 transition-colors ${
                            timeframe === tf
                              ? 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200'
                              : 'border-white/[0.08] bg-white/[0.02] text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {tf}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 4 Universal Kanban Columns */}
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-4">
                    {KANBAN_COLUMNS.map((col) => (
                      <div
                        key={col.id}
                        className="flex flex-col rounded-2xl border border-white/[0.08] bg-[#0b1121] p-3.5"
                      >
                        <div className="mb-3 flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <span className={`h-2 w-2 rounded-full ${col.dotColor}`} />
                            <span className="text-xs font-semibold text-zinc-100">{col.label}</span>
                          </div>
                          <span className="rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                            {col.count}
                          </span>
                        </div>

                        <div className="space-y-2.5">
                          {col.cards.map((card) => (
                            <div
                              key={card.id}
                              className="rounded-xl border border-white/[0.07] bg-[#070c18] p-3 transition-colors hover:border-cyan-400/25"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-[10px] font-semibold text-cyan-300">
                                  {card.project}
                                </span>
                                <span
                                  className={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${card.accent}`}
                                >
                                  {card.meta}
                                </span>
                              </div>
                              <p className="mt-1.5 text-xs font-medium leading-snug text-zinc-100">
                                {card.title}
                              </p>
                              <div className="mt-2.5 flex items-center justify-between gap-2 font-mono text-[10px] text-zinc-500">
                                <span className="inline-flex items-center gap-1 truncate">
                                  <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  <span className="truncate">{card.branch}</span>
                                </span>
                                {card.pr && (
                                  <span className="inline-flex shrink-0 items-center gap-1 text-cyan-300">
                                    <GitPullRequest className="h-3 w-3" aria-hidden="true" />
                                    {card.pr}
                                  </span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {previewMode === 'simple' && (
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                  {/* Desktop Simple Mode Bar + Clean Single-Thread Chat */}
                  <div className="space-y-4 lg:col-span-8">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-[#0c1326] px-3.5 py-2.5">
                      <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-3 py-1 font-mono text-[11px] font-semibold text-cyan-200">
                        <span className="h-2 w-2 rounded-full bg-emerald-400" />
                        Workspace Captain
                        <Plus className="h-3 w-3 text-cyan-300" aria-hidden="true" />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                        {['Chat', 'Mission Control', 'Inbox (2)', 'PRs', 'Issues'].map(
                          (navItem, idx) => (
                            <span
                              key={navItem}
                              className={`rounded-lg px-2.5 py-1 ${
                                idx === 0
                                  ? 'bg-white/[0.1] font-semibold text-white'
                                  : 'text-zinc-400'
                              }`}
                            >
                              {navItem}
                            </span>
                          )
                        )}
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-5">
                      <div className="flex items-center gap-2 font-mono text-[11px] text-cyan-300">
                        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                        Single-Thread Captain Workspace
                      </div>
                      <p className="mt-2 text-sm leading-relaxed text-zinc-200">
                        Zero sidebar clutter. One clean thread for goals, inline Milestone
                        acknowledgments, and slide-over panels for Inbox, PRs, and Mission Control.
                      </p>
                      <div className="mt-4 flex flex-wrap gap-2">
                        <span className="rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 font-mono text-[11px] text-zinc-300">
                          Compact thread switcher + unread dots
                        </span>
                        <span className="rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 font-mono text-[11px] text-zinc-300">
                          3-step skippable First-Run Wizard
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Mobile 2-Row Nav Highlight */}
                  <div className="rounded-2xl border border-cyan-400/20 bg-[#0b1121] p-4 lg:col-span-4">
                    <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-cyan-300">
                      <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                      Clean 2-Row Mobile Nav
                    </div>
                    <div className="mt-3 space-y-2 rounded-xl border border-white/[0.08] bg-[#060a14] p-3 font-mono text-[10.5px]">
                      <div className="flex items-center justify-between border-b border-white/[0.07] pb-2 text-zinc-200">
                        <span>Workspace Captain</span>
                        <span className="rounded-full bg-cyan-500/20 px-2 py-0.5 text-[9.5px] text-cyan-200">
                          Simple
                        </span>
                      </div>
                      <div className="grid grid-cols-5 gap-1 pt-1 text-center text-[9.5px] text-zinc-400">
                        <span className="rounded bg-white/[0.08] py-1 text-white">Chat</span>
                        <span className="py-1">Board</span>
                        <span className="py-1">Inbox</span>
                        <span className="py-1">PRs</span>
                        <span className="py-1">Issues</span>
                      </div>
                    </div>
                    <p className="mt-3 text-xs leading-relaxed text-zinc-400">
                      Zero overlap on 390px screens. Switch between Simple and Advanced Mode right
                      from the mobile header.
                    </p>
                  </div>
                </div>
              )}

              {previewMode === 'advanced' && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  {/* Dedicated CAPTAINS Sidebar */}
                  <div className="rounded-2xl border border-violet-400/25 bg-[#0b1121] p-4 lg:col-span-4">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-violet-300">
                        CAPTAINS
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] text-violet-200">
                        <Plus className="h-3 w-3" aria-hidden="true" />
                        Scope Picker
                      </span>
                    </div>
                    <div className="mt-3 space-y-2 font-mono text-[11px]">
                      <div className="rounded-xl border border-cyan-400/30 bg-cyan-500/10 px-3 py-2 text-cyan-100">
                        <div>Workspace Captain</div>
                        <div className="mt-1 pl-3 text-[10px] text-cyan-300/80">
                          |- feat/zero-token-wakeups (Ready)
                        </div>
                        <div className="pl-3 text-[10px] text-zinc-400">
                          |- feat/mission-control-board (3/4)
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-zinc-300">
                        helix-core Captain · Per-repo
                      </div>
                      <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-zinc-300">
                        helix-web Captain · Per-repo
                      </div>
                    </div>
                  </div>

                  {/* Full Power Multi-Project Surface */}
                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:col-span-8">
                    <div className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-4">
                      <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-cyan-300">
                        <FolderTree className="h-4 w-4" aria-hidden="true" />
                        Multi-Project File Browser
                      </div>
                      <p className="mt-2 text-xs leading-relaxed text-zinc-400">
                        Browse files across every registered repository, inspect git Changes diffs,
                        and tile up to 4 concurrent panes side by side.
                      </p>
                    </div>
                    <div className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-4">
                      <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-emerald-300">
                        <Terminal className="h-4 w-4" aria-hidden="true" />
                        PTY Terminal &amp; Git Tools
                      </div>
                      <p className="mt-2 text-xs leading-relaxed text-zinc-400">
                        Multi-tab xterm.js terminal with 256 KB reconnect scrollback, inline git
                        worktree badges, and one-click PR creation for GitHub, GitLab, and Azure
                        DevOps.
                      </p>
                    </div>
                    <div className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-4 sm:col-span-2">
                      <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-amber-300">
                        <Inbox className="h-4 w-4" aria-hidden="true" />
                        Instant Mode Sync via SQLite
                      </div>
                      <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                        Switching between Simple and Advanced Mode preserves every active session,
                        Captain thread, and workstream state across desktop, web, and mobile.
                      </p>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Bottom Doc Links */}
          <div className="mt-7 flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-4">
              <a
                href={withBase('docs/mission-control-board/')}
                onClick={(e) => handleNav(e, '/docs/mission-control-board/')}
                className="group inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 transition-transform duration-150 hover:scale-[1.02]"
              >
                Mission Control Board Guide
                <ArrowRight
                  className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </a>
              <a
                href={withBase('docs/captains-and-simple-mode/')}
                onClick={(e) => handleNav(e, '/docs/captains-and-simple-mode/')}
                className="inline-flex items-center gap-1.5 text-sm font-medium text-zinc-300 transition-colors hover:text-cyan-300"
              >
                Simple &amp; Advanced Mode Docs
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>
            <span className="font-mono text-[11px] text-zinc-500">
              Queued -&gt; In Progress -&gt; Ready -&gt; Done
            </span>
          </div>
        </ScrollReveal>
      </div>
    </section>
  );
}
