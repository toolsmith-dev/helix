import { useState } from 'react';
import {
  ArrowRight,
  Bell,
  CheckCircle2,
  Clock,
  Cpu,
  GitBranch,
  GitPullRequest,
  Inbox,
  Layers,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

interface CaptainCommandSectionProps {
  onNavigate?: (path: string) => void;
}

type CaptainPreviewTab = 'workspace' | 'wakeups';

const CAPTAIN_HIGHLIGHTS = [
  {
    icon: Layers,
    title: 'Single-Thread Autonomy',
    text: 'Talk in one clean Captain chat. Helix spawns parallel workstreams in isolated git worktrees, runs multi-agent Teamwork, opens PRs, and only pings you for milestones or decisions.',
  },
  {
    icon: GitBranch,
    title: 'Workspace -> Project Chain',
    text: 'Workspace Captains span every repo and delegate repo-scoped work downward to dedicated Project Captains that keep deep per-project context.',
  },
  {
    icon: Zap,
    title: 'Zero-Token Conditional Wakeups',
    text: 'Local pre-checks poll CI or PR state at 0 LLM token cost and only wake the model on exit 0, exit != 0, or output changed. Persisted in SQLite across restarts.',
  },
  {
    icon: Inbox,
    title: 'Inline Acknowledge & Unified Inbox',
    text: 'Acknowledge Milestone and Alert cards right inside Captain chat, synced via SQLite with your cross-device Unified Inbox with full Markdown rendering.',
  },
] as const;

const WORKSTREAMS = [
  {
    id: 'ws-1',
    project: 'helix-core',
    title: 'Add conditional wakeup pre-check runner',
    branch: 'feat/zero-token-wakeups',
    status: 'Ready',
    statusColor: 'text-emerald-300 border-emerald-400/30 bg-emerald-500/10',
    badge: 'PR #418',
  },
  {
    id: 'ws-2',
    project: 'helix-web',
    title: 'Build Mission Control Kanban board view',
    branch: 'feat/mission-control-board',
    status: 'Teamwork 3/4',
    statusColor: 'text-cyan-300 border-cyan-400/30 bg-cyan-500/10',
    badge: 'Running',
  },
  {
    id: 'ws-3',
    project: 'helix-mobile',
    title: 'Sync Unified Inbox dismissals via SQLite',
    branch: 'feat/inbox-sync',
    status: 'Queued · waiting for resources',
    statusColor: 'text-amber-300 border-amber-400/30 bg-amber-500/10',
    badge: 'RAM guard',
  },
] as const;

const WAKEUPS = [
  {
    id: 'wk-1',
    label: 'CI Checks · PR #418',
    command: 'gh pr checks 418 --required',
    wakeOn: 'exit 0',
    interval: 'Every 30s',
    checksRun: '14 local checks',
    tokensUsed: '0 LLM tokens',
    nextIn: '18s',
  },
  {
    id: 'wk-2',
    label: 'Review Comments · helix-web',
    command: 'gh pr view 419 --json reviews --jq ".reviews | length"',
    wakeOn: 'output changed',
    interval: 'Every 60s',
    checksRun: '7 local checks',
    tokensUsed: '0 LLM tokens',
    nextIn: '42s',
  },
] as const;

export function CaptainCommandSection({ onNavigate }: CaptainCommandSectionProps) {
  const [activeTab, setActiveTab] = useState<CaptainPreviewTab>('workspace');
  const [milestoneAcked, setMilestoneAcked] = useState(false);

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  return (
    <section
      id="captains"
      className="relative overflow-hidden border-b border-white/[0.06] bg-[#070a13] py-24 sm:py-32"
    >
      <div
        className="pointer-events-none absolute -top-24 left-1/2 h-[420px] w-[760px] -translate-x-1/2 rounded-full bg-cyan-500/[0.08] blur-[130px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 items-start gap-12 lg:grid-cols-12 lg:gap-10">
          {/* Left Editorial Column */}
          <div className="lg:col-span-5">
            <ScrollReveal>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                Pillar 01 · Workspace &amp; Project Captains
              </p>
              <h2 className="font-display mt-3 text-3xl font-extrabold leading-[1.06] tracking-[-0.035em] text-white sm:text-5xl">
                <span className="block">One clean chat.</span>
                <span className="mt-1 -mb-[0.16em] block bg-gradient-to-r from-cyan-300 via-sky-200 to-violet-300 bg-clip-text pb-[0.16em] leading-[1.12] text-transparent">
                  Autonomous across every repo.
                </span>
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-zinc-400 sm:text-base">
                Give a goal to your <strong className="text-zinc-200">Workspace Captain</strong>. It
                delegates repo-scoped tasks to dedicated{' '}
                <strong className="text-zinc-200">Project Captains</strong>, runs parallel
                workstreams in isolated git worktrees, watches CI with zero-token wakeups, and only
                pings you when a milestone is ready.
              </p>

              <div className="mt-7 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-1">
                {CAPTAIN_HIGHLIGHTS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.title}
                      className="flex gap-3.5 rounded-2xl border border-white/[0.08] bg-[#0b1020]/80 p-4 transition-colors duration-200 hover:border-cyan-400/25"
                    >
                      <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-500/10 text-cyan-300">
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-sm font-semibold text-zinc-100">{item.title}</h3>
                        <p className="mt-1 text-xs leading-relaxed text-zinc-400">{item.text}</p>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="mt-7 flex flex-wrap items-center gap-4">
                <a
                  href={withBase('docs/captains-and-simple-mode/')}
                  onClick={(e) => handleNav(e, '/docs/captains-and-simple-mode/')}
                  className="group inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 transition-transform duration-150 hover:scale-[1.02]"
                >
                  Captains &amp; Wakeups Guide
                  <ArrowRight
                    className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </a>
                <a
                  href={withBase('docs/resources-and-worktrees/')}
                  onClick={(e) => handleNav(e, '/docs/resources-and-worktrees/')}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-300 transition-colors hover:text-cyan-300 sm:text-sm"
                >
                  <Cpu className="h-4 w-4 text-cyan-400" aria-hidden="true" />
                  Resource Guards &amp; Worktrees
                </a>
              </div>
            </ScrollReveal>
          </div>

          {/* Right Interactive Captain Command Mockup */}
          <div className="lg:col-span-7">
            <ScrollReveal delayMs={80}>
              <div className="overflow-hidden rounded-3xl border border-cyan-400/25 bg-[#080d1a] shadow-[0_32px_90px_-24px_rgba(0,0,0,0.9),0_0_50px_rgba(0,217,255,0.1)]">
                {/* Mockup Window Chrome */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0c1224] px-4 py-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex items-center gap-1.5" aria-hidden="true">
                      <span className="h-2.5 w-2.5 rounded-full bg-rose-400/60" />
                      <span className="h-2.5 w-2.5 rounded-full bg-amber-400/60" />
                      <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/60" />
                    </div>
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-cyan-200">
                      <Sparkles className="h-3 w-3 text-cyan-300" aria-hidden="true" />
                      Workspace Captain
                    </span>
                    <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">
                      3 repos · 3-layer memory
                    </span>
                  </div>

                  {/* Interactive View Tabs */}
                  <div
                    role="tablist"
                    aria-label="Captain preview tabs"
                    className="inline-flex rounded-lg border border-white/[0.09] bg-[#050811] p-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'workspace'}
                      onClick={() => setActiveTab('workspace')}
                      className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                        activeTab === 'workspace'
                          ? 'bg-cyan-500/20 text-cyan-200'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      Chain &amp; Workstreams
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'wakeups'}
                      onClick={() => setActiveTab('wakeups')}
                      className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                        activeTab === 'wakeups'
                          ? 'bg-cyan-500/20 text-cyan-200'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      Conditional Wakeups (2)
                    </button>
                  </div>
                </div>

                {/* Live Content Surface */}
                <div className="p-5 sm:p-6">
                  {activeTab === 'workspace' ? (
                    <div className="space-y-4">
                      {/* Chain of Command Diagram Pill */}
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-[#0c1326] px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                          <span className="rounded-md border border-cyan-400/35 bg-cyan-500/15 px-2 py-0.5 font-semibold text-cyan-200">
                            Workspace Captain
                          </span>
                          <span className="text-zinc-500">-&gt;</span>
                          <span className="rounded-md border border-violet-400/30 bg-violet-500/10 px-2 py-0.5 text-violet-200">
                            helix-core Captain
                          </span>
                          <span className="rounded-md border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-200">
                            helix-web Captain
                          </span>
                        </div>
                        <span className="font-mono text-[10px] text-zinc-400">
                          captain_delegate_to_project
                        </span>
                      </div>

                      {/* Inline Milestone Card with Live Acknowledge Button */}
                      <div className="rounded-2xl border border-emerald-400/30 bg-emerald-500/[0.06] p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="inline-flex items-center gap-2">
                            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-400/35 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                              <Bell className="h-3 w-3" aria-hidden="true" />
                              Milestone
                            </span>
                            <span className="font-mono text-[11px] text-zinc-400">
                              Synced with Unified Inbox
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setMilestoneAcked((prev) => !prev)}
                            aria-pressed={milestoneAcked}
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold transition-all duration-150 ${
                              milestoneAcked
                                ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                                : 'border-white/[0.16] bg-white/[0.06] text-white hover:border-emerald-400/50 hover:bg-emerald-500/15'
                            }`}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {milestoneAcked ? 'Acknowledged' : 'Acknowledge'}
                          </button>
                        </div>

                        <p className="mt-2.5 text-sm font-medium text-zinc-100">
                          PR #418 is green and ready for review on{' '}
                          <code className="rounded bg-black/40 px-1.5 py-0.5 font-mono text-xs text-cyan-300">
                            feat/zero-token-wakeups
                          </code>
                        </p>
                        <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                          All 48 Rust workspace tests and frontend typechecks passed. Merged
                          worktrees will auto-clean after landing while preserving full session
                          history.
                        </p>
                      </div>

                      {/* Active Workstreams Drawer Preview */}
                      <div className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-4">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-zinc-300">
                            Active Workstreams (3)
                          </span>
                          <span className="font-mono text-[10.5px] text-zinc-500">
                            CPU 34% · RAM 58% · Cap 3 local
                          </span>
                        </div>

                        <div className="mt-3 space-y-2.5">
                          {WORKSTREAMS.map((ws) => (
                            <div
                              key={ws.id}
                              className="flex flex-col justify-between gap-2 rounded-xl border border-white/[0.07] bg-[#070c18] p-3 sm:flex-row sm:items-center"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono text-[10.5px] font-semibold text-cyan-300">
                                    {ws.project}
                                  </span>
                                  <span className="truncate text-xs font-medium text-zinc-100">
                                    {ws.title}
                                  </span>
                                </div>
                                <div className="mt-1 flex items-center gap-2 font-mono text-[10.5px] text-zinc-500">
                                  <GitBranch className="h-3 w-3 text-zinc-500" aria-hidden="true" />
                                  <span className="truncate">{ws.branch}</span>
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-2">
                                <span
                                  className={`rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${ws.statusColor}`}
                                >
                                  {ws.status}
                                </span>
                                <span className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 font-mono text-[10px] text-zinc-300">
                                  <GitPullRequest className="h-3 w-3 text-cyan-400" aria-hidden="true" />
                                  {ws.badge}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {/* Zero-Token Conditional Wakeups Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-cyan-400/25 bg-cyan-500/[0.07] p-4">
                        <div className="flex items-center gap-2.5">
                          <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-cyan-400/35 bg-cyan-500/15 text-cyan-300">
                            <Clock className="h-4 w-4" aria-hidden="true" />
                          </div>
                          <div>
                            <div className="text-sm font-semibold text-white">
                              Helix-Native Conditional Wakeups
                            </div>
                            <div className="font-mono text-[11px] text-cyan-200/80">
                              SQLite-persisted · Survives app &amp; server restarts
                            </div>
                          </div>
                        </div>
                        <span className="rounded-full border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-1 font-mono text-[11px] font-semibold text-emerald-300">
                          0 LLM tokens while polling
                        </span>
                      </div>

                      {/* Live Wakeup Cards */}
                      <div className="space-y-3">
                        {WAKEUPS.map((wk) => (
                          <div
                            key={wk.id}
                            className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-4"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-sm font-semibold text-zinc-100">
                                {wk.label}
                              </span>
                              <div className="flex items-center gap-2 font-mono text-[10.5px]">
                                <span className="rounded-md border border-violet-400/30 bg-violet-500/10 px-2 py-0.5 text-violet-200">
                                  wakeOn: {wk.wakeOn}
                                </span>
                                <span className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-cyan-300">
                                  Next in {wk.nextIn}
                                </span>
                              </div>
                            </div>

                            <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-white/[0.06] bg-[#050811] px-3 py-2 font-mono text-[11.5px] text-zinc-300">
                              <Terminal className="h-3.5 w-3.5 shrink-0 text-cyan-400" aria-hidden="true" />
                              <code className="truncate">{wk.command}</code>
                            </div>

                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-zinc-400">
                              <span>
                                {wk.interval} · {wk.checksRun}
                              </span>
                              <span className="inline-flex items-center gap-1 text-emerald-300">
                                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                                {wk.tokensUsed}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="rounded-xl border border-white/[0.07] bg-[#0b1121]/70 px-4 py-3 font-mono text-[11px] text-zinc-400">
                        MCP tools:{' '}
                        <code className="text-cyan-300">captain_schedule_wakeup</code> ·{' '}
                        <code className="text-cyan-300">captain_list_wakeups</code> ·{' '}
                        <code className="text-cyan-300">captain_cancel_wakeup</code>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </ScrollReveal>
          </div>
        </div>
      </div>
    </section>
  );
}
