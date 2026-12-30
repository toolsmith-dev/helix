import React from "react";
import {
  AbsoluteFill,
  OffthreadVideo,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { Cpu, Gauge, Radio, Sparkles, Terminal } from "lucide-react";
import {
  ACT_TIMING,
  BRAND,
  MEDIA_PATHS,
  PromoFormat,
  getBeatImpulse,
} from "../design/tokens";
import { FONTS } from "../design/fonts";
import { HelixLogo } from "../components/HelixLogo";
import {
  BadgePill,
  BeatFlash,
  GlassCard,
  KineticHeadline,
  SceneContainer,
  SceneFade,
  WindowFrame,
  useLayoutMode,
} from "../components/SharedMotion";

export interface AgentHubSceneProps {
  format?: PromoFormat;
}

interface AgentPresetItem {
  name: string;
  transport: string;
  color: string;
}

const ACP_PRESET_PILLS: readonly AgentPresetItem[] = [
  { name: "Antigravity", transport: "stdio", color: BRAND.electricCyan },
  { name: "Claude Code", transport: "stdio", color: BRAND.tangerine },
  { name: "Codex", transport: "stdio", color: BRAND.emerald },
  { name: "Gemini CLI", transport: "stdio", color: BRAND.cobalt },
  { name: "OpenCode", transport: "stdio", color: BRAND.cyan },
  { name: "GitHub Copilot CLI", transport: "stdio", color: BRAND.violet },
  { name: "Devin Cloud", transport: "cloud", color: BRAND.violet },
  { name: "Devin CLI", transport: "stdio", color: BRAND.violet },
  { name: "Hermes Local", transport: "stdio", color: BRAND.amber },
  { name: "Hermes Gateway", transport: "http", color: BRAND.amber },
  { name: "Hermes SSH", transport: "ssh", color: BRAND.skyLight },
  { name: "Oh My Pi", transport: "stdio", color: BRAND.rose },
  { name: "DeepSeek Harness", transport: "stdio", color: BRAND.cobaltStrong },
];

interface ConfigPresetStep {
  agent: string;
  model: string;
  effort: string;
  effortLevel: number;
  accent: string;
  latency: string;
}

const CONFIG_STEPS: readonly ConfigPresetStep[] = [
  {
    agent: "Claude Code",
    model: "Claude Opus 4.6",
    effort: "High",
    effortLevel: 3,
    accent: BRAND.tangerine,
    latency: "ACP · 14ms",
  },
  {
    agent: "Codex",
    model: "GPT-5.4 Codex",
    effort: "XHigh",
    effortLevel: 4,
    accent: BRAND.emerald,
    latency: "ACP · 11ms",
  },
  {
    agent: "Gemini CLI",
    model: "Gemini 2.5 Pro",
    effort: "Medium",
    effortLevel: 2,
    accent: BRAND.cobalt,
    latency: "ACP · 12ms",
  },
  {
    agent: "Antigravity",
    model: "Claude Sonnet 4.6",
    effort: "High",
    effortLevel: 3,
    accent: BRAND.electricCyan,
    latency: "ACP · 9ms",
  },
];

const EFFORT_OPTIONS = ["Low", "Medium", "High", "XHigh"] as const;

export const AgentHubScene: React.FC<AgentHubSceneProps> = ({ format }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const layout = useLayoutMode();
  const isVertical = format ? format === "vertical" : layout.isVertical;
  const { safeX, safeY } = layout;

  const duration = ACT_TIMING.act3.duration; // 300 frames (10.0s)
  const beatImpulse = getBeatImpulse(frame, 5.5);

  // Phase 1: ACP presets orbit and converge into Helix (frames 0..104)
  const convergeProgress = spring({
    frame: Math.max(0, frame - 64),
    fps,
    config: { damping: 14, stiffness: 120, mass: 0.9 },
  });
  const phase1Opacity = interpolate(frame, [92, 108], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Phase 2: Hybrid video + live /model & /effort switcher (frames 98..300)
  const phase2Spring = spring({
    frame: Math.max(0, frame - 98),
    fps,
    config: { damping: 16, stiffness: 130, mass: 0.85 },
  });
  const phase2Opacity = interpolate(frame, [96, 112], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Cycle active /model & /effort preset every 45 frames (3 beats = 1.5s) in Phase 2
  const phase2LocalFrame = Math.max(0, frame - 105);
  const stepIndex = Math.floor(phase2LocalFrame / 45) % CONFIG_STEPS.length;
  const stepLocalFrame = phase2LocalFrame % 45;
  const activeStep = CONFIG_STEPS[stepIndex];
  const stepSwitchSpring = spring({
    frame: stepLocalFrame,
    fps,
    config: { damping: 14, stiffness: 220, mass: 0.65 },
  });

  // Constellation geometry for ACP_PRESET_PILLS around center.
  // Landscape uses a wide horizontal ellipse; vertical 9:16 uses a curved 2-column
  // constellation so all pills have generous breathing room.
  const orbitRadiusX = 620;
  const orbitRadiusY = 255;
  const getPillPosition = (
    index: number,
    rScale: number,
  ): { x: number; y: number } => {
    if (isVertical) {
      const rightCount = Math.ceil(ACP_PRESET_PILLS.length / 2);
      const leftCount = ACP_PRESET_PILLS.length - rightCount;
      const isRight = index < rightCount;
      const row = isRight ? index : leftCount - 1 - (index - rightCount);
      const colCount = isRight ? rightCount : leftCount;
      const spacing = Math.min(172, 930 / Math.max(1, rightCount - 1));
      const yBase = -((colCount - 1) * spacing) / 2 + row * spacing;
      const distFromMid = Math.abs(row - (colCount - 1) / 2);
      const xMag = distFromMid < 1 ? 325 : distFromMid < 2 ? 295 : 240;
      const floatY = Math.sin(frame * 0.07 + index * 0.9) * 5;
      return {
        x: (isRight ? xMag : -xMag) * rScale,
        y: (yBase + floatY) * rScale,
      };
    }
    const angle =
      (index / ACP_PRESET_PILLS.length) * Math.PI * 2 -
      Math.PI / 2 +
      frame * 0.004;
    return {
      x: Math.cos(angle) * orbitRadiusX * rScale,
      y: Math.sin(angle) * orbitRadiusY * rScale,
    };
  };

  return (
    <SceneFade durationInFrames={duration} fadeInFrames={8} fadeOutFrames={10}>
      <SceneContainer
        background={BRAND.bgDeep}
        accentColor={BRAND.electricCyan}
        secondaryColor={BRAND.violet}
        gridOpacity={0.13}
      >
        {/* ================================================================ */}
        {/* PHASE 1: ACP PRESETS CONVERGING INTO HELIX                       */}
        {/* ================================================================ */}
        {phase1Opacity > 0.01 && (
          <AbsoluteFill
            style={{
              padding: `${safeY}px ${safeX}px`,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "space-between",
              opacity: phase1Opacity,
            }}
          >
            {/* Header */}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: isVertical ? 18 : 14,
                zIndex: 3,
              }}
            >
              <BadgePill
                label={`UNIFIED AGENT HUB · ${ACP_PRESET_PILLS.length}+ ACP PRESETS`}
                accentColor={BRAND.electricCyan}
                delay={0}
              />
              <KineticHeadline
                lines={["Every Agent.", "One Native Workspace."]}
                accentLineIndex={1}
                delay={4}
                staggerFrames={5}
                fontSize={isVertical ? 64 : 62}
              />
            </div>

            {/* Radial convergence stage */}
            <div
              style={{
                position: "relative",
                flex: 1,
                width: "100%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {/* Energy tether lines from each pill to the center Helix core */}
              <svg
                width={isVertical ? 960 : 1600}
                height={isVertical ? 980 : 620}
                viewBox={isVertical ? "-480 -490 960 980" : "-800 -310 1600 620"}
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  overflow: "visible",
                }}
              >
                {ACP_PRESET_PILLS.map((pill, i) => {
                  const rScale = interpolate(convergeProgress, [0, 1], [1, 0.04]);
                  const { x, y } = getPillPosition(i, rScale);
                  return (
                    <line
                      key={`line-${pill.name}`}
                      x1={0}
                      y1={0}
                      x2={x}
                      y2={y}
                      stroke={pill.color}
                      strokeOpacity={0.22 + convergeProgress * 0.45}
                      strokeWidth={1.6}
                      strokeDasharray="6 6"
                    />
                  );
                })}
              </svg>

              {/* Central Helix Core */}
              <div
                style={{
                  position: "relative",
                  zIndex: 2,
                  transform: `scale(${1 + convergeProgress * 0.25 + beatImpulse * 0.05})`,
                }}
              >
                <div
                  style={{
                    position: "absolute",
                    inset: -52,
                    borderRadius: "50%",
                    background: `radial-gradient(circle, ${BRAND.electricCyan}44 0%, transparent 70%)`,
                    opacity: 0.65 + convergeProgress * 0.35,
                  }}
                />
                <HelixLogo
                  size={isVertical ? 148 : 136}
                  pulseOnBeat
                  glowColor={BRAND.electricCyan}
                />
              </div>

              {/* Orbiting & Converging ACP Preset Pills */}
              {ACP_PRESET_PILLS.map((pill, i) => {
                const enter = spring({
                  frame: Math.max(0, frame - 6 - i * 2),
                  fps,
                  config: { damping: 14, stiffness: 200, mass: 0.7 },
                });
                const radiusFactor = interpolate(
                  convergeProgress,
                  [0, 1],
                  [1, 0.04],
                );
                const { x, y } = getPillPosition(i, radiusFactor);
                const pillScale =
                  interpolate(enter, [0, 1], [0.5, 1]) *
                  interpolate(convergeProgress, [0, 0.82, 1], [1, 0.78, 0.15]);
                const pillOpacity =
                  enter *
                  interpolate(convergeProgress, [0.75, 1], [1, 0], {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                  });

                return (
                  <div
                    key={pill.name}
                    style={{
                      position: "absolute",
                      transform: `translate(${x}px, ${y}px) scale(${pillScale})`,
                      opacity: pillOpacity,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 10,
                      padding: isVertical ? "11px 18px" : "10px 18px",
                      borderRadius: 999,
                      backgroundColor: "rgba(10, 16, 29, 0.9)",
                      border: `1.5px solid ${pill.color}66`,
                      boxShadow: `0 12px 32px rgba(0,0,0,0.5), 0 0 18px ${pill.color}26`,
                      backdropFilter: "blur(10px)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span
                      style={{
                        width: 9,
                        height: 9,
                        borderRadius: 999,
                        backgroundColor: pill.color,
                        boxShadow: `0 0 10px ${pill.color}`,
                        flexShrink: 0,
                      }}
                    />
                    <span
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 600,
                        fontSize: isVertical ? 17 : 16,
                        color: BRAND.textPrimary,
                      }}
                    >
                      {pill.name}
                    </span>
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 11,
                        fontWeight: 600,
                        textTransform: "uppercase",
                        color: pill.color,
                        backgroundColor: `${pill.color}1c`,
                        padding: "2px 7px",
                        borderRadius: 6,
                      }}
                    >
                      {pill.transport}
                    </span>
                  </div>
                );
              })}
            </div>

            {/* Bottom protocol caption */}
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: isVertical ? 17 : 16,
                color: BRAND.textSecondary,
                letterSpacing: "0.08em",
                textAlign: "center",
              }}
            >
              STDIO · HTTP GATEWAY · SSH · DEVIN CLOUD — ALL VIA AGENT CLIENT PROTOCOL
            </div>
          </AbsoluteFill>
        )}

        {/* ================================================================ */}
        {/* PHASE 2: DEMO VIDEO SHOWCASE + LIVE /MODEL & /EFFORT SWITCHER    */}
        {/* ================================================================ */}
        {phase2Opacity > 0.01 && (
          <AbsoluteFill
            style={{
              padding: `${safeY}px ${safeX}px`,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: isVertical ? 28 : 24,
              opacity: phase2Opacity,
              transform: `translateY(${interpolate(phase2Spring, [0, 1], [36, 0])}px)`,
            }}
          >
            {/* Top header bar */}
            <div
              style={{
                display: "flex",
                flexDirection: isVertical ? "column" : "row",
                alignItems: isVertical ? "center" : "flex-end",
                justifyContent: "space-between",
                gap: isVertical ? 14 : 24,
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: isVertical ? "center" : "flex-start",
                  gap: 10,
                }}
              >
                <BadgePill
                  label="LIVE ACP SESSION CONTROLS"
                  accentColor={BRAND.electricCyan}
                  delay={98}
                />
                <div
                  style={{
                    fontFamily: FONTS.display,
                    fontWeight: 800,
                    fontSize: isVertical ? 50 : 48,
                    lineHeight: 1.14,
                    letterSpacing: "-0.03em",
                    color: BRAND.textPrimary,
                    textAlign: isVertical ? "center" : "left",
                  }}
                >
                  Switch{" "}
                  <span style={{ color: BRAND.electricCyan }}>/model</span>{" "}
                  &amp;{" "}
                  <span style={{ color: BRAND.violet }}>/effort</span>{" "}
                  Mid-Session
                </div>
              </div>

              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "10px 16px",
                  borderRadius: 12,
                  backgroundColor: "rgba(13, 18, 32, 0.85)",
                  border: `1px solid ${activeStep.accent}55`,
                  fontFamily: FONTS.mono,
                  fontSize: 14,
                  color: BRAND.textSecondary,
                }}
              >
                <Radio size={16} color={activeStep.accent} />
                <span>session/set_config_option</span>
                <span style={{ color: activeStep.accent, fontWeight: 600 }}>
                  200 OK
                </span>
              </div>
            </div>

            {/* Hybrid content: Video frame + Animated /model & /effort HUD */}
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: isVertical ? "column" : "row",
                alignItems: "stretch",
                gap: isVertical ? 26 : 28,
              }}
            >
              {/* Framed real product demo video */}
              <div
                style={{
                  flex: isVertical ? "0 0 auto" : "1 1 66%",
                  display: "flex",
                  flexDirection: "column",
                  minWidth: 0,
                }}
              >
                <WindowFrame
                  title={`Helix — ${activeStep.agent} · Unified ACP Harness`}
                  badge={activeStep.latency}
                  accentColor={activeStep.accent}
                  style={{
                    flex: 1,
                    width: "100%",
                    height: isVertical ? 600 : "100%",
                  }}
                >
                  <div
                    style={{
                      width: "100%",
                      height: "100%",
                      backgroundColor: "#070c16",
                      position: "relative",
                    }}
                  >
                    <OffthreadVideo
                      src={staticFile(MEDIA_PATHS.demoUnifiedHarness)}
                      muted
                      style={{
                        width: "100%",
                        height: "100%",
                        objectFit: "cover",
                        display: "block",
                      }}
                    />
                    {/* Live overlay pill in bottom-left of video */}
                    <div
                      style={{
                        position: "absolute",
                        left: 16,
                        bottom: 16,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "7px 14px",
                        borderRadius: 999,
                        backgroundColor: "rgba(6, 11, 20, 0.86)",
                        border: `1px solid ${activeStep.accent}66`,
                        backdropFilter: "blur(10px)",
                        fontFamily: FONTS.mono,
                        fontSize: 13,
                        fontWeight: 600,
                        color: BRAND.textPrimary,
                      }}
                    >
                      <Terminal size={14} color={activeStep.accent} />
                      <span>{activeStep.agent}</span>
                      <span style={{ color: BRAND.textMuted }}>·</span>
                      <span style={{ color: activeStep.accent }}>
                        {activeStep.model}
                      </span>
                    </div>
                  </div>
                </WindowFrame>
              </div>

              {/* Animated /model & /effort Pill Switcher HUD */}
              <GlassCard
                accentColor={activeStep.accent}
                padding={isVertical ? 28 : 28}
                style={{
                  flex: isVertical ? "1 1 auto" : "1 1 34%",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  gap: isVertical ? 22 : 18,
                  minWidth: 0,
                }}
              >
                {/* /model section */}
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        fontFamily: FONTS.mono,
                        fontSize: 15,
                        fontWeight: 600,
                        color: BRAND.electricCyan,
                      }}
                    >
                      <Cpu size={18} color={BRAND.electricCyan} />
                      /model
                    </div>
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 12,
                        color: BRAND.textMuted,
                      }}
                    >
                      HOT-SWAP
                    </span>
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: isVertical ? "1fr 1fr" : "1fr",
                      gap: 10,
                    }}
                  >
                    {CONFIG_STEPS.map((step, idx) => {
                      const isActive = idx === stepIndex;
                      const popScale = isActive
                        ? interpolate(stepSwitchSpring, [0, 1], [0.95, 1.02])
                        : 1;
                      return (
                        <div
                          key={step.model}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            padding: isVertical ? "13px 16px" : "12px 16px",
                            borderRadius: 12,
                            backgroundColor: isActive
                              ? `${step.accent}22`
                              : "rgba(255, 255, 255, 0.03)",
                            border: `1.5px solid ${
                              isActive
                                ? step.accent
                                : "rgba(148, 163, 184, 0.16)"
                            }`,
                            boxShadow: isActive
                              ? `0 0 ${20 + beatImpulse * 16}px ${step.accent}35`
                              : "none",
                            transform: `scale(${popScale})`,
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 2,
                              minWidth: 0,
                            }}
                          >
                            <span
                              style={{
                                fontFamily: FONTS.sans,
                                fontWeight: 700,
                                fontSize: isVertical ? 17 : 16,
                                color: isActive
                                  ? BRAND.textPrimary
                                  : BRAND.textSecondary,
                                whiteSpace: "nowrap",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                              }}
                            >
                              {step.model}
                            </span>
                            <span
                              style={{
                                fontFamily: FONTS.mono,
                                fontSize: 12,
                                color: isActive ? step.accent : BRAND.textMuted,
                              }}
                            >
                              {step.agent}
                            </span>
                          </div>
                          {isActive && (
                            <Sparkles size={16} color={step.accent} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* /effort section */}
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        fontFamily: FONTS.mono,
                        fontSize: 15,
                        fontWeight: 600,
                        color: BRAND.violet,
                      }}
                    >
                      <Gauge size={18} color={BRAND.violet} />
                      /effort
                    </div>
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 13,
                        fontWeight: 600,
                        color: activeStep.accent,
                      }}
                    >
                      {activeStep.effort.toUpperCase()}
                    </span>
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(4, 1fr)",
                      gap: 8,
                    }}
                  >
                    {EFFORT_OPTIONS.map((opt) => {
                      const selected = opt === activeStep.effort;
                      return (
                        <div
                          key={opt}
                          style={{
                            textAlign: "center",
                            padding: "10px 6px",
                            borderRadius: 10,
                            fontFamily: FONTS.mono,
                            fontSize: 13,
                            fontWeight: 600,
                            color: selected
                              ? "#060b14"
                              : BRAND.textSecondary,
                            backgroundColor: selected
                              ? activeStep.accent
                              : "rgba(255, 255, 255, 0.04)",
                            border: `1px solid ${
                              selected
                                ? activeStep.accent
                                : "rgba(148, 163, 184, 0.16)"
                            }`,
                            boxShadow: selected
                              ? `0 0 18px ${activeStep.accent}66`
                              : "none",
                          }}
                        >
                          {opt}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Live ACP JSON-RPC footer */}
                <div
                  style={{
                    padding: "12px 14px",
                    borderRadius: 12,
                    backgroundColor: "rgba(4, 8, 16, 0.85)",
                    border: "1px solid rgba(56, 189, 248, 0.22)",
                    fontFamily: FONTS.mono,
                    fontSize: 12.5,
                    color: BRAND.textSecondary,
                    lineHeight: 1.5,
                  }}
                >
                  <span style={{ color: BRAND.cyan }}>acp</span>{" "}
                  <span style={{ color: BRAND.textMuted }}>→</span>{" "}
                  <span style={{ color: BRAND.textPrimary }}>
                    config.model=&quot;{activeStep.model}&quot;
                  </span>{" "}
                  <span style={{ color: activeStep.accent }}>
                    effort=&quot;{activeStep.effort.toLowerCase()}&quot;
                  </span>
                </div>
              </GlassCard>
            </div>
          </AbsoluteFill>
        )}

        {/* Convergence climax beat flash at frame 98 */}
        <BeatFlash
          triggerFrame={98}
          durationFrames={16}
          color={BRAND.electricCyan}
          maxOpacity={0.5}
        />
      </SceneContainer>
    </SceneFade>
  );
};
