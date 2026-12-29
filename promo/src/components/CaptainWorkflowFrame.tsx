import React from "react";
import { Img, interpolate, staticFile } from "remotion";
import { MousePointer2 } from "lucide-react";
import captainWorkflowManifest from "../../public/media/captain-workflow/manifest.json";

export type CaptainWorkflowVariant = "landscape" | "vertical";

export type CaptainWorkflowViewKey =
  | "advancedTiled"
  | "simpleCaptainClean"
  | "workstreamsDrawer"
  | "wakeupsPopover"
  | "unifiedInbox"
  | "alertJumpHighlight"
  | "alertResolved"
  | "milestoneCard"
  | "milestoneAcknowledged"
  | "diffViewer"
  | "prReadyToMerge"
  | "prMerged";

export type CaptainWorkflowTargetKey =
  | "simpleToggle"
  | "advancedToggle"
  | "composer"
  | "alertCard"
  | "workstreamsBtn"
  | "workstreamsDrawer"
  | "wakeupsPill"
  | "wakeupsPopover"
  | "needsAttentionBtn"
  | "inboxNavBtn"
  | "inboxJumpBtn"
  | "inboxSnoozeBtn"
  | "alertDecisionPill"
  | "milestoneCta"
  | "milestoneWorkstreamBtn"
  | "sidePanelBtn"
  | "prsNavBtn"
  | "prMergeBtn";

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

export type CaptainWorkflowMood = "chaos" | "bliss" | "alert" | "milestone";

export const CAPTAIN_WORKFLOW_MANIFEST = captainWorkflowManifest;

export function getCaptainWorkflowSrc(
  variant: CaptainWorkflowVariant,
  view: CaptainWorkflowViewKey,
): string {
  const captures = CAPTAIN_WORKFLOW_MANIFEST[variant].captures as Record<
    string,
    string | undefined
  >;
  const file =
    captures[view] ??
    captures.prReadyToMerge ??
    captures.simpleCaptainClean ??
    "";
  return staticFile(`media/captain-workflow/${file}`);
}

export function getCaptainWorkflowTypingSrc(
  variant: CaptainWorkflowVariant,
  index: number,
): string {
  const frames = CAPTAIN_WORKFLOW_MANIFEST[variant].typingFrames;
  const clamped = Math.max(0, Math.min(frames.length - 1, Math.round(index)));
  return staticFile(`media/captain-workflow/${frames[clamped]}`);
}

export function isWakeupsPillCoveredByDrawer(
  variant: CaptainWorkflowVariant,
): boolean {
  const spec = CAPTAIN_WORKFLOW_MANIFEST[variant] as Record<string, unknown>;
  return Boolean(spec.wakeupsPillCoveredByDrawer);
}

export function getCaptainWorkflowTargetRect(
  variant: CaptainWorkflowVariant,
  target: CaptainWorkflowTargetKey,
  isSimpleMode = false,
): NormalizedRect | null {
  const spec = CAPTAIN_WORKFLOW_MANIFEST[variant];
  if (target === "simpleToggle") {
    return isSimpleMode
      ? spec.simpleModeToggleRects.simple
      : spec.toggleRects.simple;
  }
  if (target === "advancedToggle") {
    return isSimpleMode
      ? spec.simpleModeToggleRects.advanced
      : spec.toggleRects.advanced;
  }
  const targets = spec.targets as Record<
    string,
    NormalizedRect | null | undefined
  >;
  const rect = targets[target];
  return rect ?? null;
}

export function getCaptainWorkflowTransformOrigin(
  variant: CaptainWorkflowVariant,
  target: CaptainWorkflowTargetKey,
  isSimpleMode = false,
): string {
  const rect = getCaptainWorkflowTargetRect(variant, target, isSimpleMode);
  if (!rect) return "50% 50%";
  return `${(rect.cx * 100).toFixed(2)}% ${(rect.cy * 100).toFixed(2)}%`;
}

export interface CaptainWorkflowFrameProps {
  variant: CaptainWorkflowVariant;
  /** Primary captured Helix UI state to display. */
  view: CaptainWorkflowViewKey;
  /** Optional override image src (e.g., live typing frame). */
  customSrc?: string;
  /** Optional second view crossfaded smoothly on top (0..1). */
  overlayView?: CaptainWorkflowViewKey;
  overlayOpacity?: number;
  /** Whether the currently visible screenshot is in Simple Mode. */
  isSimpleMode?: boolean;
  /** Accent border mood (chaos amber, bliss cyan, alert amber-cyan, milestone emerald). */
  mood?: CaptainWorkflowMood;
  /** Highlight focus ring around the active click target. */
  highlightTarget?: CaptainWorkflowTargetKey | null;
  highlightIntensity?: number;
  highlightColor?: string;
  /** Optional persistent luminous glow frame around a hero UI element. */
  glowTarget?: CaptainWorkflowTargetKey | null;
  glowIntensity?: number;
  glowColor?: string;
  /** Optional subtle periphery dim spotlight centered on a focused target/region. */
  dimTarget?: CaptainWorkflowTargetKey | null;
  dimIntensity?: number;
  dimRadius?: { rx: number; ry: number };
  /** Animated cursor gliding from `cursorFrom` to `cursorTarget`. */
  cursorOpacity?: number;
  cursorProgress?: number;
  cursorFrom?: { x: number; y: number };
  cursorTarget?: CaptainWorkflowTargetKey | null;
  cursorPressScale?: number;
  /** Tactile click ripple expanding from `rippleTarget`. */
  rippleProgress?: number;
  rippleTarget?: CaptainWorkflowTargetKey | null;
  rippleColor?: string;
  rippleMaxDiameter?: number;
  /** Optional extra overlay children positioned inside the exact UI frame. */
  children?: React.ReactNode;
}

/**
 * Renders 2x Retina screenshots captured from the live Helix app under
 * `--scenario captain-workflow` inside a borderless, padding-free aspect-ratio
 * box (`objectFit: "fill"`) so every normalized bounding box in `manifest.json`
 * aligns pixel-for-pixel (0.0px error) with zero cropping or CSS border shift.
 */
export const CaptainWorkflowFrame: React.FC<CaptainWorkflowFrameProps> = ({
  variant,
  view,
  customSrc,
  overlayView,
  overlayOpacity = 0,
  isSimpleMode = false,
  mood = "bliss",
  highlightTarget = null,
  highlightIntensity = 0,
  highlightColor = "#38bdf8",
  glowTarget = null,
  glowIntensity = 0,
  glowColor = "#00d9ff",
  dimTarget = null,
  dimIntensity = 0,
  dimRadius = { rx: 38, ry: 34 },
  cursorOpacity = 0,
  cursorProgress = 0,
  cursorFrom = { x: 0.62, y: 0.36 },
  cursorTarget = null,
  cursorPressScale = 1,
  rippleProgress = 0,
  rippleTarget = null,
  rippleColor = "#00d9ff",
  rippleMaxDiameter = 420,
  children,
}) => {
  const spec = CAPTAIN_WORKFLOW_MANIFEST[variant];
  const aspectRatio = spec.width / spec.height;

  const targetRect = cursorTarget
    ? getCaptainWorkflowTargetRect(variant, cursorTarget, isSimpleMode)
    : null;
  const highlightRect = highlightTarget
    ? getCaptainWorkflowTargetRect(variant, highlightTarget, isSimpleMode)
    : null;
  const glowRect = glowTarget
    ? getCaptainWorkflowTargetRect(variant, glowTarget, isSimpleMode)
    : null;
  const dimRect = dimTarget
    ? getCaptainWorkflowTargetRect(variant, dimTarget, isSimpleMode)
    : null;
  const rippleRect = rippleTarget
    ? getCaptainWorkflowTargetRect(variant, rippleTarget, isSimpleMode)
    : null;

  const borderColor =
    mood === "chaos"
      ? "rgba(245, 158, 11, 0.44)"
      : mood === "alert"
        ? "rgba(245, 158, 11, 0.48)"
        : mood === "milestone"
          ? "rgba(16, 185, 129, 0.48)"
          : "rgba(56, 189, 248, 0.38)";

  const shadow =
    mood === "chaos"
      ? "0 28px 90px rgba(0, 0, 0, 0.72), 0 0 36px rgba(245, 158, 11, 0.14)"
      : mood === "alert"
        ? "0 32px 100px rgba(245, 158, 11, 0.18), 0 0 0 1px rgba(255,255,255,0.05)"
        : mood === "milestone"
          ? "0 34px 110px rgba(16, 185, 129, 0.2), 0 0 0 1px rgba(255,255,255,0.05)"
          : "0 36px 115px rgba(0, 217, 255, 0.18), 0 0 0 1px rgba(255,255,255,0.05)";

  const cursorX = targetRect
    ? interpolate(cursorProgress, [0, 1], [cursorFrom.x, targetRect.cx], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      })
    : cursorFrom.x;
  const cursorY = targetRect
    ? interpolate(cursorProgress, [0, 1], [cursorFrom.y, targetRect.cy], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      })
    : cursorFrom.y;

  const cursorSize = variant === "vertical" ? 26 : 30;
  // In Lucide MousePointer2 (viewBox 0 0 24 24), the exact arrow tip sits at (4, 4)
  const tipOffsetPx = Number(((4 / 24) * cursorSize).toFixed(2));
  const frameRadius = variant === "vertical" ? 22 : 18;

  return (
    <div
      style={{
        flex: 1,
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        minHeight: 0,
      }}
    >
      <div
        style={{
          position: "relative",
          aspectRatio: `${aspectRatio}`,
          height: "100%",
          width: "auto",
          maxWidth: "100%",
          maxHeight: "100%",
          borderRadius: frameRadius,
          overflow: "hidden",
          backgroundColor: "#060a13",
          boxShadow: shadow,
          boxSizing: "border-box",
        }}
      >
        {/* Base Real Helix Screenshot — 1:1 exact fill of the aspect-locked coordinate box */}
        <Img
          src={customSrc ?? getCaptainWorkflowSrc(variant, view)}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "fill",
            display: "block",
          }}
        />

        {/* Optional Smooth Crossfade Overlay Screenshot */}
        {overlayView && overlayOpacity > 0.005 && (
          <Img
            src={getCaptainWorkflowSrc(variant, overlayView)}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "fill",
              display: "block",
              opacity: overlayOpacity,
            }}
          />
        )}

        {/* Subtle Periphery Dim / Soft Vignette centered on active hero focus region */}
        {dimRect && dimIntensity > 0.01 && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: `radial-gradient(ellipse ${dimRadius.rx}% ${dimRadius.ry}% at ${(dimRect.cx * 100).toFixed(2)}% ${(dimRect.cy * 100).toFixed(2)}%, transparent 0%, transparent 56%, rgba(2, 6, 14, ${(0.46 * dimIntensity).toFixed(3)}) 100%)`,
              pointerEvents: "none",
              zIndex: 6,
            }}
          />
        )}

        {/* Persistent Luminous Callout Glow Ring (0px drift, border-box centered) */}
        {glowRect && glowIntensity > 0.02 && (
          <div
            style={{
              position: "absolute",
              left: `${(glowRect.x - 0.003) * 100}%`,
              top: `${(glowRect.y - 0.004) * 100}%`,
              width: `${(glowRect.w + 0.006) * 100}%`,
              height: `${(glowRect.h + 0.008) * 100}%`,
              boxSizing: "border-box",
              borderRadius: 10,
              border: `2.5px solid ${glowColor}`,
              boxShadow: `0 0 ${18 + glowIntensity * 22}px ${glowColor}aa, 0 0 ${6 + glowIntensity * 8}px ${glowColor}cc, inset 0 0 12px ${glowColor}34`,
              opacity: glowIntensity,
              pointerEvents: "none",
              zIndex: 7,
            }}
          />
        )}

        {/* Luminous Focus Ring over Active Cursor Target (0px drift, border-box centered) */}
        {highlightRect && highlightIntensity > 0.02 && (
          <div
            style={{
              position: "absolute",
              left: `${(highlightRect.x - 0.0025) * 100}%`,
              top: `${(highlightRect.y - 0.0035) * 100}%`,
              width: `${(highlightRect.w + 0.005) * 100}%`,
              height: `${(highlightRect.h + 0.007) * 100}%`,
              boxSizing: "border-box",
              borderRadius: 10,
              border: `2.5px solid ${highlightColor}`,
              backgroundColor:
                cursorPressScale < 0.96 ? `${highlightColor}2a` : "transparent",
              boxShadow: `0 0 ${14 + highlightIntensity * 18}px ${highlightColor}99, inset 0 0 10px ${highlightColor}40`,
              opacity: highlightIntensity,
              transform: `scale(${cursorPressScale})`,
              pointerEvents: "none",
              zIndex: 8,
            }}
          />
        )}

        {/* Tactile Click Ripple expanding from exact manifest target center */}
        {rippleRect && rippleProgress > 0 && rippleProgress < 1 && (
          <div
            style={{
              position: "absolute",
              left: `${rippleRect.cx * 100}%`,
              top: `${rippleRect.cy * 100}%`,
              width: 52 + rippleProgress * rippleMaxDiameter,
              height: 52 + rippleProgress * rippleMaxDiameter,
              borderRadius: "50%",
              transform: "translate(-50%, -50%)",
              border: `2px solid ${rippleColor}cc`,
              background: `radial-gradient(circle, ${rippleColor}44 0%, ${rippleColor}16 44%, transparent 72%)`,
              opacity: 1 - rippleProgress,
              pointerEvents: "none",
              zIndex: 10,
            }}
          />
        )}

        {/* Animated Cursor with arrow tip pinned dead-center on exact target (cx, cy) */}
        {targetRect && cursorOpacity > 0.01 && (
          <div
            style={{
              position: "absolute",
              left: `${cursorX * 100}%`,
              top: `${cursorY * 100}%`,
              opacity: cursorOpacity,
              transformOrigin: `${tipOffsetPx}px ${tipOffsetPx}px`,
              transform: `translate(-${tipOffsetPx}px, -${tipOffsetPx}px) scale(${cursorPressScale})`,
              pointerEvents: "none",
              filter: "drop-shadow(0 8px 18px rgba(0,0,0,0.85))",
              zIndex: 14,
            }}
          >
            <MousePointer2
              size={cursorSize}
              fill="#ffffff"
              color="#0f172a"
              strokeWidth={1.75}
            />
          </div>
        )}

        {children}

        {/* Decorative Frame Border overlay (zero effect on inner image/overlay coordinate math) */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            borderRadius: frameRadius,
            border: `1.5px solid ${borderColor}`,
            boxSizing: "border-box",
            pointerEvents: "none",
            zIndex: 20,
          }}
        />
      </div>
    </div>
  );
};
