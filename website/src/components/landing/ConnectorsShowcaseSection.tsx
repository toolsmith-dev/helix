import { useState } from 'react';
import {
  ArrowRight,
  Check,
  KeyRound,
  MessageCircle,
  Send,
  Shield,
  Sliders,
  Terminal,
  X,
} from 'lucide-react';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

interface ConnectorsShowcaseSectionProps {
  onNavigate?: (path: string) => void;
}

type ApprovalState = 'pending' | 'approved' | 'denied';

const CONNECTOR_FEATURES = [
  {
    icon: MessageCircle,
    title: 'Chat with Captains Anywhere',
    text: 'Message your Workspace or Project Captain straight from Telegram to kick off workstreams, check progress, and receive Milestone updates.',
  },
  {
    icon: KeyRound,
    title: 'Zero-Webhook Pairing (/pair)',
    text: 'Uses long-polling against the Telegram Bot API with no public webhook required. Generate a pairing code in Settings -> Connectors and send /pair <code>.',
  },
  {
    icon: Sliders,
    title: '3 Execution Modes',
    text: 'Route incoming Telegram messages to Captain (default, workspace or project-scoped), Direct Session, or the unattended Task Queue.',
  },
  {
    icon: Shield,
    title: 'Interactive Cross-Device Approvals',
    text: 'Choose Interactive, Safe (Read-only Auto), Allow All, or Deny All. Interactive prompts appear in both Telegram and Helix UI, and the first response wins.',
  },
] as const;

const SLASH_COMMAND_DEMOS: Record<string, { label: string; reply: string }> = {
  '/status': {
    label: '/status',
    reply:
      'Workspace Captain · 2 running workstreams · 1 PR ready (#418) · 2 zero-token wakeups active.',
  },
  '/tasks': {
    label: '/tasks',
    reply:
      'In Progress: feat/simple-mobile (Teamwork 2/4), feat/tg-commands · Ready: PR #418 (Needs You).',
  },
  '/mode': {
    label: '/mode',
    reply: 'Execution mode: Captain (Workspace-wide). Switch anytime between Captain, Direct, or Task Queue.',
  },
  '/model': {
    label: '/model',
    reply: 'Active model: Claude Opus 4.6 (High). Tap an inline picker button to switch models live.',
  },
};

export function ConnectorsShowcaseSection({ onNavigate }: ConnectorsShowcaseSectionProps) {
  const [approval, setApproval] = useState<ApprovalState>('pending');
  const [activeSlash, setActiveSlash] = useState<string>('/status');

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  return (
    <section
      id="connectors"
      className="relative overflow-hidden border-b border-white/[0.06] bg-[#070a13] py-24 sm:py-32"
    >
      <div
        className="pointer-events-none absolute -left-24 bottom-0 h-[420px] w-[420px] rounded-full bg-sky-500/[0.09] blur-[130px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-12 lg:gap-10">
          {/* Left Copy Column */}
          <div className="lg:col-span-6">
            <ScrollReveal>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                Pillar 03 · Telegram &amp; Messaging Connectors
              </p>
              <h2 className="font-display mt-3 text-3xl font-extrabold leading-[1.06] tracking-[-0.035em] text-white sm:text-5xl">
                <span className="block">Text your Captain</span>
                <span className="mt-1 -mb-[0.16em] block bg-gradient-to-r from-sky-300 via-cyan-200 to-emerald-300 bg-clip-text pb-[0.16em] leading-[1.12] text-transparent">
                  from Telegram anywhere.
                </span>
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-zinc-400 sm:text-base">
                Stay in command without opening your laptop. Connect a Telegram bot under{' '}
                <strong className="text-zinc-200">Settings -&gt; Connectors</strong> to delegate
                tasks, approve tool actions, switch models or projects, and get milestone updates
                right in your pocket.
              </p>

              <div className="mt-7 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                {CONNECTOR_FEATURES.map((item) => {
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.title}
                      className="rounded-2xl border border-white/[0.08] bg-[#0b1020]/85 p-4 transition-colors duration-200 hover:border-sky-400/30"
                    >
                      <div className="mb-2.5 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-sky-400/25 bg-sky-500/10 text-sky-300">
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <h3 className="text-sm font-semibold text-zinc-100">{item.title}</h3>
                      <p className="mt-1 text-xs leading-relaxed text-zinc-400">{item.text}</p>
                    </div>
                  );
                })}
              </div>

              <div className="mt-7 flex flex-wrap items-center gap-4">
                <a
                  href={withBase('docs/messaging-connectors-telegram/')}
                  onClick={(e) => handleNav(e, '/docs/messaging-connectors-telegram/')}
                  className="group inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 transition-transform duration-150 hover:scale-[1.02]"
                >
                  Telegram &amp; Connectors Guide
                  <ArrowRight
                    className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </a>
                <span className="font-mono text-xs text-zinc-400">
                  20 registered slash commands · User &amp; Admin roles
                </span>
              </div>
            </ScrollReveal>
          </div>

          {/* Right Interactive Telegram Connector Preview */}
          <div className="lg:col-span-6">
            <ScrollReveal delayMs={80}>
              <div className="overflow-hidden rounded-3xl border border-sky-400/25 bg-[#080d1a] shadow-[0_32px_90px_-24px_rgba(0,0,0,0.9),0_0_50px_rgba(56,189,248,0.12)]">
                {/* Telegram Chat Header */}
                <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#0c1428] px-4 py-3">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-8 w-8 items-center justify-center rounded-full bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/35">
                      <Send className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div>
                      <div className="text-sm font-semibold text-white">Helix Captain Bot</div>
                      <div className="font-mono text-[10.5px] text-emerald-300">
                        Paired · Captain Mode · Long Polling
                      </div>
                    </div>
                  </div>
                  <span className="rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    Admin
                  </span>
                </div>

                {/* Chat Messages */}
                <div className="space-y-3.5 p-5">
                  {/* User message */}
                  <div className="ml-auto max-w-[85%] rounded-2xl rounded-tr-sm border border-sky-400/30 bg-sky-500/15 px-3.5 py-2.5 text-xs leading-relaxed text-sky-50">
                    Ship the rate-limit fix on <code className="font-mono text-cyan-200">helix-core</code>{' '}
                    and ping me once CI is green.
                  </div>

                  {/* Captain Milestone Update */}
                  <div className="max-w-[92%] rounded-2xl rounded-tl-sm border border-white/[0.09] bg-[#0c1326] p-3.5 text-xs leading-relaxed text-zinc-200">
                    <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span className="font-semibold text-emerald-300">MILESTONE · PR #424</span>
                      <span className="text-zinc-500">Conditional wakeup fired</span>
                    </div>
                    <p className="text-zinc-300">
                      Workstream <code className="text-cyan-300">fix/rate-limit</code> passed all
                      tests and opened PR #424. Ready for approval to push the release tag.
                    </p>

                    {/* Interactive Permission Approval Card */}
                    <div className="mt-3 rounded-xl border border-white/[0.08] bg-[#070b16] p-3">
                      <div className="flex items-center justify-between gap-2 font-mono text-[10.5px]">
                        <span className="text-amber-300">Permission Request · Interactive</span>
                        <span className="text-zinc-500">First response wins</span>
                      </div>
                      <div className="mt-1.5 font-mono text-[11px] text-zinc-300">
                        git push origin fix/rate-limit
                      </div>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setApproval('approved')}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                            approval === 'approved'
                              ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-200'
                              : 'border-white/[0.12] bg-white/[0.04] text-zinc-200 hover:border-emerald-400/40 hover:bg-emerald-500/15'
                          }`}
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          {approval === 'approved' ? 'Approved · Synced' : 'Approve'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setApproval('denied')}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                            approval === 'denied'
                              ? 'border-rose-400/50 bg-rose-500/25 text-rose-200'
                              : 'border-white/[0.12] bg-white/[0.04] text-zinc-400 hover:border-rose-400/40 hover:text-rose-200'
                          }`}
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                          {approval === 'denied' ? 'Denied · Synced' : 'Deny'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Interactive Slash Command Preview */}
                  <div className="rounded-2xl border border-white/[0.08] bg-[#0b1121] p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-zinc-400">
                        <Terminal className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                        Try a Bot Command
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {Object.keys(SLASH_COMMAND_DEMOS).map((cmd) => (
                          <button
                            key={cmd}
                            type="button"
                            onClick={() => setActiveSlash(cmd)}
                            className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                              activeSlash === cmd
                                ? 'border-sky-400/45 bg-sky-500/20 text-sky-200'
                                : 'border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:text-zinc-200'
                            }`}
                          >
                            {cmd}
                          </button>
                        ))}
                      </div>
                    </div>
                    <p className="mt-2.5 rounded-xl border border-white/[0.06] bg-[#050811] px-3 py-2 font-mono text-[11px] leading-relaxed text-zinc-300">
                      <span className="text-sky-400">{activeSlash}: </span>
                      {SLASH_COMMAND_DEMOS[activeSlash].reply}
                    </p>
                  </div>
                </div>
              </div>
            </ScrollReveal>
          </div>
        </div>
      </div>
    </section>
  );
}
