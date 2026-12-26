import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Maximize2,
  Minimize2,
  Play,
  Radio,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { DownloadButton } from '../DownloadButton';
import { ACP_AGENT_CATALOG, type AcpAgentProfile } from '../../lib/landing';
import {
  clamp,
  computeHeroStageMetrics,
  computeOrbitNodePose,
  lerp,
} from '../../lib/landingMotion';
import { withBase } from '../../lib/media';
import { HelixCoreEmblem } from './HelixCoreEmblem';

interface AgentConstellationHeroProps {
  onNavigate?: (path: string) => void;
  onInspectWorkspace?: () => void;
  onWatchPromo?: () => void;
}

const INNER_AGENTS = ACP_AGENT_CATALOG.filter((a) => a.ring === 'inner');
const OUTER_AGENTS = ACP_AGENT_CATALOG.filter((a) => a.ring === 'outer');

export function AgentConstellationHero({
  onInspectWorkspace,
  onWatchPromo,
}: AgentConstellationHeroProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const orbitLayerRef = useRef<HTMLDivElement>(null);
  const coreWrapRef = useRef<HTMLDivElement>(null);
  const shockwaveRef = useRef<HTMLDivElement>(null);
  const shockwaveSecondaryRef = useRef<HTMLDivElement>(null);
  const workspaceWrapRef = useRef<HTMLDivElement>(null);
  const workspaceCardRef = useRef<HTMLDivElement>(null);
  const scrollHintRef = useRef<HTMLDivElement>(null);

  const pillRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const tetherRefs = useRef<(SVGLineElement | null)[]>([]);
  const pulseDotRefs = useRef<(SVGCircleElement | null)[]>([]);

  const hoveredIndexRef = useRef<number | null>(null);
  const manualTargetRef = useRef<number>(0);
  const manualCurrentRef = useRef<number>(0);
  const scrollProgressRef = useRef<number>(0);
  const clickBurstRef = useRef<number>(0);

  const [focusedAgent, setFocusedAgent] = useState<AcpAgentProfile>(ACP_AGENT_CATALOG[0]);
  const [manualCollapsed, setManualCollapsed] = useState(false);
  const [isStageCollapsed, setIsStageCollapsed] = useState(false);
  const [pointerGlow, setPointerGlow] = useState({ x: 50, y: 38 });
  const [reducedMotion, setReducedMotion] = useState(false);
  const [stageDims, setStageDims] = useState({ width: 1024, height: 390 });

  const orderedAgents = useMemo(() => [...INNER_AGENTS, ...OUTER_AGENTS], []);

  const handleToggleCollapse = useCallback(() => {
    setManualCollapsed((prev) => {
      const next = !prev;
      manualTargetRef.current = next ? 1 : 0;
      return next;
    });
  }, []);

  const handleAgentFocus = useCallback((agent: AcpAgentProfile, index: number) => {
    hoveredIndexRef.current = index;
    setFocusedAgent(agent);
  }, []);

  const handleAgentBlur = useCallback(() => {
    hoveredIndexRef.current = null;
  }, []);

  const handleAgentClick = useCallback((agent: AcpAgentProfile) => {
    setFocusedAgent(agent);
    clickBurstRef.current = 1;
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
    const y = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);
    setPointerGlow({ x, y });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener?.('change', onChange);

    let rafId = 0;
    const startTime = performance.now();
    let lastCollapsedFlag = false;
    let lastStageW = 0;
    let lastStageH = 0;

    const readScrollProgress = () => {
      const track = trackRef.current;
      if (!track || window.innerWidth < 1024 || mq.matches) {
        scrollProgressRef.current = 0;
        return;
      }
      const rect = track.getBoundingClientRect();
      const totalScrollable = Math.max(1, rect.height - window.innerHeight);
      scrollProgressRef.current = clamp(-rect.top / totalScrollable, 0, 1);
    };

    const tick = (now: number) => {
      readScrollProgress();

      // Smoothly ease manual collapse toggle so clicking the button feels springy
      manualCurrentRef.current += (manualTargetRef.current - manualCurrentRef.current) * 0.095;
      if (Math.abs(manualTargetRef.current - manualCurrentRef.current) < 0.001) {
        manualCurrentRef.current = manualTargetRef.current;
      }

      // Decay click energy pulse
      if (clickBurstRef.current > 0.005) {
        clickBurstRef.current *= 0.91;
      } else {
        clickBurstRef.current = 0;
      }

      const effectiveProgress = Math.max(scrollProgressRef.current, manualCurrentRef.current);
      const metrics = computeHeroStageMetrics(effectiveProgress);

      const nowCollapsed = metrics.workspaceReveal > 0.55;
      if (nowCollapsed !== lastCollapsedFlag) {
        lastCollapsedFlag = nowCollapsed;
        setIsStageCollapsed(nowCollapsed);
      }

      const elapsedSec = mq.matches ? 0 : (now - startTime) / 1000;
      const stageRect = stageRef.current?.getBoundingClientRect();
      const stageWidth = Math.round(stageRect?.width ?? 1024);
      const stageHeight = Math.round(stageRect?.height ?? 390);
      if (Math.abs(stageWidth - lastStageW) > 4 || Math.abs(stageHeight - lastStageH) > 4) {
        lastStageW = stageWidth;
        lastStageH = stageHeight;
        setStageDims({ width: stageWidth, height: stageHeight });
      }

      // Responsive elliptical radii scaled to fit cleanly inside the stage without clipping
      const isCompact = stageWidth < 640;
      const radiusX = isCompact
        ? Math.min(stageWidth * 0.4, 146)
        : Math.min(stageWidth * 0.41, 425);
      const radiusY = isCompact
        ? Math.min(stageHeight * 0.38, 132)
        : Math.min(stageHeight * 0.39, 152);

      // Position all 12 orbiting ACP nodes & energy tethers
      const innerCount = INNER_AGENTS.length;
      const outerCount = OUTER_AGENTS.length;

      for (let i = 0; i < orderedAgents.length; i++) {
        const agent = orderedAgents[i];
        const isInner = agent.ring === 'inner';
        const ringIndex = isInner ? i : i - innerCount;
        const ringTotal = isInner ? innerCount : outerCount;
        const isHovered = hoveredIndexRef.current === i;

        const pose = computeOrbitNodePose({
          index: ringIndex,
          total: ringTotal,
          ring: agent.ring,
          timeSec: elapsedSec,
          collapse: metrics.collapseProgress,
          radiusX,
          radiusY,
          isHovered,
        });

        const pill = pillRefs.current[i];
        if (pill) {
          pill.style.transform = `translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, 0) scale(${pose.scale.toFixed(3)})`;
          pill.style.opacity = pose.opacity.toFixed(3);
          pill.style.zIndex = isHovered ? '30' : String(Math.round(12 + pose.depth * 6));
          pill.style.pointerEvents = pose.opacity < 0.15 ? 'none' : 'auto';
        }

        const tether = tetherRefs.current[i];
        if (tether) {
          tether.setAttribute('x2', pose.x.toFixed(1));
          tether.setAttribute('y2', pose.y.toFixed(1));
          const tetherOpacity =
            (isHovered ? 0.92 : 0.24 + metrics.collapseProgress * 0.52) * pose.opacity;
          tether.setAttribute('stroke-opacity', tetherOpacity.toFixed(3));
          tether.setAttribute(
            'stroke-width',
            isHovered ? '2.2' : (1.1 + metrics.collapseProgress * 1.1).toFixed(2)
          );
        }

        // Animated light packet traveling along each tether toward Helix core
        const dot = pulseDotRefs.current[i];
        if (dot) {
          const speed = 0.38 + metrics.collapseProgress * 0.9;
          const phase = 1 - ((elapsedSec * speed + i * 0.19) % 1);
          const dx = pose.x * phase;
          const dy = pose.y * phase;
          dot.setAttribute('cx', dx.toFixed(1));
          dot.setAttribute('cy', dy.toFixed(1));
          const dotOpacity = pose.opacity * (isHovered ? 1 : 0.72) * Math.sin(phase * Math.PI);
          dot.setAttribute('opacity', Math.max(0, dotOpacity).toFixed(3));
        }
      }

      if (orbitLayerRef.current) {
        orbitLayerRef.current.style.opacity = metrics.orbitLayerOpacity.toFixed(3);
      }

      if (coreWrapRef.current) {
        const coreScale =
          1 +
          metrics.collapseProgress * 0.28 +
          metrics.coreSurge * 0.16 +
          clickBurstRef.current * 0.14;
        coreWrapRef.current.style.transform = `scale(${coreScale.toFixed(3)})`;
        coreWrapRef.current.style.opacity = metrics.orbitLayerOpacity.toFixed(3);
      }

      // Primary and secondary neon shockwave rings on collapse climax
      if (shockwaveRef.current) {
        const sw = Math.max(metrics.shockwaveProgress, clickBurstRef.current * 0.85);
        const swScale = lerp(0.35, 3.3, sw);
        const swOpacity = sw <= 0.01 ? 0 : Math.sin(sw * Math.PI) * 0.85;
        shockwaveRef.current.style.transform = `translate(-50%, -50%) scale(${swScale.toFixed(3)})`;
        shockwaveRef.current.style.opacity = swOpacity.toFixed(3);
      }

      if (shockwaveSecondaryRef.current) {
        const sw2 = clamp((metrics.shockwaveProgress - 0.12) / 0.88, 0, 1);
        const sw2Scale = lerp(0.25, 2.5, sw2);
        const sw2Opacity = sw2 <= 0.01 ? 0 : Math.sin(sw2 * Math.PI) * 0.55;
        shockwaveSecondaryRef.current.style.transform = `translate(-50%, -50%) scale(${sw2Scale.toFixed(3)})`;
        shockwaveSecondaryRef.current.style.opacity = sw2Opacity.toFixed(3);
      }

      // 3D perspective Helix Workspace reveal after all agents collapse in
      if (workspaceWrapRef.current && workspaceCardRef.current) {
        const reveal = metrics.workspaceReveal;
        workspaceWrapRef.current.style.opacity = reveal.toFixed(3);
        workspaceWrapRef.current.style.pointerEvents = reveal > 0.35 ? 'auto' : 'none';
        workspaceCardRef.current.style.transform = `translate3d(0, ${metrics.workspaceTranslateY.toFixed(1)}px, 0) rotateX(${metrics.workspaceRotateX.toFixed(2)}deg) scale(${metrics.workspaceScale.toFixed(3)})`;
      }

      if (scrollHintRef.current) {
        const hintOpacity = clamp(1 - effectiveProgress * 6, 0, 1);
        scrollHintRef.current.style.opacity = hintOpacity.toFixed(3);
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    window.addEventListener('scroll', readScrollProgress, { passive: true });
    window.addEventListener('resize', readScrollProgress, { passive: true });

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', readScrollProgress);
      window.removeEventListener('resize', readScrollProgress);
      mq.removeEventListener?.('change', onChange);
    };
  }, [orderedAgents]);

  // Initial deterministic poses for SSR & zero-flash first paint
  const initialPoses = useMemo(() => {
    const innerCount = INNER_AGENTS.length;
    const outerCount = OUTER_AGENTS.length;
    return orderedAgents.map((agent, i) => {
      const isInner = agent.ring === 'inner';
      return computeOrbitNodePose({
        index: isInner ? i : i - innerCount,
        total: isInner ? innerCount : outerCount,
        ring: agent.ring,
        timeSec: 0,
        collapse: 0,
        radiusX: 400,
        radiusY: 162,
      });
    });
  }, [orderedAgents]);

  return (
    <section
      id="hero"
      ref={trackRef}
      onPointerMove={handlePointerMove}
      className="relative border-b border-white/[0.06] bg-[#050811] lg:min-h-[215vh]"
    >
      {/* Sticky full-viewport orbital & collapse choreography stage on desktop */}
      <div className="relative overflow-hidden lg:sticky lg:top-14 lg:flex lg:h-[calc(100vh-3.5rem)] lg:min-h-[680px] lg:flex-col lg:justify-between">
        {/* Background Tron architectural grid */}
        <div
          className="bg-grid-pattern pointer-events-none absolute inset-0 opacity-90 [mask-image:radial-gradient(ellipse_80%_70%_at_50%_38%,#000_35%,transparent_100%)]"
          aria-hidden="true"
        />

        {/* Interactive pointer-tracking cobalt/cyan spotlight */}
        <div
          className="pointer-events-none absolute inset-0 transition-opacity duration-300"
          style={{
            background: `radial-gradient(640px circle at ${pointerGlow.x}% ${pointerGlow.y}%, rgba(0, 217, 255, 0.13), rgba(59, 130, 246, 0.05) 45%, transparent 72%)`,
          }}
          aria-hidden="true"
        />

        {/* Top radial brand aura */}
        <div
          className="pointer-events-none absolute inset-x-0 -top-24 h-[460px] bg-[radial-gradient(ellipse_55%_50%_at_50%_0%,rgba(0,217,255,0.2),rgba(139,92,246,0.08)_50%,transparent_80%)]"
          aria-hidden="true"
        />

        <div className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col justify-between px-4 pt-6 pb-8 sm:px-6 sm:pt-8 lg:px-8 lg:pt-5 lg:pb-4">
          {/* Top Compact Hero Header */}
          <div className="relative z-30 mx-auto w-full min-w-0 max-w-3xl text-center">
            <div className="mb-3 inline-flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-2xl border border-cyan-400/25 bg-cyan-500/[0.07] px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.1em] text-cyan-200 shadow-[0_0_24px_rgba(0,217,255,0.12)] sm:flex-nowrap sm:rounded-full sm:px-3.5 sm:py-1 sm:text-[11px] sm:tracking-[0.14em]">
              <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-cyan-300" />
              </span>
              <span className="leading-snug">
                Captains · Simple &amp; Advanced Mode · Mission Control · Telegram
              </span>
            </div>

            <h1 className="font-display text-[2.15rem] font-extrabold leading-[1.06] tracking-[-0.04em] text-white sm:text-5xl lg:text-[3.55rem]">
              <span className="block">Every Coding Agent.</span>
              <span className="-mb-[0.14em] block bg-gradient-to-r from-[#00d9ff] via-[#7dd3fc] to-[#a78bfa] bg-clip-text pb-[0.14em] leading-[1.12] text-transparent">
                Collapsed into Helix.
              </span>
            </h1>

            <p className="mx-auto mt-2.5 max-w-2xl text-sm leading-relaxed text-zinc-400 sm:text-[15px]">
              Orchestrate Claude Code, Codex, Antigravity, Gemini CLI, Devin Cloud, Hermes, and any
              ACP agent through autonomous Workspace &amp; Project Captains, a live Mission Control
              board, Simple or Advanced Mode, and Telegram.
            </p>

            {/* Action Row */}
            <div className="mt-5 flex justify-center">
              <DownloadButton
                align="center"
                size="md"
                secondaryActions={
                  <a
                    href="#promo-cinema"
                    onClick={(e) => {
                      if (onWatchPromo) {
                        e.preventDefault();
                        onWatchPromo();
                      }
                    }}
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/[0.14] bg-white/[0.04] px-4 py-2 text-xs font-medium text-zinc-100 transition-all duration-150 hover:border-white/[0.26] hover:bg-white/[0.09] sm:px-5 sm:py-2.5 sm:text-sm"
                  >
                    <Play className="h-3.5 w-3.5 fill-current text-brand-400" aria-hidden="true" />
                    Watch Promo
                  </a>
                }
                captionExtra={
                  <a
                    href="#quickstart"
                    className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-medium text-cyan-300/85 transition-colors duration-150 hover:text-cyan-200"
                  >
                    <Terminal className="h-3 w-3" aria-hidden="true" />
                    <span>One-Line Install</span>
                  </a>
                }
              />
            </div>
          </div>

          {/* ============================================================== */}
          {/* CENTERPIECE: INTERACTIVE ACP ORBIT -> HELIX COLLAPSE STAGE     */}
          {/* ============================================================== */}
          <div
            ref={stageRef}
            className="relative mx-auto mt-4 flex h-[360px] w-full max-w-5xl items-center justify-center sm:h-[400px] lg:mt-2 lg:h-auto lg:min-h-[340px] lg:max-h-[430px] lg:flex-1"
          >
            {/* Expanding Shockwave Rings on Collapse */}
            <div
              ref={shockwaveRef}
              className="pointer-events-none absolute left-1/2 top-1/2 z-20 h-44 w-44 rounded-full border-2 border-cyan-300/90 opacity-0 shadow-[0_0_50px_rgba(0,217,255,0.75),inset_0_0_32px_rgba(59,130,246,0.5)]"
              aria-hidden="true"
            />
            <div
              ref={shockwaveSecondaryRef}
              className="pointer-events-none absolute left-1/2 top-1/2 z-20 h-44 w-44 rounded-full border border-violet-400/80 opacity-0 shadow-[0_0_40px_rgba(139,92,246,0.6)]"
              aria-hidden="true"
            />

            {/* ORBITING ACP CONSTELLATION LAYER */}
            <div
              ref={orbitLayerRef}
              className="absolute inset-0 flex items-center justify-center"
            >
              {/* Elliptical Orbit Guides & Animated Energy Tethers (1:1 pixel-aligned with stage) */}
              <svg
                viewBox={`${-stageDims.width / 2} ${-stageDims.height / 2} ${stageDims.width} ${stageDims.height}`}
                className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
                aria-hidden="true"
              >
                <defs>
                  <radialGradient id="orbit-core-fade" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#00d9ff" stopOpacity="0.16" />
                    <stop offset="65%" stopColor="#3b82f6" stopOpacity="0.04" />
                    <stop offset="100%" stopColor="#00d9ff" stopOpacity="0" />
                  </radialGradient>
                </defs>

                {/* Ambient stage aura */}
                <ellipse
                  cx="0"
                  cy="0"
                  rx={stageDims.width < 640 ? Math.min(stageDims.width * 0.42, 154) : Math.min(stageDims.width * 0.43, 440)}
                  ry={stageDims.width < 640 ? Math.min(stageDims.height * 0.4, 140) : Math.min(stageDims.height * 0.41, 160)}
                  fill="url(#orbit-core-fade)"
                />

                {/* Outer & Inner Dashed Orbit Rings */}
                <ellipse
                  cx="0"
                  cy="0"
                  rx={stageDims.width < 640 ? Math.min(stageDims.width * 0.4, 146) : Math.min(stageDims.width * 0.41, 425)}
                  ry={stageDims.width < 640 ? Math.min(stageDims.height * 0.38, 132) : Math.min(stageDims.height * 0.39, 152)}
                  fill="none"
                  stroke="rgba(56, 189, 248, 0.17)"
                  strokeWidth="1"
                  strokeDasharray="4 8"
                />
                <ellipse
                  cx="0"
                  cy="0"
                  rx={(stageDims.width < 640 ? Math.min(stageDims.width * 0.4, 146) : Math.min(stageDims.width * 0.41, 425)) * 0.62}
                  ry={(stageDims.width < 640 ? Math.min(stageDims.height * 0.38, 132) : Math.min(stageDims.height * 0.39, 152)) * 0.62}
                  fill="none"
                  stroke="rgba(139, 92, 246, 0.24)"
                  strokeWidth="1"
                  strokeDasharray="3 6"
                />

                {/* Dynamic Energy Tethers from every ACP Agent into Helix Core */}
                {orderedAgents.map((agent, i) => {
                  const init = initialPoses[i];
                  return (
                    <g key={`tether-${agent.id}`}>
                      <line
                        ref={(el) => {
                          tetherRefs.current[i] = el;
                        }}
                        x1="0"
                        y1="0"
                        x2={init.x.toFixed(1)}
                        y2={init.y.toFixed(1)}
                        stroke={agent.color}
                        strokeOpacity="0.28"
                        strokeWidth="1.2"
                        strokeDasharray="4 5"
                      />
                      <circle
                        ref={(el) => {
                          pulseDotRefs.current[i] = el;
                        }}
                        cx={(init.x * 0.5).toFixed(1)}
                        cy={(init.y * 0.5).toFixed(1)}
                        r="2.8"
                        fill={agent.color}
                        opacity="0.7"
                      />
                    </g>
                  );
                })}
              </svg>

              {/* Central Helix Core */}
              <div
                ref={coreWrapRef}
                className="relative z-20 flex flex-col items-center justify-center"
              >
                <button
                  type="button"
                  onClick={handleToggleCollapse}
                  aria-label={
                    manualCollapsed
                      ? 'Expand orbiting ACP agents around Helix'
                      : 'Collapse all ACP agents into Helix workspace'
                  }
                  className="group relative flex flex-col items-center rounded-3xl p-2 transition-transform duration-200 hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
                >
                  <HelixCoreEmblem size={stageDims.width < 640 ? 68 : 84} glowIntensity={0.65} />
                  <span className="mt-2 inline-flex items-center gap-1 rounded-full border border-cyan-400/30 bg-[#070d1c]/90 px-2.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase tracking-[0.16em] text-cyan-200 shadow-lg backdrop-blur-md transition-colors group-hover:border-cyan-300/60 group-hover:text-white sm:text-[10px]">
                    HELIX CORE
                  </span>
                </button>
              </div>

              {/* 12 Orbiting Interactive ACP Agent Pills */}
              {orderedAgents.map((agent, i) => {
                const init = initialPoses[i];
                const isSelected = focusedAgent.id === agent.id;
                return (
                  <button
                    key={agent.id}
                    ref={(el) => {
                      pillRefs.current[i] = el;
                    }}
                    type="button"
                    onMouseEnter={() => handleAgentFocus(agent, i)}
                    onFocus={() => handleAgentFocus(agent, i)}
                    onMouseLeave={handleAgentBlur}
                    onBlur={handleAgentBlur}
                    onClick={() => handleAgentClick(agent)}
                    style={{
                      transform: `translate3d(${init.x.toFixed(1)}px, ${init.y.toFixed(1)}px, 0) scale(${init.scale.toFixed(3)})`,
                      borderColor: isSelected ? `${agent.color}cc` : `${agent.color}4d`,
                      boxShadow: isSelected
                        ? `0 12px 32px rgba(0,0,0,0.65), 0 0 24px ${agent.color}44`
                        : `0 10px 24px rgba(0,0,0,0.5), 0 0 14px ${agent.color}1e`,
                    }}
                    className="group absolute inline-flex items-center gap-0 rounded-2xl border bg-[#090f1e]/94 p-2 text-left backdrop-blur-md transition-[border-color,box-shadow,background-color] duration-150 hover:bg-[#0e172c] sm:gap-2.5 sm:rounded-full sm:py-1.5 sm:pl-2 sm:pr-4"
                    aria-label={agent.name}
                    title={agent.name}
                  >
                    <span
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-white/[0.1] bg-[#0f172a] p-1 sm:rounded-full"
                      style={{
                        boxShadow: `inset 0 0 10px ${agent.color}28`,
                      }}
                    >
                      <img
                        src={withBase(agent.icon)}
                        alt=""
                        width={18}
                        height={18}
                        className={`h-[18px] w-[18px] object-contain ${
                          agent.monochrome ? 'invert' : ''
                        }`}
                      />
                    </span>
                    <span className="hidden whitespace-nowrap text-[13px] font-semibold tracking-[-0.01em] text-zinc-100 sm:inline">
                      {agent.shortName}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* COLLAPSED HELIX WORKSPACE REVEAL LAYER (rises smoothly out of collapse) */}
            <div
              ref={workspaceWrapRef}
              className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center px-2 opacity-0"
              style={{ perspective: '1400px' }}
              aria-hidden={!isStageCollapsed}
            >
              <div
                ref={workspaceCardRef}
                className="w-full max-w-[630px] origin-bottom lg:max-w-[665px]"
                style={{
                  transform: 'translate3d(0, 88px, 0) rotateX(22deg) scale(0.88)',
                }}
              >
                <div className="overflow-hidden rounded-2xl border border-cyan-400/30 bg-[#080d18] shadow-[0_28px_80px_rgba(0,0,0,0.85),0_0_56px_rgba(0,217,255,0.18)] ring-1 ring-inset ring-white/[0.08]">
                  {/* Unified Window Chrome showing ALL collapsed agents docked in Helix */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0b1222]/95 px-3 py-1.5">
                    <div className="flex items-center gap-2">
                      <div className="flex items-center gap-1.5" aria-hidden="true">
                        <span className="h-2 w-2 rounded-full bg-rose-400/60" />
                        <span className="h-2 w-2 rounded-full bg-amber-400/60" />
                        <span className="h-2 w-2 rounded-full bg-emerald-400/60" />
                      </div>
                      <img
                        src={withBase('favicon.svg')}
                        alt=""
                        width={14}
                        height={14}
                        className="h-3.5 w-3.5 rounded"
                      />
                      <span className="font-mono text-[10.5px] font-medium text-zinc-200">
                        Helix Workspace · Unified ACP Harness
                      </span>
                    </div>

                    {/* Docked Mini Stack of Absorbed Agent Icons */}
                    <div className="flex items-center gap-2">
                      <div className="flex -space-x-1.5">
                        {orderedAgents.slice(0, 8).map((a) => (
                          <span
                            key={`dock-${a.id}`}
                            title={a.name}
                            className="flex h-4 w-4 items-center justify-center rounded-full border border-white/[0.16] bg-[#0e1526] p-0.5"
                          >
                            <img
                              src={withBase(a.icon)}
                              alt=""
                              width={10}
                              height={10}
                              className={`h-2.5 w-2.5 object-contain ${a.monochrome ? 'invert' : ''}`}
                            />
                          </span>
                        ))}
                      </div>
                      <span className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-cyan-300">
                        14 CONNECTED
                      </span>
                    </div>
                  </div>

                  {/* Real Helix App Screenshot */}
                  <div className="relative aspect-[16/9] w-full overflow-hidden bg-[#060b14]">
                    <img
                      src={withBase('media/shot-getting-started-workspace.png')}
                      alt="Helix main workspace unifying every ACP coding agent in Tron Grid theme"
                      className="block h-full w-full object-cover object-top"
                      width={2560}
                      height={1440}
                    />
                    <div
                      className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#050811]/75 via-transparent to-transparent"
                      aria-hidden="true"
                    />
                    <div className="absolute inset-x-3 bottom-3 flex flex-wrap items-center justify-between gap-2 sm:inset-x-4 sm:bottom-4">
                      <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/35 bg-[#060c18]/90 px-3 py-1.5 font-mono text-[11px] text-cyan-100 backdrop-blur-md">
                        <Sparkles className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                        <span>All 14 ACP presets · One SQLite-backed native app</span>
                      </div>
                      <div className="flex items-center gap-2">
                        {onInspectWorkspace && (
                          <button
                            type="button"
                            onClick={onInspectWorkspace}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.16] bg-[#090f1d]/90 px-3 py-1.5 text-xs font-medium text-zinc-100 backdrop-blur-md transition-colors hover:border-cyan-400/50 hover:text-white"
                          >
                            <Maximize2 className="h-3.5 w-3.5 text-cyan-300" aria-hidden="true" />
                            Inspect UI
                          </button>
                        )}
                        <a
                          href="#promo-cinema"
                          onClick={(e) => {
                            if (onWatchPromo) {
                              e.preventDefault();
                              onWatchPromo();
                            }
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-400 px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-300"
                        >
                          <Play className="h-3 w-3 fill-current" aria-hidden="true" />
                          Play 68s Promo
                        </a>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Interactive HUD Bar: Live Focused Agent Telemetry + Collapse Trigger */}
          <div className="relative z-30 mx-auto mt-3 flex w-full max-w-4xl flex-col items-center justify-between gap-3 sm:flex-row">
            {/* Live Focused Agent Inspection Pill */}
            <div className="flex w-full min-w-0 flex-1 items-center gap-2.5 rounded-xl border border-white/[0.09] bg-[#0a1020]/90 px-3.5 py-2 backdrop-blur-md sm:w-auto">
              <Radio
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: focusedAgent.color }}
                aria-hidden="true"
              />
              <img
                src={withBase(focusedAgent.icon)}
                alt=""
                width={16}
                height={16}
                className={`h-4 w-4 shrink-0 object-contain ${
                  focusedAgent.monochrome ? 'invert' : ''
                }`}
              />
              <span className="shrink-0 text-xs font-semibold text-zinc-100">
                {focusedAgent.name}
              </span>
              <span className="hidden text-zinc-600 sm:inline">·</span>
              <code className="hidden truncate font-mono text-[11px] text-zinc-400 sm:inline">
                {focusedAgent.command}
              </code>
              <span
                className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                style={{
                  color: focusedAgent.color,
                  backgroundColor: `${focusedAgent.color}1c`,
                }}
              >
                ACP · {focusedAgent.latency}
              </span>
            </div>

            {/* Interactive Collapse / Expand Trigger + Scroll Prompt */}
            <div className="flex shrink-0 items-center gap-2.5">
              <button
                type="button"
                onClick={handleToggleCollapse}
                aria-pressed={manualCollapsed}
                className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/35 bg-cyan-500/[0.12] px-3.5 py-2 font-mono text-[11px] font-semibold text-cyan-200 transition-all duration-150 hover:border-cyan-300/65 hover:bg-cyan-500/[0.22] hover:text-white"
              >
                {manualCollapsed || isStageCollapsed ? (
                  <>
                    <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Expand Orbit
                  </>
                ) : (
                  <>
                    <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Collapse into Helix
                  </>
                )}
              </button>

              {!reducedMotion && (
                <div
                  ref={scrollHintRef}
                  className="hidden items-center gap-1.5 font-mono text-[11px] text-zinc-400 lg:inline-flex"
                >
                  <span>Scroll to collapse</span>
                  <ArrowDown className="h-3.5 w-3.5 animate-bounce text-cyan-400" aria-hidden="true" />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
