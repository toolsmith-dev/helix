import { Fragment, useEffect, useRef } from 'react';
import {
  ArrowRight,
  Clock,
  Maximize2,
  QrCode,
  RefreshCw,
  Server,
  Smartphone,
  Terminal,
  Wifi,
} from 'lucide-react';
import { clamp, lerp } from '../../lib/landingMotion';
import { withBase } from '../../lib/media';
import { ScrollReveal } from './ScrollReveal';

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-cyan-300"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

interface RemoteMobileShowcaseProps {
  onNavigate?: (path: string) => void;
  onInspectMobile?: () => void;
  onInspectBackends?: () => void;
}

const REMOTE_HIGHLIGHTS = [
  {
    icon: Server,
    title: 'Standalone or Embedded Server',
    text: 'Run headless `helix-server` on Linux, macOS, or Windows, or toggle Remote Access directly inside the desktop app.',
  },
  {
    icon: QrCode,
    title: 'One-Tap QR & Device Pairing',
    text: 'Scan a QR code or open `/?pair=<CODE>` for revocable device-scoped Bearer tokens. Zero cloud accounts required.',
  },
  {
    icon: RefreshCw,
    title: 'Zero-Loss Live Reconnect',
    text: 'Sessions, Thinking blocks, approvals, and 256 KB PTY scrollback persist to SQLite so you can hydrate right back into active streams.',
  },
  {
    icon: Clock,
    title: '24/7 Cron Automations & CLI',
    text: 'Run scheduled Automations, the unattended Task Queue, and `helix-cli --server` CI pipelines even when your laptop is asleep.',
  },
] as const;

export function RemoteMobileShowcase({
  onNavigate,
  onInspectMobile,
  onInspectBackends,
}: RemoteMobileShowcaseProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const phoneRef = useRef<HTMLDivElement>(null);
  const backendCardRef = useRef<HTMLDivElement>(null);

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    if (onNavigate && !path.startsWith('http') && !path.startsWith('#')) {
      e.preventDefault();
      onNavigate(path);
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (mqReduce.matches) return;

    let rafId = 0;

    const update = () => {
      rafId = 0;
      const section = sectionRef.current;
      if (!section) return;
      const rect = section.getBoundingClientRect();
      const vh = window.innerHeight || 900;
      const progress = clamp((vh - rect.top) / (vh + rect.height), 0, 1);

      if (phoneRef.current) {
        const y = lerp(34, -28, progress);
        const rot = lerp(-6, -1.5, progress);
        phoneRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg)`;
      }

      if (backendCardRef.current) {
        const y = lerp(-20, 26, progress);
        const rot = lerp(4.5, 1, progress);
        backendCardRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg)`;
      }
    };

    const schedule = () => {
      if (!rafId) rafId = requestAnimationFrame(update);
    };

    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  return (
    <section
      ref={sectionRef}
      className="relative overflow-hidden border-b border-white/[0.06] bg-[#070a13] py-24 sm:py-32"
    >
      <div
        className="pointer-events-none absolute right-[-12%] top-1/4 h-[520px] w-[520px] rounded-full bg-cyan-500/[0.09] blur-[130px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 items-center gap-14 lg:grid-cols-12 lg:gap-10">
          {/* Left Copy Column */}
          <div className="lg:col-span-6">
            <ScrollReveal>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-cyan-400">
                Remote Headless Server &amp; Mobile PWA
              </p>
              <h2 className="font-display mt-4 text-4xl font-extrabold leading-[1.06] tracking-[-0.04em] text-white sm:text-5xl lg:text-[3.5rem]">
                <span className="block">Close the laptop.</span>
                <span className="mt-1 -mb-[0.16em] block bg-gradient-to-r from-cyan-300 via-sky-200 to-emerald-300 bg-clip-text pb-[0.16em] leading-[1.12] text-transparent">
                  Keep shipping.
                </span>
              </h2>
              <p className="mt-5 max-w-xl text-base leading-relaxed text-zinc-400">
                Kick off a multi-model refactor at your desk, walk away, and approve diffs or send
                follow-up instructions from your phone with zero dropped tokens.
              </p>

              <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-2">
                {REMOTE_HIGHLIGHTS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.title}
                      className="rounded-2xl border border-white/[0.08] bg-[#0c1120]/85 p-4 transition-colors duration-200 hover:border-cyan-400/25"
                    >
                      <div className="mb-3 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-500/10 text-cyan-300">
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <h3 className="text-sm font-semibold text-zinc-100">{item.title}</h3>
                      <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                        {renderInlineCode(item.text)}
                      </p>
                    </div>
                  );
                })}
              </div>

              <div className="mt-8 flex flex-wrap items-center gap-4">
                <a
                  href={withBase('docs/remote-headless-pwa/')}
                  onClick={(e) => handleNav(e, '/docs/remote-headless-pwa/')}
                  className="group inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 transition-transform duration-150 hover:scale-[1.02]"
                >
                  Remote &amp; Mobile PWA Guide
                  <ArrowRight
                    className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </a>

                <a
                  href={withBase('docs/linux-worker-and-virtual-displays/')}
                  onClick={(e) => handleNav(e, '/docs/linux-worker-and-virtual-displays/')}
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-zinc-300 transition-colors hover:text-cyan-300"
                >
                  <Server className="h-4 w-4 text-cyan-400" aria-hidden="true" />
                  Linux Worker &amp; Virtual Displays
                </a>

                <a
                  href={withBase('docs/helix-cli-and-quotas/')}
                  onClick={(e) => handleNav(e, '/docs/helix-cli-and-quotas/')}
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-zinc-300 transition-colors hover:text-cyan-300"
                >
                  <Terminal className="h-4 w-4 text-cyan-400" aria-hidden="true" />
                  Explore helix-cli
                </a>
              </div>
            </ScrollReveal>
          </div>

          {/* Right Scroll-Parallax Device Fan: Mobile PWA + Remote Pairing Card */}
          <div className="relative flex min-h-[470px] items-center justify-center lg:col-span-6 lg:min-h-[540px]">
            {/* Background Headless Server Pairing Card */}
            <div
              ref={backendCardRef}
              className="absolute right-0 top-4 z-10 hidden w-[300px] sm:block lg:right-2"
              style={{ transform: 'rotate(3deg)' }}
            >
              <div className="overflow-hidden rounded-2xl border border-white/[0.12] bg-[#0b1020]/95 shadow-[0_28px_70px_-18px_rgba(0,0,0,0.85)] backdrop-blur-xl">
                <div className="flex items-center justify-between border-b border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5">
                  <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-200">
                    <Wifi className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                    <span>helix-server :7878</span>
                  </div>
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    LIVE WS
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onInspectBackends}
                  className="group relative block w-full overflow-hidden text-left"
                  aria-label="Inspect Backends and Remote Access screenshot"
                >
                  <img
                    src={withBase('media/shot-backends-remote-access.png')}
                    alt="Helix Backends and Paired Devices panel showing QR code pairing and live remote access"
                    width={2560}
                    height={1440}
                    loading="lazy"
                    className="block aspect-[16/10] w-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                  <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md border border-white/15 bg-black/75 px-2 py-0.5 font-mono text-[10px] text-zinc-200">
                    <Maximize2 className="h-2.5 w-2.5 text-cyan-300" aria-hidden="true" />
                    QR Pairing
                  </span>
                </button>
                <div className="border-t border-white/[0.07] px-3.5 py-2.5 font-mono text-[10.5px] text-zinc-400">
                  <span className="text-cyan-300">$</span> helix-server --host 0.0.0.0 --port 7878
                </div>
              </div>
            </div>

            {/* Foreground Sleek Angled Phone Mockup (Real Mobile PWA Screenshot) */}
            <div
              ref={phoneRef}
              className="relative z-20 sm:-translate-x-14"
              style={{ transform: 'rotate(-4deg)' }}
            >
              <div className="relative w-[256px] rounded-[42px] border-[3px] border-white/[0.18] bg-[#080b14] p-2.5 shadow-[0_36px_95px_rgba(0,0,0,0.9),0_0_55px_rgba(0,217,255,0.18)] sm:w-[276px]">
                {/* Dynamic Island Notch */}
                <div
                  className="pointer-events-none absolute left-1/2 top-4 z-20 h-5 w-20 -translate-x-1/2 rounded-full bg-black ring-1 ring-white/[0.08]"
                  aria-hidden="true"
                />

                <button
                  type="button"
                  onClick={onInspectMobile}
                  className="group relative block w-full overflow-hidden rounded-[32px] bg-[#060912] text-left"
                  aria-label="Inspect Mobile PWA screenshot in full screen"
                >
                  <img
                    src={withBase('media/shot-mobile-pwa-chat.png')}
                    alt="Helix Mobile PWA showing live streaming chat, Thinking block, and compact composer"
                    width={780}
                    height={1688}
                    loading="lazy"
                    className="block w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                  />
                  <span className="absolute inset-x-3 bottom-3 flex items-center justify-between rounded-xl border border-white/[0.15] bg-black/80 px-2.5 py-1.5 font-mono text-[10px] text-zinc-200 backdrop-blur-md">
                    <span className="inline-flex items-center gap-1.5">
                      <Smartphone className="h-3 w-3 text-cyan-300" aria-hidden="true" />
                      Installable PWA
                    </span>
                    <Maximize2 className="h-3 w-3 text-cyan-300" aria-hidden="true" />
                  </span>
                </button>
              </div>
            </div>

            {/* Floating Reconnect Status Pill */}
            <div className="absolute bottom-2 left-1/2 z-30 -translate-x-1/2 sm:left-auto sm:right-6 sm:bottom-6 sm:translate-x-0">
              <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/35 bg-[#070e1e]/95 px-3.5 py-2 font-mono text-[11px] text-cyan-100 shadow-xl backdrop-blur-md">
                <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399]" />
                <span>PTY 256 KB scrollback · Hydrated in 42ms</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
