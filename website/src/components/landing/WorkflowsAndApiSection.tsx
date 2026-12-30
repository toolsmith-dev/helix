import { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Code2,
  FileCode2,
  GitBranch,
  Layers,
  Lock,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Webhook,
} from 'lucide-react';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

interface WorkflowsAndApiSectionProps {
  onNavigate?: (path: string) => void;
}

type PreviewTab = 'dag' | 'yaml' | 'webhooks';
type GateDecision = 'awaiting' | 'approved' | 'rework';

const WORKFLOW_HIGHLIGHTS = [
  {
    icon: GitBranch,
    accent: 'cyan',
    title: 'Git-Tracked .helix/workflows/',
    text: 'Version helix.workflow/v1 YAML or Markdown pipelines alongside your code. Author in the Visual/YAML Split Editor, fork Built-in Blueprints, or extract any completed run with 1-click Save as Workflow.',
  },
  {
    icon: RefreshCw,
    accent: 'emerald',
    title: 'Shell Checks & Bounded Loops',
    text: 'Pair parallel ACP worktree agents with deterministic shell checks (exit_0, exit_nonzero, output_matches) and bounded Review-Fix loops capped at 1 to 10 passes.',
  },
  {
    icon: ShieldCheck,
    accent: 'amber',
    title: 'Durable Human Approval Gates',
    text: 'Pause runs safely in SQLite with rendered specs, diffs, and screenshots. Approve, Request Changes, or Abort from Desktop, Mobile PWA, Telegram, or HTTP RPC.',
  },
  {
    icon: Webhook,
    accent: 'violet',
    title: 'Signed Webhooks & OpenAPI 3.1',
    text: 'Trigger workflows from GitHub, Linear, Sentry, n8n, or Zapier with HMAC-SHA256 signatures, replay windows, atomic idempotency, JSONPath mapping, and signed outbound events.',
  },
] as const;

const WORKFLOW_YAML_SNIPPET = `apiVersion: helix.workflow/v1
id: feature-ship
name: Feature Ship Pipeline
mode: strict
triggers:
  webhook:
    authMode: hmac_sha256
    replayWindowSeconds: 300
    inputMapping:
      issue: $.issue.number
      goal: $.issue.title
stages:
  - id: spec_gate
    name: Spec Sign-Off
    steps:
      - id: approve_spec
        kind: human_gate
        title: Approve Technical Spec
        previewArtifacts:
          - \${{ steps.draft_spec.outputs.spec_path }}
        actions:
          approve: { label: Approve & Build, next: continue }
          rework:  { label: Revise Spec, routeTo: draft_spec }
  - id: verify
    name: Deterministic Verification
    steps:
      - id: check_suite
        kind: check
        command: cargo test --workspace
        expect: exit_0
        onFail: { routeTo: impl_backend, maxIterations: 3 }`;

const WEBHOOK_CURL_SNIPPET = `POST /api/webhooks/workflows/issue-triage HTTP/1.1
Content-Type: application/json
X-Helix-Signature-256: sha256=9c4e1b8f...a72d
X-Helix-Timestamp: 1767079512
X-Delivery-Id: deliv-issue-42-opened

{
  "action": "opened",
  "issue": {
    "number": 42,
    "title": "Fix flaky checkout",
    "state": "open"
  }
}`;

const ACCENT_ICON_STYLES: Record<'cyan' | 'emerald' | 'amber' | 'violet', string> = {
  cyan: 'border-cyan-400/25 bg-cyan-500/10 text-cyan-300',
  emerald: 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300',
  amber: 'border-amber-400/25 bg-amber-500/10 text-amber-300',
  violet: 'border-violet-400/25 bg-violet-500/10 text-violet-300',
};

export function WorkflowsAndApiSection({ onNavigate }: WorkflowsAndApiSectionProps) {
  const [activeTab, setActiveTab] = useState<PreviewTab>('dag');
  const [gateDecision, setGateDecision] = useState<GateDecision>('awaiting');

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  return (
    <section
      id="workflows"
      className="relative overflow-hidden border-b border-white/[0.06] bg-[#070a13] py-24 sm:py-32"
    >
      <div
        className="pointer-events-none absolute -right-24 top-10 h-[440px] w-[440px] rounded-full bg-violet-500/[0.09] blur-[140px]"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -left-24 bottom-0 h-[380px] w-[380px] rounded-full bg-cyan-500/[0.08] blur-[130px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-12 lg:gap-10">
          {/* Left Copy & Feature Grid */}
          <div className="lg:col-span-6">
            <ScrollReveal>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                Helix Workflows · Human Approval Gates · OpenAPI 3.1
              </p>
              <h2 className="font-display mt-3 text-3xl font-extrabold leading-[1.06] tracking-[-0.035em] text-white sm:text-5xl">
                <span className="block">Declarative YAML workflows,</span>
                <span className="mt-1 -mb-[0.16em] block bg-gradient-to-r from-cyan-300 via-violet-200 to-amber-300 bg-clip-text pb-[0.16em] leading-[1.12] text-transparent">
                  human gates &amp; webhooks.
                </span>
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-zinc-400 sm:text-base">
                Codify your team&apos;s shipping, review, and debugging pipelines in{' '}
                <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[12px] text-cyan-300">
                  .helix/workflows/
                </code>
                . Combine deterministic shell checks, bounded Review-Fix loops, durable Human
                Approval Gates, and signed webhooks backed by a live OpenAPI 3.1 specification.
              </p>

              <div className="mt-7 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                {WORKFLOW_HIGHLIGHTS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.title}
                      className="rounded-2xl border border-white/[0.08] bg-[#0b1020]/85 p-4 transition-colors duration-200 hover:border-cyan-400/30"
                    >
                      <div
                        className={`mb-2.5 inline-flex h-8 w-8 items-center justify-center rounded-lg border ${ACCENT_ICON_STYLES[item.accent]}`}
                      >
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <h3 className="text-sm font-semibold text-zinc-100">{item.title}</h3>
                      <p className="mt-1 text-xs leading-relaxed text-zinc-400">{item.text}</p>
                    </div>
                  );
                })}
              </div>

              {/* Action CTAs */}
              <div className="mt-7 flex flex-wrap items-center gap-2.5">
                <a
                  href={withBase('docs/workflows/')}
                  onClick={(e) => handleNav(e, '/docs/workflows/')}
                  className="inline-flex items-center gap-2 rounded-xl bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-950 shadow-[0_0_24px_rgba(0,217,255,0.16)] transition-all duration-150 hover:bg-white sm:text-sm"
                >
                  <Layers className="h-4 w-4" aria-hidden="true" />
                  Workflows Guide
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
                <a
                  href={withBase('api/')}
                  onClick={(e) => handleNav(e, '/api/')}
                  className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/30 bg-cyan-500/10 px-4 py-2.5 text-xs font-semibold text-cyan-200 transition-all duration-150 hover:border-cyan-300/60 hover:bg-cyan-500/20 sm:text-sm"
                >
                  <FileCode2 className="h-4 w-4" aria-hidden="true" />
                  OpenAPI 3.1 API
                </a>
                <a
                  href={withBase('docs/webhooks-and-api/')}
                  onClick={(e) => handleNav(e, '/docs/webhooks-and-api/')}
                  className="group inline-flex items-center gap-1.5 px-1.5 py-2 text-xs font-medium text-zinc-300 transition-colors hover:text-white sm:text-sm"
                >
                  Webhooks Guide
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </a>
              </div>
            </ScrollReveal>
          </div>

          {/* Right Interactive Pipeline, YAML & Webhooks Showcase */}
          <div className="lg:col-span-6">
            <ScrollReveal delayMs={80}>
              <div className="overflow-hidden rounded-3xl border border-white/[0.1] bg-[#0a0f1d]/95 shadow-[0_30px_80px_-24px_rgba(0,0,0,0.9),0_0_50px_rgba(56,189,248,0.08)]">
                {/* Interactive Tab Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-white/[0.025] px-4 py-3">
                  <div
                    role="tablist"
                    aria-label="Workflow and API preview modes"
                    className="inline-flex items-center gap-1 rounded-xl border border-white/[0.08] bg-[#050811] p-1"
                  >
                    {(
                      [
                        { id: 'dag', label: 'Stage-DAG', icon: ShieldCheck },
                        { id: 'yaml', label: 'YAML', icon: Code2 },
                        { id: 'webhooks', label: 'Webhooks', icon: Webhook },
                      ] as const
                    ).map((tab) => {
                      const TabIcon = tab.icon;
                      const selected = activeTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          onClick={() => setActiveTab(tab.id)}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-all duration-150 ${
                            selected
                              ? 'bg-cyan-500/20 text-cyan-200 shadow-sm'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          <TabIcon className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{tab.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  <span className="font-mono text-[10.5px] text-zinc-400">
                    helix.workflow/v1
                  </span>
                </div>

                {/* Tab 1: Interactive Stage-DAG & Durable Human Approval Gate */}
                {activeTab === 'dag' && (
                  <div className="space-y-4 p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="rounded-md border border-cyan-400/25 bg-cyan-500/10 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-cyan-300">
                          feature-ship
                        </span>
                        <span className="font-mono text-[11px] text-zinc-400">
                          .helix/workflows/feature-ship.yaml
                        </span>
                      </div>
                      <span className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 font-mono text-[10.5px] text-zinc-300">
                        Strict DAG · 6 Stages
                      </span>
                    </div>

                    {/* Mini Stage-DAG Strip */}
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {[
                        { label: '01 Spec', kind: 'Agent', tone: 'emerald', state: 'Done' },
                        {
                          label: '02 Sign-Off',
                          kind: 'Human Gate',
                          tone: gateDecision === 'approved' ? 'emerald' : 'amber',
                          state:
                            gateDecision === 'approved'
                              ? 'Approved'
                              : gateDecision === 'rework'
                                ? 'Rework'
                                : 'Paused',
                        },
                        {
                          label: '03 Build 2x',
                          kind: 'Worktrees',
                          tone: gateDecision === 'approved' ? 'cyan' : 'zinc',
                          state: gateDecision === 'approved' ? 'Running' : 'Queued',
                        },
                        { label: '04 Tests', kind: 'Shell Check', tone: 'zinc', state: 'exit_0' },
                        { label: '05 Review', kind: 'Loop 1/3', tone: 'zinc', state: 'Bounded' },
                        { label: '06 Open PR', kind: 'Agent', tone: 'zinc', state: 'Ship' },
                      ].map((stage) => (
                        <div
                          key={stage.label}
                          className={`rounded-xl border p-2.5 ${
                            stage.tone === 'emerald'
                              ? 'border-emerald-400/30 bg-emerald-500/10'
                              : stage.tone === 'amber'
                                ? 'border-amber-400/35 bg-amber-500/10'
                                : stage.tone === 'cyan'
                                  ? 'border-cyan-400/35 bg-cyan-500/10'
                                  : 'border-white/[0.07] bg-white/[0.02]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[11px] font-semibold text-zinc-100">
                              {stage.label}
                            </span>
                            <span className="font-mono text-[10px] text-zinc-400">
                              {stage.state}
                            </span>
                          </div>
                          <div className="mt-1 font-mono text-[10px] text-zinc-400">
                            {stage.kind}
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Interactive Human Approval Gate Hero Card */}
                    <div className="rounded-2xl border border-amber-400/30 bg-[#0d1222] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-400/30 bg-amber-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-amber-200">
                          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                          Human Approval Gate
                        </span>
                        <span className="font-mono text-[10.5px] text-zinc-400">
                          Synced to Desktop · Mobile PWA · Telegram
                        </span>
                      </div>
                      <h3 className="mt-2.5 text-sm font-semibold text-white">
                        Approve Technical Spec Before Coding
                      </h3>
                      <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                        Preview attached:{' '}
                        <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-cyan-300">
                          spec.md
                        </code>{' '}
                        · Risk:{' '}
                        <strong className="text-emerald-300">low</strong> · Durable SQLite pause
                        survives restarts.
                      </p>

                      <div className="mt-3.5 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setGateDecision('approved')}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                            gateDecision === 'approved'
                              ? 'bg-emerald-400 text-zinc-950'
                              : 'bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30'
                          }`}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          Approve &amp; Build
                        </button>
                        <button
                          type="button"
                          onClick={() => setGateDecision('rework')}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                            gateDecision === 'rework'
                              ? 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                              : 'border-white/[0.12] bg-white/[0.04] text-zinc-200 hover:bg-white/[0.08]'
                          }`}
                        >
                          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                          Revise Spec
                        </button>
                        {gateDecision !== 'awaiting' && (
                          <button
                            type="button"
                            onClick={() => setGateDecision('awaiting')}
                            className="ml-auto font-mono text-[11px] text-zinc-400 hover:text-zinc-200"
                          >
                            Reset preview
                          </button>
                        )}
                      </div>

                      <div className="mt-3 flex items-center justify-between border-t border-white/[0.07] pt-2.5 font-mono text-[10.5px]">
                        <span className="text-zinc-400">
                          {gateDecision === 'approved'
                            ? 'Emitted: workflow.gate.resolved (approve) -> Parallel build resumed'
                            : gateDecision === 'rework'
                              ? 'Emitted: workflow.gate.resolved (rework) -> Routed to draft_spec'
                              : 'Emitted: workflow.gate.awaiting -> Waiting for sign-off'}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Tab 2: YAML Definition Preview */}
                {activeTab === 'yaml' && (
                  <div className="p-5">
                    <div className="flex items-center justify-between pb-2.5 font-mono text-[11px] text-zinc-400">
                      <span className="inline-flex items-center gap-1.5 text-cyan-300">
                        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                        .helix/workflows/feature-ship.yaml
                      </span>
                      <span className="rounded border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-300">
                        Schema Valid
                      </span>
                    </div>
                    <pre className="overflow-x-auto rounded-xl border border-white/[0.08] bg-[#050811] p-4 font-mono text-[11.5px] leading-relaxed text-zinc-200">
                      <code>{WORKFLOW_YAML_SNIPPET}</code>
                    </pre>
                  </div>
                )}

                {/* Tab 3: Signed Webhooks & OpenAPI 3.1 Preview */}
                {activeTab === 'webhooks' && (
                  <div className="space-y-3.5 p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-violet-300">
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                        HMAC-SHA256 + Replay Window + Idempotency
                      </span>
                      <span className="rounded border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                        HTTP 202 Accepted
                      </span>
                    </div>
                    <pre className="overflow-x-auto rounded-xl border border-white/[0.08] bg-[#050811] p-4 font-mono text-[11.5px] leading-relaxed text-zinc-200">
                      <code>{WEBHOOK_CURL_SNIPPET}</code>
                    </pre>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-3">
                        <div className="font-mono text-[10.5px] font-semibold text-cyan-300">
                          Outbound Events (5)
                        </div>
                        <p className="mt-1 font-mono text-[10.5px] leading-relaxed text-zinc-400">
                          run.started · gate.awaiting · gate.resolved · run.completed · run.failed
                        </p>
                      </div>
                      <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-3">
                        <div className="font-mono text-[10.5px] font-semibold text-violet-300">
                          OpenAPI 3.1.0 Spec
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                          Served live at <code className="text-zinc-200">/api/openapi.json</code>{' '}
                          and interactive in our Scalar explorer.
                        </p>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </ScrollReveal>
          </div>
        </div>
      </div>
    </section>
  );
}
