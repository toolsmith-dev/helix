import React from "react";
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  BRAND,
  FORMAT_SPECS,
  FRAMES_PER_BEAT,
  PromoFormat,
  SAFE_ZONES,
  getBeatImpulse,
  getBeatPhase,
} from "../design/tokens";
import { FONTS } from "../design/fonts";

// ---------------------------------------------------------------------------
// Responsive Layout & Rhythm Hooks
// ---------------------------------------------------------------------------

export interface LayoutMode {
  width: number;
  height: number;
  isVertical: boolean;
  isLandscape: boolean;
  format: PromoFormat;
  safeX: number;
  safeY: number;
}

export const useLayoutMode = (): LayoutMode => {
  const { width, height } = useVideoConfig();
  const isVertical = height > width;
  const format: PromoFormat = isVertical ? "vertical" : "landscape";
  const spec = FORMAT_SPECS[format];
  return {
    width,
    height,
    isVertical,
    isLandscape: !isVertical,
    format,
    safeX: spec.safePaddingX,
    safeY: spec.safePaddingY,
  };
};

export interface BeatState {
  beatIndex: number;
  beatPhase: number;
  impulse: number;
}

export const useBeatPulse = (decay = 5.5): BeatState => {
  const frame = useCurrentFrame();
  return {
    beatIndex: Math.floor(frame / FRAMES_PER_BEAT),
    beatPhase: getBeatPhase(frame),
    impulse: getBeatImpulse(frame, decay),
  };
};

// ---------------------------------------------------------------------------
// Ambient Grid & Scene Container
// ---------------------------------------------------------------------------

export interface AmbientGridProps {
  accentColor?: string;
  secondaryColor?: string;
  gridOpacity?: number;
  cellSize?: number;
  driftSpeed?: number;
  pulseOnBeat?: boolean;
}

export const AmbientGrid: React.FC<AmbientGridProps> = ({
  accentColor = BRAND.electricCyan,
  secondaryColor = BRAND.cobaltStrong,
  gridOpacity = 0.14,
  cellSize = 64,
  driftSpeed = 0.45,
  pulseOnBeat = true,
}) => {
  const frame = useCurrentFrame();
  const impulse = pulseOnBeat ? getBeatImpulse(frame, 6) : 0;
  const offsetY = (frame * driftSpeed) % cellSize;

  return (
    <AbsoluteFill style={{ pointerEvents: "none", overflow: "hidden" }}>
      {/* Radial ambient spotlights */}
      <div
        style={{
          position: "absolute",
          inset: -120,
          background: `radial-gradient(circle at 22% 18%, ${accentColor}24 0%, transparent 48%), radial-gradient(circle at 80% 78%, ${secondaryColor}22 0%, transparent 52%)`,
          opacity: 0.8 + impulse * 0.25,
        }}
      />
      {/* Orthogonal precision grid */}
      <div
        style={{
          position: "absolute",
          inset: -cellSize,
          backgroundImage: `linear-gradient(to right, ${accentColor}28 1px, transparent 1px), linear-gradient(to bottom, ${accentColor}28 1px, transparent 1px)`,
          backgroundSize: `${cellSize}px ${cellSize}px`,
          transform: `translateY(${offsetY}px)`,
          opacity: gridOpacity + impulse * 0.05,
        }}
      />
      {/* Subtle dark edge vignette */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 50% 50%, transparent 45%, rgba(2, 6, 14, 0.72) 100%)",
        }}
      />
    </AbsoluteFill>
  );
};

export interface SceneContainerProps {
  background?: string;
  accentColor?: string;
  secondaryColor?: string;
  showGrid?: boolean;
  gridOpacity?: number;
  children: React.ReactNode;
  style?: React.CSSProperties;
}

export const SceneContainer: React.FC<SceneContainerProps> = ({
  background = BRAND.bgDeep,
  accentColor = BRAND.electricCyan,
  secondaryColor = BRAND.cobaltStrong,
  showGrid = true,
  gridOpacity = 0.12,
  children,
  style,
}) => {
  return (
    <AbsoluteFill
      style={{
        backgroundColor: background,
        color: BRAND.textPrimary,
        fontFamily: FONTS.sans,
        overflow: "hidden",
        ...style,
      }}
    >
      {showGrid && (
        <AmbientGrid
          accentColor={accentColor}
          secondaryColor={secondaryColor}
          gridOpacity={gridOpacity}
        />
      )}
      {children}
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------------------
// Kinetic Typography & Eyebrow Pills
// ---------------------------------------------------------------------------

export interface BadgePillProps {
  label: string;
  accentColor?: string;
  delay?: number;
  showDot?: boolean;
  style?: React.CSSProperties;
}

export const BadgePill: React.FC<BadgePillProps> = ({
  label,
  accentColor = BRAND.cyan,
  delay = 0,
  showDot = true,
  style,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const progress = spring({
    frame: Math.max(0, frame - delay),
    fps,
    config: { damping: 16, stiffness: 200, mass: 0.7 },
  });

  const translateY = interpolate(progress, [0, 1], [16, 0]);
  const dotPulse = 0.65 + getBeatImpulse(frame, 5) * 0.35;

  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 10,
        padding: "10px 20px",
        borderRadius: 999,
        border: `1px solid ${accentColor}55`,
        backgroundColor: `${accentColor}16`,
        backdropFilter: "blur(12px)",
        opacity: progress,
        transform: `translateY(${translateY}px)`,
        ...style,
      }}
    >
      {showDot && (
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: 999,
            backgroundColor: accentColor,
            boxShadow: `0 0 12px ${accentColor}`,
            opacity: dotPulse,
          }}
        />
      )}
      <span
        style={{
          fontFamily: FONTS.mono,
          fontSize: 16,
          fontWeight: 600,
          letterSpacing: "0.14em",
          textTransform: "uppercase",
          color: accentColor,
          whiteSpace: "nowrap",
        }}
      >
        {label}
      </span>
    </div>
  );
};

export interface KineticHeadlineProps {
  lines: readonly string[];
  accentLineIndex?: number;
  accentGradient?: string;
  delay?: number;
  staggerFrames?: number;
  fontSize?: number;
  align?: "left" | "center" | "right";
  color?: string;
  style?: React.CSSProperties;
}

export const KineticHeadline: React.FC<KineticHeadlineProps> = ({
  lines,
  accentLineIndex,
  accentGradient = `linear-gradient(90deg, ${BRAND.electricCyan} 0%, ${BRAND.cobalt} 100%)`,
  delay = 0,
  staggerFrames = 5,
  fontSize,
  align = "center",
  color = BRAND.textPrimary,
  style,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { isVertical } = useLayoutMode();
  const resolvedSize = fontSize ?? (isVertical ? 64 : 76);

  return (
    <div
      style={{
        position: "relative",
        zIndex: 20,
        display: "flex",
        flexDirection: "column",
        alignItems:
          align === "center"
            ? "center"
            : align === "right"
              ? "flex-end"
              : "flex-start",
        gap: Math.round(resolvedSize * 0.1),
        textAlign: align,
        ...style,
      }}
    >
      {lines.map((line, index) => {
        const lineProgress = spring({
          frame: Math.max(0, frame - delay - index * staggerFrames),
          fps,
          config: { damping: 15, stiffness: 180, mass: 0.75 },
        });
        const y = interpolate(lineProgress, [0, 1], [34, 0]);
        const isAccent = accentLineIndex === index;
        const descenderPad = Math.max(8, Math.round(resolvedSize * 0.16));

        return (
          <div
            key={`${line}-${index}`}
            style={{
              fontFamily: FONTS.display,
              fontWeight: 800,
              fontSize: resolvedSize,
              lineHeight: 1.15,
              letterSpacing: "-0.035em",
              paddingBottom: descenderPad,
              marginBottom: -descenderPad,
              paddingInline: 2,
              opacity: lineProgress,
              transform: `translateY(${y}px)`,
              ...(isAccent
                ? {
                    backgroundImage: accentGradient,
                    backgroundClip: "text",
                    WebkitBackgroundClip: "text",
                    WebkitTextFillColor: "transparent",
                  }
                : { color }),
            }}
          >
            {line}
          </div>
        );
      })}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Glass Surface & Desktop Window Chrome
// ---------------------------------------------------------------------------

export interface GlassCardProps {
  children: React.ReactNode;
  accentColor?: string;
  background?: string;
  borderRadius?: number;
  blurPx?: number;
  padding?: number | string;
  style?: React.CSSProperties;
}

export const GlassCard: React.FC<GlassCardProps> = ({
  children,
  accentColor = BRAND.cyan,
  background = "rgba(13, 18, 32, 0.72)",
  borderRadius = 20,
  blurPx = 18,
  padding = 28,
  style,
}) => {
  return (
    <div
      style={{
        background,
        border: `1px solid ${accentColor}38`,
        borderRadius,
        backdropFilter: `blur(${blurPx}px)`,
        boxShadow: `0 20px 60px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08)`,
        padding,
        ...style,
      }}
    >
      {children}
    </div>
  );
};

export interface WindowFrameProps {
  title?: string;
  badge?: string;
  accentColor?: string;
  background?: string;
  borderColor?: string;
  children: React.ReactNode;
  style?: React.CSSProperties;
}

export const WindowFrame: React.FC<WindowFrameProps> = ({
  title = "Helix — Unified ACP Harness",
  badge,
  accentColor = BRAND.cyan,
  background = "#0b111e",
  borderColor,
  children,
  style,
}) => {
  return (
    <div
      style={{
        position: "relative",
        zIndex: 20,
        display: "flex",
        flexDirection: "column",
        borderRadius: 18,
        overflow: "hidden",
        backgroundColor: background,
        border: `1px solid ${borderColor ?? `${accentColor}44`}`,
        boxShadow: `0 32px 90px rgba(0, 0, 0, 0.65), 0 0 40px ${accentColor}1c`,
        ...style,
      }}
    >
      <div
        style={{
          height: 44,
          padding: "0 18px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: "rgba(255, 255, 255, 0.03)",
          borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span
            style={{
              width: 11,
              height: 11,
              borderRadius: 999,
              backgroundColor: "#f43f5e",
              opacity: 0.85,
            }}
          />
          <span
            style={{
              width: 11,
              height: 11,
              borderRadius: 999,
              backgroundColor: "#f59e0b",
              opacity: 0.85,
            }}
          />
          <span
            style={{
              width: 11,
              height: 11,
              borderRadius: 999,
              backgroundColor: "#10b981",
              opacity: 0.85,
            }}
          />
        </div>

        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 13,
            fontWeight: 500,
            color: BRAND.textSecondary,
            letterSpacing: "0.02em",
          }}
        >
          {title}
        </span>

        <div style={{ minWidth: 64, display: "flex", justifyContent: "flex-end" }}>
          {badge && (
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 11,
                fontWeight: 600,
                padding: "3px 9px",
                borderRadius: 999,
                color: accentColor,
                backgroundColor: `${accentColor}1f`,
                border: `1px solid ${accentColor}44`,
              }}
            >
              {badge}
            </span>
          )}
        </div>
      </div>

      <div style={{ position: "relative", flex: 1, overflow: "hidden" }}>
        {children}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Transitions & Impact Flashes
// ---------------------------------------------------------------------------

export interface BeatFlashProps {
  /** Local frame at which the flash peaks. */
  triggerFrame: number;
  durationFrames?: number;
  color?: string;
  maxOpacity?: number;
}

export const BeatFlash: React.FC<BeatFlashProps> = ({
  triggerFrame,
  durationFrames = 14,
  color = BRAND.electricCyan,
  maxOpacity = 0.45,
}) => {
  const frame = useCurrentFrame();
  const delta = frame - triggerFrame;
  if (delta < 0 || delta > durationFrames) return null;

  const opacity = interpolate(delta, [0, durationFrames], [maxOpacity, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        pointerEvents: "none",
        background: `radial-gradient(circle at 50% 50%, ${color} 0%, transparent 72%)`,
        opacity,
        mixBlendMode: "screen",
      }}
    />
  );
};

export interface SceneFadeProps {
  durationInFrames: number;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  children: React.ReactNode;
}

export const SceneFade: React.FC<SceneFadeProps> = ({
  durationInFrames,
  fadeInFrames = 8,
  fadeOutFrames = 8,
  children,
}) => {
  const frame = useCurrentFrame();
  const enterOpacity =
    fadeInFrames > 0
      ? interpolate(frame, [0, fadeInFrames], [0, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 1;
  const exitOpacity =
    fadeOutFrames > 0
      ? interpolate(
          frame,
          [durationInFrames - fadeOutFrames, durationInFrames],
          [1, 0],
          {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          },
        )
      : 1;

  return (
    <AbsoluteFill style={{ opacity: Math.min(enterOpacity, exitOpacity) }}>
      {children}
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------------------
// World-Class Social & Cinematic Motion Primitives (T3 Upgrade)
// ---------------------------------------------------------------------------

export interface SocialSafeZone {
  width: number;
  height: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** Returns exact social-platform safe zones from cues.json for the active format. */
export const useSafeZone = (): SocialSafeZone => {
  const { isVertical } = useLayoutMode();
  return isVertical ? SAFE_ZONES.vertical : SAFE_ZONES.landscape;
};

/**
 * Multi-layered ambient aurora backdrop with subtle orthogonal grid, vignette,
 * and deterministic SVG fractal-noise film grain (eliminates 8-bit H.264 banding
 * on deep midnight gradients).
 */
export interface CinematicBackdropProps {
  primaryGlow: string;
  secondaryGlow: string;
  tertiaryGlow?: string;
  gridOpacity?: number;
  pulseOnBeat?: boolean;
  calmness?: number; // 0 = tense/chaos, 1 = serene/bliss
}

const GRAIN_SVG_DATA_URI =
  "url(\"data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='1'/%3E%3C/svg%3E\")";

export const CinematicBackdrop: React.FC<CinematicBackdropProps> = ({
  primaryGlow,
  secondaryGlow,
  tertiaryGlow = BRAND.cobaltStrong,
  gridOpacity = 0.08,
  pulseOnBeat = false,
  calmness = 1,
}) => {
  const frame = useCurrentFrame();
  const impulse = pulseOnBeat ? getBeatImpulse(frame, 6) : 0;
  const driftA = Math.sin(frame * 0.018) * 6;
  const driftB = Math.cos(frame * 0.014) * 7;
  const driftC = Math.sin(frame * 0.011 + 1.4) * 5;
  const gridOffset = (frame * (0.25 + (1 - calmness) * 0.45)) % 64;
  // Deterministic subtle grain shift every 2 frames for cinema texture
  const grainTick = Math.floor(frame / 2);
  const grainX = (grainTick * 37) % 120;
  const grainY = (grainTick * 53) % 120;

  return (
    <AbsoluteFill style={{ pointerEvents: "none", overflow: "hidden" }}>
      {/* Deep base gradient */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "linear-gradient(165deg, #050912 0%, #070d1a 48%, #040811 100%)",
        }}
      />

      {/* Ambient drifting aurora orbs */}
      <div
        style={{
          position: "absolute",
          inset: -160,
          background: `radial-gradient(ellipse 52% 46% at ${24 + driftA}% ${18 + driftB}%, ${primaryGlow}2c 0%, transparent 62%), radial-gradient(ellipse 48% 50% at ${78 - driftB}% ${82 + driftC}%, ${secondaryGlow}26 0%, transparent 64%), radial-gradient(ellipse 42% 38% at ${52 + driftC}% ${48 - driftA}%, ${tertiaryGlow}18 0%, transparent 60%)`,
          opacity: 0.86 + impulse * 0.22,
        }}
      />

      {/* Precision grid */}
      <div
        style={{
          position: "absolute",
          inset: -64,
          backgroundImage: `linear-gradient(to right, ${primaryGlow}24 1px, transparent 1px), linear-gradient(to bottom, ${primaryGlow}24 1px, transparent 1px)`,
          backgroundSize: "64px 64px",
          transform: `translateY(${gridOffset}px)`,
          opacity: gridOpacity + impulse * 0.04,
        }}
      />

      {/* Edge vignette */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(ellipse 75% 70% at 50% 48%, transparent 42%, rgba(2, 5, 12, 0.78) 100%)",
        }}
      />

      {/* Ultra-subtle cinema film grain (anti-banding) */}
      <div
        style={{
          position: "absolute",
          inset: -128,
          backgroundImage: GRAIN_SVG_DATA_URI,
          backgroundSize: "200px 200px",
          transform: `translate(${grainX}px, ${grainY}px)`,
          opacity: 0.032,
          mixBlendMode: "overlay",
        }}
      />
    </AbsoluteFill>
  );
};

/**
 * Editorial kinetic caption with smooth spring slide-up + blur-to-sharp reveal
 * keyed cleanly to sectionStartFrame from cues.json (zero hard cuts or snap-backs).
 */
export interface EditorialCaptionProps {
  kicker: string;
  headline: string;
  kickerColor: string;
  sectionStartFrame: number;
  compact?: boolean;
  align?: "left" | "center";
  maxWidth?: number;
}

export const EditorialCaption: React.FC<EditorialCaptionProps> = ({
  kicker,
  headline,
  kickerColor,
  sectionStartFrame,
  compact = false,
  align = "left",
  maxWidth,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const localFrame = Math.max(0, frame - sectionStartFrame);

  const kickerSpring = spring({
    frame: localFrame,
    fps,
    config: { damping: 18, stiffness: 210, mass: 0.65 },
  });
  const headlineSpring = spring({
    frame: Math.max(0, localFrame - 2),
    fps,
    config: { damping: 17, stiffness: 175, mass: 0.75 },
  });

  const kickerY = interpolate(kickerSpring, [0, 1], [10, 0]);
  const headlineY = interpolate(headlineSpring, [0, 1], [18, 0]);
  const blurPx = interpolate(headlineSpring, [0, 1], [5, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <div
      style={{
        position: "relative",
        zIndex: 20,
        display: "flex",
        flexDirection: "column",
        alignItems: align === "center" ? "center" : "flex-start",
        textAlign: align,
        maxWidth,
        minWidth: 0,
        fontFamily: FONTS.display,
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 8,
          fontSize: compact ? 13 : 14,
          fontWeight: 700,
          letterSpacing: "0.15em",
          textTransform: "uppercase",
          color: kickerColor,
          marginBottom: compact ? 6 : 7,
          opacity: kickerSpring,
          transform: `translateY(${kickerY}px)`,
        }}
      >
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: 999,
            backgroundColor: kickerColor,
            boxShadow: `0 0 10px ${kickerColor}`,
          }}
        />
        <span>{kicker}</span>
      </div>
      <div
        style={{
          fontSize: compact ? 34 : 44,
          fontWeight: 800,
          color: BRAND.textPrimary,
          letterSpacing: "-0.028em",
          lineHeight: 1.12,
          opacity: headlineSpring,
          transform: `translateY(${headlineY}px)`,
          filter: blurPx > 0.2 ? `blur(${blurPx.toFixed(1)}px)` : "none",
        }}
      >
        {headline}
      </div>
    </div>
  );
};

/**
 * 3D perspective camera stage wrapping the Helix app window with smooth
 * zoom/pan/tilt choreography and specular rim lighting.
 */
export interface CinematicStageProps {
  scale?: number;
  translateX?: number;
  translateY?: number;
  rotateX?: number;
  rotateY?: number;
  transformOrigin?: string;
  children: React.ReactNode;
  style?: React.CSSProperties;
}

export const CinematicStage: React.FC<CinematicStageProps> = ({
  scale = 1,
  translateX = 0,
  translateY = 0,
  rotateX = 0,
  rotateY = 0,
  transformOrigin = "50% 50%",
  children,
  style,
}) => {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        minHeight: 0,
        overflow: "hidden",
        borderRadius: 20,
        perspective: 1600,
        ...style,
      }}
    >
      <div
        style={{
          flex: 1,
          display: "flex",
          minHeight: 0,
          transformOrigin,
          transform: `translate3d(${translateX}px, ${translateY}px, 0) scale(${scale}) rotateX(${rotateX}deg) rotateY(${rotateY}deg)`,
          willChange: "transform",
        }}
      >
        {children}
      </div>
    </div>
  );
};

/**
 * Consistent world-class brand outro CTA card for standalone social cuts.
 */
export interface SocialOutroCardProps {
  outroStartFrame: number;
  headline: string;
  subheadline: string;
  badgeText?: string;
  heroVisual: React.ReactNode;
  url?: string;
  platforms?: string;
  /** Boost URL badge size, luminance contrast, and border glow for muted social feeds. */
  highContrastUrl?: boolean;
}

export const SocialOutroCard: React.FC<SocialOutroCardProps> = ({
  outroStartFrame,
  headline,
  subheadline,
  badgeText,
  heroVisual,
  url = "github.com/toolsmith-dev/helix",
  platforms = "Open Source · macOS · Windows · Linux",
  highContrastUrl = false,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { isVertical } = useLayoutMode();
  const safe = useSafeZone();
  const local = Math.max(0, frame - outroStartFrame);

  const fade = interpolate(local, [0, highContrastUrl ? 10 : 20], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const logoSpring = spring({
    frame: local,
    fps,
    config: { damping: 18, stiffness: highContrastUrl ? 130 : 95 },
  });
  const textSpring = spring({
    frame: Math.max(0, local - (highContrastUrl ? 3 : 6)),
    fps,
    config: { damping: 18, stiffness: highContrastUrl ? 140 : 110 },
  });
  const ctaSpring = spring({
    frame: Math.max(0, local - (highContrastUrl ? 7 : 14)),
    fps,
    config: { damping: 18, stiffness: highContrastUrl ? 145 : 120 },
  });

  const breathe = 0.5 + 0.5 * Math.sin(local * 0.08);

  return (
    <AbsoluteFill
      style={{
        opacity: fade,
        paddingTop: safe.top,
        paddingBottom: safe.bottom,
        paddingLeft: safe.left,
        paddingRight: safe.right,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: isVertical ? 22 : 24,
        textAlign: "center",
        fontFamily: FONTS.display,
      }}
    >
      {/* Ambient aura behind logo */}
      <div
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transform: `scale(${0.86 + 0.14 * logoSpring})`,
        }}
      >
        <div
          style={{
            position: "absolute",
            width: isVertical ? 260 : 340,
            height: isVertical ? 260 : 340,
            borderRadius: "50%",
            background:
              "radial-gradient(circle, rgba(0, 217, 255, 0.22) 0%, rgba(16, 185, 129, 0.12) 45%, transparent 72%)",
            filter: "blur(16px)",
            opacity: 0.75 + breathe * 0.25,
            pointerEvents: "none",
          }}
        />
        <div style={{ position: "relative" }}>{heroVisual}</div>
      </div>

      {badgeText && (
        <div
          style={{
            padding: "6px 16px",
            borderRadius: 999,
            backgroundColor: "rgba(0, 217, 255, 0.12)",
            border: "1px solid rgba(0, 217, 255, 0.34)",
            fontFamily: FONTS.mono,
            fontSize: isVertical ? 12.5 : 13.5,
            fontWeight: 600,
            letterSpacing: "0.1em",
            textTransform: "uppercase",
            color: BRAND.electricCyan,
            opacity: textSpring,
            transform: `translateY(${interpolate(textSpring, [0, 1], [14, 0])}px)`,
          }}
        >
          {badgeText}
        </div>
      )}

      <div
        style={{
          fontSize: isVertical ? 54 : 68,
          fontWeight: 800,
          color: BRAND.textPrimary,
          letterSpacing: "-0.035em",
          lineHeight: 1.06,
          maxWidth: isVertical ? 840 : 1000,
          opacity: textSpring,
          transform: `translateY(${interpolate(textSpring, [0, 1], [22, 0])}px)`,
        }}
      >
        {headline}
      </div>

      <div
        style={{
          fontSize: isVertical ? 23 : 27,
          fontWeight: 500,
          color: BRAND.textSecondary,
          maxWidth: isVertical ? 760 : 820,
          lineHeight: 1.4,
          opacity: textSpring,
          transform: `translateY(${interpolate(textSpring, [0, 1], [18, 0])}px)`,
        }}
      >
        {subheadline}
      </div>

      {/* Crisp GitHub CTA Pill + Platform Row */}
      <div
        style={{
          marginTop: 8,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 14,
          opacity: ctaSpring,
          transform: `translateY(${interpolate(ctaSpring, [0, 1], [18, 0])}px)`,
        }}
      >
        <div
          style={{
            padding: highContrastUrl
              ? isVertical
                ? "16px 34px"
                : "18px 42px"
              : isVertical
                ? "13px 28px"
                : "14px 32px",
            borderRadius: 999,
            background: highContrastUrl
              ? "linear-gradient(135deg, rgba(6, 28, 46, 0.96) 0%, rgba(5, 36, 32, 0.96) 100%)"
              : "linear-gradient(135deg, rgba(0, 217, 255, 0.18) 0%, rgba(16, 185, 129, 0.18) 100%)",
            border: highContrastUrl
              ? "2px solid rgba(56, 217, 255, 0.92)"
              : "1px solid rgba(56, 189, 248, 0.55)",
            boxShadow: highContrastUrl
              ? "0 0 46px rgba(0, 217, 255, 0.42), 0 0 20px rgba(16, 185, 129, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.35)"
              : "0 0 36px rgba(0, 217, 255, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.16)",
            fontFamily: FONTS.mono,
            fontSize: highContrastUrl
              ? isVertical
                ? 25
                : 29
              : isVertical
                ? 19
                : 21,
            fontWeight: 800,
            color: highContrastUrl ? "#ffffff" : "#e0f7ff",
            letterSpacing: highContrastUrl ? "0.02em" : "0.01em",
            textShadow: highContrastUrl
              ? "0 0 18px rgba(0, 217, 255, 0.45)"
              : "none",
          }}
        >
          {url}
        </div>
        <div
          style={{
            fontFamily: FONTS.sans,
            fontSize: highContrastUrl
              ? isVertical
                ? 17
                : 18
              : isVertical
                ? 15
                : 16,
            fontWeight: highContrastUrl ? 600 : 500,
            color: highContrastUrl ? BRAND.textSecondary : BRAND.textMuted,
            letterSpacing: "0.05em",
          }}
        >
          {platforms}
        </div>
      </div>
    </AbsoluteFill>
  );
};
