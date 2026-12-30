import { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Cpu,
  Gauge,
  Radio,
  Sparkles,
  Zap,
} from 'lucide-react';
import { ACP_AGENT_CATALOG, type AcpAgentProfile } from '../../lib/landing';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

interface AgentPresetShowcaseProps {
  onNavigate?: (path: string) => void;
}

const EFFORT_LEVELS = ['Low', 'Medium', 'High', 'XHigh'] as const;
const HANDOFF_MODES = ['Recent turns', 'Compacted summary', 'Full transcript'] as const;
const SIMULATOR_AGENTS = ACP_AGENT_CATALOG.slice(0, 6);

const EFFORT_DESCRIPTIONS: Record<(typeof EFFORT_LEVELS)[number], string> = {
  Low: 'Quick pass',
  Medium: 'Balanced',
  High: 'Deep reasoning',
  XHigh: 'Exhaustive audit',
};

const HANDOFF_SUMMARIES: Record<(typeof HANDOFF_MODES)[number], string> = {
  'Recent turns': 'Carried over the last 6 turns and current diff',
  'Compacted summary': 'Carried over a compacted summary of the plan and 3 edited files',
  'Full transcript': 'Loaded the full conversation transcript and tool history',
};

const AGENT_PREVIEW_REPLIES: Record<
  string,
  { reply: string; badges: [string, string] }
> = {
  'claude-code': {
    reply:
      'Picked up right where we left off. I will refine the backoff state machine in webhookClient.ts so 429 Retry-After headers override jittered delays cleanly.',
    badges: ['src/webhookClient.ts', 'Architecture check'],
  },
  codex: {
    reply:
      'Got the context. Implementing the Retry-After parser for both delta-seconds and HTTP dates, then running the retry test suite until every edge case passes.',
    badges: ['src/retry.ts', '12 tests passing'],
  },
  antigravity: {
    reply:
      'Continuing from the current diff. Wiring retry telemetry into the workspace status bar and verifying the webhook replay flow end to end.',
    badges: ['src/webhookClient.ts', 'End-to-end verified'],
  },
  'gemini-cli': {
    reply:
      'Scanned the rest of the repo for sibling HTTP callers. Found 2 other clients that can share the same Retry-After helper so rate limiting stays consistent.',
    badges: ['3 callers unified', 'Full-repo scan'],
  },
  'devin-cloud': {
    reply:
      'Continuing in the cloud workspace with the same branch state. Preparing a clean commit with backoff metrics and a ready-to-review PR summary.',
    badges: ['Cloud workspace', 'PR draft ready'],
  },
  opencode: {
    reply:
      'Context synced. Adding configurable max-retry caps and structured fallback logs while keeping all public client signatures untouched.',
    badges: ['Zero breaking changes', 'Diff ready'],
  },
};

export function AgentPresetShowcase({ onNavigate }: AgentPresetShowcaseProps) {
  const [selectedAgent, setSelectedAgent] = useState<AcpAgentProfile>(SIMULATOR_AGENTS[0]);
  const [effort, setEffort] = useState<(typeof EFFORT_LEVELS)[number]>(
    SIMULATOR_AGENTS[0].sampleEffort
  );
  const [handoff, setHandoff] = useState<(typeof HANDOFF_MODES)[number]>('Compacted summary');
  const [switchCount, setSwitchCount] = useState(1);

  const handleSelectSimAgent = (agent: AcpAgentProfile) => {
    setSelectedAgent(agent);
    setEffort(agent.sampleEffort);
    setSwitchCount((c) => c + 1);
  };

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  return (
    <section
      id="agents"
      className="relative overflow-hidden border-b border-white/[0.06] bg-[#070a13] py-24 sm:py-32"
    >
      {/* Subtle diagonal ambient sheen */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/35 to-transparent"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -left-40 top-24 h-96 w-96 rounded-full bg-cyan-500/[0.07] blur-[120px]"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -right-40 bottom-24 h-96 w-96 rounded-full bg-violet-500/[0.07] blur-[120px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* Bold Asymmetric Editorial Headline */}
        <ScrollReveal>
          <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
            <div>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                Bring Your Own Agents · Keep Your Subscriptions
              </p>
              <h2 className="font-display mt-4 text-4xl font-extrabold leading-[1.02] tracking-[-0.045em] text-white sm:text-6xl lg:text-[4.5rem]">
                <span className="block">Every ACP agent.</span>
                <span className="mt-1 -mb-[0.16em] block bg-gradient-to-r from-zinc-100 via-cyan-200 to-brand-400 bg-clip-text pb-[0.16em] leading-[1.12] text-transparent sm:pl-14 lg:pl-24">
                  Zero lock-in.
                </span>
              </h2>
            </div>

            <div className="max-w-sm lg:pb-2">
              <p className="text-sm leading-relaxed text-zinc-400 sm:text-[15px]">
                Helix speaks the open <strong className="text-zinc-100">Agent Client Protocol</strong>.
                Use your existing CLI logins, cloud tokens, or local runtimes, auto-detected in one
                click.
              </p>
              <a
                href={withBase('docs/acp-agents/')}
                onClick={(e) => handleNav(e, '/docs/acp-agents/')}
                className="group mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-cyan-300 transition-colors hover:text-cyan-200"
              >
                Explore all 15 presets &amp; 5 transports
                <ArrowRight
                  className="h-4 w-4 transition-transform duration-150 group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </a>
            </div>
          </div>
        </ScrollReveal>

        {/* Tactile Tilted Agent Squircle Showcase Grid */}
        <ScrollReveal delayMs={80}>
          <div className="mt-10 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {ACP_AGENT_CATALOG.map((agent) => {
              const isInSim = selectedAgent.id === agent.id;
              return (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => handleSelectSimAgent(agent)}
                  className="agent-tile group relative flex flex-col items-start rounded-2xl border border-white/[0.08] bg-[#0c101c]/90 p-5 text-left transition-all duration-300 hover:-translate-y-1.5 hover:border-white/[0.2] hover:bg-[#101627]"
                  style={{
                    boxShadow: isInSim
                      ? `0 18px 45px -16px rgba(0,0,0,0.85), 0 0 0 1px ${agent.color}80, 0 0 28px ${agent.color}26`
                      : '0 14px 36px -18px rgba(0,0,0,0.8)',
                  }}
                >
                  {/* Subtle hover ambient gradient */}
                  <div
                    className="pointer-events-none absolute inset-0 rounded-2xl opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                    style={{
                      background: `radial-gradient(240px circle at 24% 20%, ${agent.color}1e, transparent 70%)`,
                    }}
                    aria-hidden="true"
                  />

                  <div className="relative flex w-full items-start">
                    {/* Playful tilted icon squircle that straightens on hover */}
                    <span
                      className="flex h-14 w-14 items-center justify-center rounded-[26%] border border-white/[0.14] bg-[#080c17] shadow-inner transition-transform duration-300 ease-out group-hover:rotate-0 group-hover:scale-105"
                      style={{
                        transform: `rotate(${agent.tiltDeg}deg)`,
                        boxShadow: `0 10px 24px -12px rgba(0,0,0,0.9), inset 0 1px 0 rgba(255,255,255,0.08), 0 0 22px ${agent.color}24`,
                      }}
                    >
                      <img
                        src={withBase(agent.icon)}
                        alt=""
                        width={30}
                        height={30}
                        className={`h-7 w-7 object-contain ${agent.monochrome ? 'invert' : ''}`}
                      />
                    </span>
                  </div>

                  <div className="relative mt-5 w-full">
                    <div className="flex items-center gap-1.5">
                      <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-zinc-100 group-hover:text-white">
                        {agent.name}
                      </h3>
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-zinc-400">
                      {agent.tagline}
                    </p>
                    <code className="mt-3 block truncate rounded-lg border border-white/[0.06] bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-zinc-300">
                      {agent.command}
                    </code>
                  </div>
                </button>
              );
            })}
          </div>
        </ScrollReveal>

        {/* ================================================================ */}
        {/* INTERACTIVE LIVE /MODEL & /EFFORT HOT-SWAP PLAYGROUND            */}
        {/* ================================================================ */}
        <ScrollReveal delayMs={140}>
          <div className="mt-14 overflow-hidden rounded-3xl border border-white/[0.1] bg-gradient-to-b from-[#0d1324] to-[#080c17] p-6 shadow-[0_30px_80px_-24px_rgba(0,0,0,0.85)] sm:p-8">
            <div className="flex flex-col justify-between gap-4 border-b border-white/[0.07] pb-6 lg:flex-row lg:items-center">
              <div>
                <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/25 bg-cyan-500/[0.08] px-3 py-1 font-mono text-[11px] uppercase tracking-[0.14em] text-cyan-300">
                  <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                  Try It Live · Mid-Session Hot-Swap
                </div>
                <h3 className="font-display mt-3 text-2xl font-bold tracking-[-0.025em] text-white sm:text-3xl">
                  Switch <span className="text-cyan-300">/model</span>,{' '}
                  <span className="text-violet-300">/effort</span>, or even the{' '}
                  <span className="text-emerald-300">agent</span> mid-chat.
                </h3>
              </div>

              <div className="inline-flex items-center gap-2.5 self-start rounded-xl border border-white/[0.09] bg-black/45 px-3.5 py-2 text-xs text-zinc-300 lg:self-auto">
                <Radio
                  className="h-3.5 w-3.5 animate-pulse"
                  style={{ color: selectedAgent.color }}
                  aria-hidden="true"
                />
                <span className="font-medium text-zinc-200">Context preserved</span>
                <span
                  className="rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold"
                  style={{
                    color: selectedAgent.color,
                    backgroundColor: `${selectedAgent.color}20`,
                  }}
                >
                  {switchCount > 1 ? `Swapped ×${switchCount}` : 'Instant handoff'}
                </span>
              </div>
            </div>

            <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Left Interactive Controls */}
              <div className="space-y-5 lg:col-span-5">
                <div>
                  <div className="mb-2.5 flex items-center justify-between font-mono text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-cyan-300">
                      <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                      Active Agent &amp; /model
                    </span>
                    <span className="text-[11px] text-zinc-500">Click to hot-swap</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {SIMULATOR_AGENTS.map((agent) => {
                      const active = selectedAgent.id === agent.id;
                      return (
                        <button
                          key={`sim-${agent.id}`}
                          type="button"
                          onClick={() => handleSelectSimAgent(agent)}
                          className="flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all duration-150"
                          style={{
                            borderColor: active ? `${agent.color}cc` : 'rgba(255,255,255,0.08)',
                            backgroundColor: active ? `${agent.color}1c` : 'rgba(255,255,255,0.025)',
                            boxShadow: active ? `0 0 24px ${agent.color}24` : 'none',
                          }}
                        >
                          <img
                            src={withBase(agent.icon)}
                            alt=""
                            width={18}
                            height={18}
                            className={`h-4 w-4 shrink-0 object-contain ${
                              agent.monochrome ? 'invert' : ''
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-zinc-100">
                              {agent.shortName}
                            </div>
                            <div
                              className="truncate font-mono text-[10px]"
                              style={{ color: active ? agent.color : '#71717a' }}
                            >
                              {agent.sampleModel}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-2.5 flex items-center justify-between font-mono text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-violet-300">
                      <Gauge className="h-3.5 w-3.5" aria-hidden="true" />
                      /effort Level
                    </span>
                    <span className="text-[11px] uppercase" style={{ color: selectedAgent.color }}>
                      {effort}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    {EFFORT_LEVELS.map((level) => {
                      const active = effort === level;
                      return (
                        <button
                          key={level}
                          type="button"
                          onClick={() => {
                            setEffort(level);
                            setSwitchCount((c) => c + 1);
                          }}
                          className="rounded-lg border py-2 font-mono text-xs font-semibold transition-all duration-150"
                          style={{
                            borderColor: active
                              ? selectedAgent.color
                              : 'rgba(255,255,255,0.09)',
                            backgroundColor: active
                              ? selectedAgent.color
                              : 'rgba(255,255,255,0.03)',
                            color: active ? '#050811' : '#a1a1aa',
                            boxShadow: active ? `0 0 20px ${selectedAgent.color}55` : 'none',
                          }}
                        >
                          {level}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-2 font-mono text-xs text-zinc-400">
                    Context Handoff Strategy
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {HANDOFF_MODES.map((mode) => {
                      const active = handoff === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setHandoff(mode)}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            active
                              ? 'border-white/25 bg-white/[0.1] text-white'
                              : 'border-white/[0.07] bg-white/[0.02] text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {mode}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Right Live Mini Chat Handoff Preview */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/[0.09] bg-[#060912] p-5 lg:col-span-7">
                <div className="flex items-center justify-between border-b border-white/[0.07] pb-3.5">
                  <div className="flex items-center gap-2.5">
                    <span
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.12] bg-[#0d1324]"
                      style={{ boxShadow: `0 0 18px ${selectedAgent.color}30` }}
                    >
                      <img
                        src={withBase(selectedAgent.icon)}
                        alt=""
                        width={16}
                        height={16}
                        className={`h-4 w-4 object-contain ${
                          selectedAgent.monochrome ? 'invert' : ''
                        }`}
                      />
                    </span>
                    <div>
                      <div className="text-xs font-semibold text-zinc-100">
                        acme-payments / feat/retry-after
                      </div>
                      <div className="font-mono text-[10.5px] text-zinc-400">
                        {selectedAgent.name} · {selectedAgent.sampleModel} · {effort} effort
                      </div>
                    </div>
                  </div>

                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    ACTIVE
                  </span>
                </div>

                {/* Live Chat Conversation + Inline Agent Handoff */}
                <div className="my-4 space-y-3.5">
                  {/* User Prompt Bubble */}
                  <div className="ml-auto max-w-[92%] rounded-2xl rounded-tr-sm border border-white/[0.09] bg-white/[0.05] px-3.5 py-2.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      You
                    </div>
                    <p className="mt-0.5 text-xs leading-relaxed text-zinc-200">
                      Add exponential backoff and Retry-After handling to the webhook client, then
                      cover edge cases with tests.
                    </p>
                  </div>

                  {/* Inline Handoff Pill */}
                  <div className="flex items-center gap-3">
                    <div className="h-px flex-1 bg-gradient-to-r from-transparent via-white/15 to-transparent" />
                    <span
                      className="rounded-full border px-3 py-1 font-mono text-[10.5px]"
                      style={{
                        borderColor: `${selectedAgent.color}55`,
                        backgroundColor: `${selectedAgent.color}14`,
                        color: selectedAgent.color,
                      }}
                    >
                      Switched to {selectedAgent.name} · {handoff}
                    </span>
                    <div className="h-px flex-1 bg-gradient-to-r from-transparent via-white/15 to-transparent" />
                  </div>

                  {/* Active Agent Reply Bubble */}
                  {(() => {
                    const preview =
                      AGENT_PREVIEW_REPLIES[selectedAgent.id] ??
                      AGENT_PREVIEW_REPLIES['claude-code'];
                    return (
                      <div
                        className="rounded-2xl rounded-tl-sm border bg-white/[0.025] p-4 transition-colors duration-200"
                        style={{ borderColor: `${selectedAgent.color}38` }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <img
                              src={withBase(selectedAgent.icon)}
                              alt=""
                              width={15}
                              height={15}
                              className={`h-3.5 w-3.5 object-contain ${
                                selectedAgent.monochrome ? 'invert' : ''
                              }`}
                            />
                            <span className="text-xs font-semibold text-zinc-100">
                              {selectedAgent.name}
                            </span>
                            <span className="text-[11px] text-zinc-500">
                              {selectedAgent.sampleModel}
                            </span>
                          </div>
                          <span
                            className="rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold"
                            style={{
                              color: selectedAgent.color,
                              backgroundColor: `${selectedAgent.color}1c`,
                            }}
                          >
                            {effort} · {EFFORT_DESCRIPTIONS[effort]}
                          </span>
                        </div>

                        <p className="mt-2 text-[11px] font-medium text-cyan-300/85">
                          {HANDOFF_SUMMARIES[handoff]}
                        </p>

                        <p className="mt-2 text-xs leading-relaxed text-zinc-200">
                          {preview.reply}
                        </p>

                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          {preview.badges.map((badge) => (
                            <span
                              key={badge}
                              className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-black/35 px-2 py-0.5 font-mono text-[10.5px] text-zinc-300"
                            >
                              <CheckCircle2
                                className="h-3 w-3 text-emerald-400"
                                aria-hidden="true"
                              />
                              {badge}
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* Bottom Status Strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.07] pt-3 text-[11px] text-zinc-400">
                  <span>Zero copy-paste · Same project &amp; git branch</span>
                  <span className="font-medium" style={{ color: selectedAgent.color }}>
                    Session history saved locally
                  </span>
                </div>
              </div>
            </div>
          </div>
        </ScrollReveal>
      </div>
    </section>
  );
}
