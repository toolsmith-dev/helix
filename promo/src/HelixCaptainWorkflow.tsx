import React from "react";
import {
  AbsoluteFill,
  Audio,
  Easing,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { CheckCircle2, Clock, GitMerge, Loader2 } from "lucide-react";
import {
  BRAND,
  CAPTAIN_WORKFLOW_CUES,
  CAPTAIN_WORKFLOW_DURATION_FRAMES,
  PromoFormat,
  getCaptainWorkflowSection,
} from "./design/tokens";
import { FONTS } from "./design/fonts";
import {
  CinematicBackdrop,
  CinematicStage,
  EditorialCaption,
  SocialOutroCard,
  useLayoutMode,
  useSafeZone,
} from "./components/SharedMotion";
import { HelixLogo } from "./components/HelixLogo";
import {
  CaptainWorkflowFrame,
  CaptainWorkflowMood,
  CaptainWorkflowTargetKey,
  CaptainWorkflowVariant,
  CaptainWorkflowViewKey,
  getCaptainWorkflowTargetRect,
  getCaptainWorkflowTransformOrigin,
  isWakeupsPillCoveredByDrawer,
} from "./components/CaptainWorkflowFrame";

export const CAPTAIN_WORKFLOW_FRAMES = CAPTAIN_WORKFLOW_DURATION_FRAMES; // 930f / 31.0s

export interface HelixCaptainWorkflowProps {
  format?: PromoFormat;
  enableAudio?: boolean;
}

interface CursorAction {
  startFrame: number;
  clickFrame: number;
  endFrame: number;
  target: CaptainWorkflowTargetKey;
  from: { x: number; y: number };
  rippleColor: string;
  rippleDiameter: number;
  highlightColor: string;
}

function computePressScale(frame: number, clickFrame: number): number {
  const delta = frame - clickFrame;
  if (delta < 0 || delta >= 9) return 1;
  return interpolate(delta, [0, 2, 5, 9], [1, 0.86, 1.06, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
}

function computeFocusEnvelope(
  frame: number,
  inStart: number,
  inEnd: number,
  outStart: number,
  outEnd: number,
): number {
  if (frame < inStart || frame > outEnd) return 0;
  if (frame < inEnd) {
    return interpolate(frame, [inStart, inEnd], [0, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: Easing.inOut(Easing.cubic),
    });
  }
  if (frame > outStart) {
    return interpolate(frame, [outStart, outEnd], [1, 0], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: Easing.out(Easing.cubic),
    });
  }
  return 1;
}

export const HelixCaptainWorkflow: React.FC<HelixCaptainWorkflowProps> = ({
  enableAudio = true,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const layout = useLayoutMode();
  const safe = useSafeZone();
  const variant: CaptainWorkflowVariant = layout.isVertical
    ? "vertical"
    : "landscape";

  const { cues } = CAPTAIN_WORKFLOW_CUES;

  // 5-Act linear section boundaries driven directly from cues.json
  const secHook = getCaptainWorkflowSection("hook"); // 0 - 135f (0.0s - 4.5s)
  const secDecision = getCaptainWorkflowSection("decision"); // 135 - 345f (4.5s - 11.5s)
  const secWorkstreams = getCaptainWorkflowSection("workstreamsWakeups"); // 345 - 555f (11.5s - 18.5s)
  const secMilestone = getCaptainWorkflowSection("milestoneMerge"); // 555 - 825f (18.5s - 27.5s)
  const secOutro = getCaptainWorkflowSection("outro"); // 825 - 930f (27.5s - 31.0s)

  // Act 1: Chaos -> Calm
  const CHAOS_ALERT_1 = cues.chaosAlert1.frame; // 18
  const CHAOS_ALERT_2 = cues.chaosAlert2.frame; // 42
  const CURSOR_TO_SIMPLE = cues.cursorToSimple.frame; // 57
  const BREATH_MUTE = cues.breathMute.frame; // 78
  const SIMPLE_TOGGLE_CLICK = cues.simpleToggleClick.frame; // 90
  const BLISS_BLOOM = cues.blissBloom.frame; // 99

  // Act 2: One Decision, 1 Click + Payoff Hold
  const DECISION_FOCUS = cues.decisionFocusReveal.frame; // 174
  const ALERT_DECISION_CLICK = cues.alertDecisionClick.frame; // 222
  const ALERT_RESOLVED = cues.alertResolvedChime.frame; // 228

  // Act 3: Workstreams + 0-Token Wakeups
  const WORKSTREAMS_CLICK = cues.workstreamsClick.frame; // 357
  const WORKSTREAMS_OPEN = cues.workstreamsDrawerOpen.frame; // 363
  const WAKEUPS_CLICK = cues.wakeupsClick.frame; // 444
  const WAKEUPS_OPEN = cues.wakeupsPopoverOpen.frame; // 450

  // Act 4: Green CI -> Diff -> 1-Click PR Merge + Payoff Hold
  const CI_CHECKS_GREEN = cues.ciChecksGreen.frame; // 588
  const DIFF_VIEWER_OPEN = cues.diffViewerOpen.frame; // 636
  const PR_MERGE_REVEAL = cues.prMergeReveal.frame; // 690
  const PR_MERGE_CLICK = cues.prMergeClick.frame; // 738
  const PR_MERGED_CHIME = cues.prMergedChime.frame; // 744

  // Act 5: Sharpened Brand Outro (full 3.5s clean hold with smooth overlap)
  const OUTRO_SCALE_OUT = secOutro.startFrame; // 825
  const APP_EXIT_FRAMES = 9;

  const appExitProgress = interpolate(
    frame,
    [OUTRO_SCALE_OUT, OUTRO_SCALE_OUT + APP_EXIT_FRAMES],
    [0, 1],
    {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: Easing.in(Easing.cubic),
    },
  );
  const appOpacity = 1 - appExitProgress;
  const appExitScale = 1 - 0.05 * appExitProgress;
  const outroStartFrame = OUTRO_SCALE_OUT + 4; // 829f — zero blank frames
  const showOutro = frame >= outroStartFrame;

  // -------------------------------------------------------------------------
  // Active UI Screenshot & Smooth Cause-and-Effect State Machine
  // -------------------------------------------------------------------------
  const isChaos = frame < SIMPLE_TOGGLE_CLICK;
  const isSimpleMode =
    !isChaos && (frame < DIFF_VIEWER_OPEN || frame >= PR_MERGE_REVEAL);
  const wakeupsHiddenOnDrawer = isWakeupsPillCoveredByDrawer(variant);

  let view: CaptainWorkflowViewKey = "advancedTiled";
  let overlayView: CaptainWorkflowViewKey | undefined;
  let overlayOpacity = 0;

  if (frame < SIMPLE_TOGGLE_CLICK) {
    view = "advancedTiled";
  } else if (frame < ALERT_RESOLVED) {
    // Same exact settled DOM screenshot where alertCard & alertDecisionPill were measured (0px drift!)
    view = "simpleCaptainClean";
    if (frame >= ALERT_DECISION_CLICK) {
      overlayView = "alertResolved";
      overlayOpacity = interpolate(
        frame,
        [ALERT_DECISION_CLICK, ALERT_RESOLVED],
        [0, 1],
        {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: Easing.out(Easing.cubic),
        },
      );
    }
  } else if (frame < WORKSTREAMS_OPEN) {
    // Generous breathing room on resolved emerald state, then cursor glides to Workstreams
    view = "alertResolved";
  } else if (frame < WAKEUPS_OPEN) {
    // On narrow vertical viewports where the drawer sheet covers the header wakeups pill,
    // cleanly dismiss the sheet right as the cursor approaches wakeupsPill so the click lands visibly on the button.
    if (wakeupsHiddenOnDrawer && frame >= WAKEUPS_CLICK - 18) {
      view = "alertResolved";
    } else {
      view = "workstreamsDrawer";
    }
  } else if (frame < secMilestone.startFrame) {
    view = "wakeupsPopover";
  } else if (frame < DIFF_VIEWER_OPEN) {
    view = "milestoneCard";
    if (frame >= CI_CHECKS_GREEN) {
      overlayView = "milestoneAcknowledged";
      overlayOpacity = interpolate(
        frame,
        [CI_CHECKS_GREEN, CI_CHECKS_GREEN + 10],
        [0, 1],
        {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: Easing.out(Easing.cubic),
        },
      );
    }
  } else if (frame < PR_MERGE_REVEAL) {
    view = "diffViewer";
  } else if (frame < PR_MERGED_CHIME) {
    // Exact settled DOM screenshot where prMergeBtn was measured (0px drift!)
    view = "prReadyToMerge";
    if (frame >= PR_MERGE_CLICK) {
      overlayView = "prMerged";
      overlayOpacity = interpolate(
        frame,
        [PR_MERGE_CLICK, PR_MERGED_CHIME],
        [0, 1],
        {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: Easing.out(Easing.cubic),
        },
      );
    }
  } else {
    // Generous 2.7s payoff hold on vibrant Merged confirmation state
    view = "prMerged";
  }

  // -------------------------------------------------------------------------
  // Tactile Cursor Choreography (exact manifest.json normalized targets)
  // -------------------------------------------------------------------------
  const workstreamsRect = getCaptainWorkflowTargetRect(
    variant,
    "workstreamsBtn",
    true,
  );
  const prMergeBtnRect = getCaptainWorkflowTargetRect(variant, "prMergeBtn", true);
  const mergeClickTarget: CaptainWorkflowTargetKey = prMergeBtnRect
    ? "prMergeBtn"
    : "milestoneCta";

  const cursorActions: CursorAction[] = [
    {
      startFrame: CURSOR_TO_SIMPLE,
      clickFrame: SIMPLE_TOGGLE_CLICK,
      endFrame: SIMPLE_TOGGLE_CLICK + 12,
      target: "simpleToggle",
      from: { x: 0.56, y: 0.36 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 1800,
      highlightColor: BRAND.cyan,
    },
    {
      startFrame: ALERT_DECISION_CLICK - 22,
      clickFrame: ALERT_DECISION_CLICK,
      endFrame: ALERT_RESOLVED + 8,
      target: "alertDecisionPill",
      from: { x: 0.58, y: 0.64 },
      rippleColor: BRAND.emerald,
      rippleDiameter: 480,
      highlightColor: BRAND.amber,
    },
    {
      startFrame: WORKSTREAMS_CLICK - 14,
      clickFrame: WORKSTREAMS_CLICK,
      endFrame: WORKSTREAMS_OPEN + 8,
      target: "workstreamsBtn",
      from: { x: 0.52, y: 0.38 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 380,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: WAKEUPS_CLICK - 16,
      clickFrame: WAKEUPS_CLICK,
      endFrame: WAKEUPS_OPEN + 8,
      target: "wakeupsPill",
      from: workstreamsRect
        ? { x: workstreamsRect.cx, y: workstreamsRect.cy }
        : { x: 0.82, y: 0.12 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 380,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: PR_MERGE_CLICK - 20,
      clickFrame: PR_MERGE_CLICK,
      endFrame: PR_MERGED_CHIME + 10,
      target: mergeClickTarget,
      from: { x: 0.52, y: 0.54 },
      rippleColor: BRAND.emerald,
      rippleDiameter: 540,
      highlightColor: BRAND.emerald,
    },
  ];

  const activeAction =
    cursorActions.find(
      (a) => frame >= a.startFrame - 3 && frame <= a.endFrame + 10,
    ) ?? null;

  const cursorTarget: CaptainWorkflowTargetKey | null = activeAction
    ? activeAction.target
    : null;
  const cursorFrom = activeAction ? activeAction.from : { x: 0.6, y: 0.36 };
  const cursorProgress = activeAction
    ? interpolate(
        frame,
        [activeAction.startFrame, activeAction.clickFrame - 2],
        [0, 1],
        {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: Easing.inOut(Easing.cubic),
        },
      )
    : 0;
  const cursorOpacity = activeAction
    ? interpolate(
        frame,
        [
          activeAction.startFrame - 3,
          activeAction.startFrame + 4,
          activeAction.clickFrame + 5,
          activeAction.endFrame,
        ],
        [0, 1, 1, 0],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
      )
    : 0;
  const cursorPressScale = activeAction
    ? computePressScale(frame, activeAction.clickFrame)
    : 1;

  const rippleDuration =
    activeAction?.target === "simpleToggle" ? 22 : 16;
  const rippleProgress = activeAction
    ? interpolate(
        frame,
        [activeAction.clickFrame, activeAction.clickFrame + rippleDuration],
        [0, 1],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
      )
    : 0;

  const highlightIntensity = activeAction
    ? interpolate(
        frame,
        [
          activeAction.startFrame + 4,
          activeAction.clickFrame - 2,
          activeAction.clickFrame + 12,
        ],
        [0, 0.96, 0],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
      )
    : 0;

  // -------------------------------------------------------------------------
  // Persistent Luminous Callout Glow Rings (0px aligned to exact targets)
  // -------------------------------------------------------------------------
  const glowPulse = 0.8 + 0.2 * Math.sin(frame * 0.22);
  let glowTarget: CaptainWorkflowTargetKey | null = null;
  let glowIntensity = 0;
  let glowColor: string = BRAND.electricCyan;

  if (frame >= DECISION_FOCUS && frame < ALERT_RESOLVED) {
    glowTarget = "alertDecisionPill";
    glowIntensity =
      computeFocusEnvelope(
        frame,
        DECISION_FOCUS,
        DECISION_FOCUS + 12,
        ALERT_DECISION_CLICK + 2,
        ALERT_RESOLVED,
      ) * glowPulse;
    glowColor = BRAND.amber;
  } else if (frame >= WAKEUPS_OPEN && frame < secMilestone.startFrame - 2) {
    glowTarget = "wakeupsPopover";
    glowIntensity =
      computeFocusEnvelope(
        frame,
        WAKEUPS_OPEN,
        WAKEUPS_OPEN + 12,
        secMilestone.startFrame - 12,
        secMilestone.startFrame - 2,
      ) * glowPulse;
    glowColor = BRAND.electricCyan;
  } else if (frame >= PR_MERGE_REVEAL && frame < PR_MERGED_CHIME + 8) {
    glowTarget = mergeClickTarget;
    glowIntensity =
      computeFocusEnvelope(
        frame,
        PR_MERGE_REVEAL,
        PR_MERGE_REVEAL + 12,
        PR_MERGE_CLICK + 2,
        PR_MERGED_CHIME + 8,
      ) * glowPulse;
    glowColor = BRAND.emerald;
  }

  // -------------------------------------------------------------------------
  // Dynamic Camera Zooms (1.35x-1.46x) + Subtle Periphery Dim
  // -------------------------------------------------------------------------
  const hookDrift =
    frame < CURSOR_TO_SIMPLE
      ? interpolate(frame, [0, CURSOR_TO_SIMPLE], [0.0, 0.04], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 0;

  const toggleFocus = computeFocusEnvelope(
    frame,
    CURSOR_TO_SIMPLE,
    SIMPLE_TOGGLE_CLICK,
    SIMPLE_TOGGLE_CLICK + 2,
    BLISS_BLOOM + 18,
  );
  const decisionFocus = computeFocusEnvelope(
    frame,
    secDecision.startFrame + 6,
    DECISION_FOCUS + 4,
    secWorkstreams.startFrame - 24,
    secWorkstreams.startFrame - 4,
  );
  const workstreamsFocus = computeFocusEnvelope(
    frame,
    WORKSTREAMS_OPEN,
    WORKSTREAMS_OPEN + 16,
    WAKEUPS_CLICK - 18,
    WAKEUPS_CLICK - 2,
  );
  const wakeupsFocus = computeFocusEnvelope(
    frame,
    WAKEUPS_OPEN,
    WAKEUPS_OPEN + 16,
    secMilestone.startFrame - 16,
    secMilestone.startFrame - 2,
  );
  const ciFlipFocus = computeFocusEnvelope(
    frame,
    secMilestone.startFrame,
    secMilestone.startFrame + 16,
    DIFF_VIEWER_OPEN - 10,
    DIFF_VIEWER_OPEN,
  );
  const diffFocus = computeFocusEnvelope(
    frame,
    DIFF_VIEWER_OPEN,
    DIFF_VIEWER_OPEN + 14,
    PR_MERGE_REVEAL - 8,
    PR_MERGE_REVEAL,
  );
  const prMergeFocus = computeFocusEnvelope(
    frame,
    PR_MERGE_REVEAL,
    PR_MERGE_REVEAL + 16,
    OUTRO_SCALE_OUT - 6,
    OUTRO_SCALE_OUT + 4,
  );

  // Gentle continuous breathing so no frame is ever frozen
  const kenBurnsWave = 0.012 * Math.sin(frame * 0.05);
  let transformOrigin = "50% 50%";
  let zoomAmount = hookDrift;
  let dimTarget: CaptainWorkflowTargetKey | null = null;
  let dimIntensity = 0;
  let dimRadius = { rx: 40, ry: 36 };

  if (toggleFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "simpleToggle",
      !isChaos,
    );
    zoomAmount = toggleFocus * (layout.isVertical ? 0.36 : 0.42);
    dimTarget = "simpleToggle";
    dimIntensity = toggleFocus * (isChaos ? 0.85 : 0.25);
    dimRadius = { rx: 28, ry: 22 };
  } else if (decisionFocus > 0.001) {
    const decisionOriginTarget: CaptainWorkflowTargetKey =
      getCaptainWorkflowTargetRect(variant, "alertCard", true)
        ? "alertCard"
        : "alertDecisionPill";
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      decisionOriginTarget,
      true,
    );
    zoomAmount =
      decisionFocus * (layout.isVertical ? 0.26 : 0.42) + kenBurnsWave;
    dimTarget = decisionOriginTarget;
    dimIntensity = decisionFocus * 0.85;
    dimRadius = layout.isVertical ? { rx: 56, ry: 32 } : { rx: 46, ry: 34 };
  } else if (workstreamsFocus > 0.001) {
    const wsTarget: CaptainWorkflowTargetKey = getCaptainWorkflowTargetRect(
      variant,
      "workstreamsDrawer",
      true,
    )
      ? "workstreamsDrawer"
      : "workstreamsBtn";
    transformOrigin = getCaptainWorkflowTransformOrigin(variant, wsTarget, true);
    zoomAmount =
      workstreamsFocus * (layout.isVertical ? 0.16 : 0.35) + kenBurnsWave;
    dimTarget = wsTarget;
    dimIntensity = workstreamsFocus * 0.72;
    dimRadius = layout.isVertical ? { rx: 64, ry: 52 } : { rx: 34, ry: 54 };
  } else if (wakeupsFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "wakeupsPopover",
      true,
    );
    zoomAmount =
      wakeupsFocus * (layout.isVertical ? 0.26 : 0.42) + kenBurnsWave;
    dimTarget = "wakeupsPopover";
    dimIntensity = wakeupsFocus * 0.82;
    dimRadius = layout.isVertical ? { rx: 56, ry: 36 } : { rx: 36, ry: 38 };
  } else if (ciFlipFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "milestoneCta",
      true,
    );
    zoomAmount =
      ciFlipFocus * (layout.isVertical ? 0.20 : 0.32) + kenBurnsWave;
    dimTarget = "milestoneCta";
    dimIntensity = ciFlipFocus * 0.55;
    dimRadius = { rx: 48, ry: 38 };
  } else if (diffFocus > 0.001) {
    transformOrigin = layout.isVertical ? "50% 44%" : "72% 48%";
    zoomAmount =
      diffFocus * (layout.isVertical ? 0.16 : 0.26) +
      interpolate(frame, [DIFF_VIEWER_OPEN, PR_MERGE_REVEAL], [0, 0.05], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      });
  } else if (prMergeFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      mergeClickTarget,
      true,
    );
    zoomAmount =
      prMergeFocus * (layout.isVertical ? 0.30 : 0.45) + kenBurnsWave;
    dimTarget = mergeClickTarget;
    dimIntensity = prMergeFocus * 0.86;
    dimRadius = layout.isVertical ? { rx: 54, ry: 36 } : { rx: 42, ry: 34 };
  }

  const stageScale = Math.max(1, 1 + zoomAmount) * appExitScale;
  const stageRotateX =
    !isChaos && frame < OUTRO_SCALE_OUT ? 0.8 * (1 - toggleFocus) : 0;

  // Chaos micro-shake on alert hits before breath mute
  let shakeX = 0;
  if (isChaos && frame < BREATH_MUTE) {
    for (const af of [CHAOS_ALERT_1, CHAOS_ALERT_2]) {
      const d = frame - af;
      if (d >= 0 && d < 6) {
        shakeX += Math.sin(d * 2.5) * (1 - d / 6) * 2.6;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Mood, Backdrop Colors & Locked Editorial Captions per Act (5 Linear Acts)
  // -------------------------------------------------------------------------
  let mood: CaptainWorkflowMood = "bliss";
  let primaryGlow: string = BRAND.emerald;
  let secondaryGlow: string = BRAND.electricCyan;
  let kicker = "ADVANCED MODE · 4 TILED PANES + ALERTS";
  let headline = "Running 5 agents shouldn't feel like babysitting tabs.";
  let kickerColor: string = BRAND.amber;
  let sectionStartFrame = secHook.startFrame;

  if (frame < secDecision.startFrame) {
    mood = isChaos ? "chaos" : "bliss";
    primaryGlow = isChaos ? BRAND.amber : BRAND.emerald;
    secondaryGlow = isChaos ? BRAND.rose : BRAND.electricCyan;
    kicker = !isChaos
      ? "CALM CAPTAIN MODE"
      : frame >= BREATH_MUTE
        ? "ONE CLICK TO SIMPLE MODE"
        : "ADVANCED MODE · 4 TILED PANES + ALERTS";
    headline = "Running 5 agents shouldn't feel like babysitting tabs.";
    kickerColor = !isChaos
      ? BRAND.emerald
      : frame >= BREATH_MUTE
        ? BRAND.electricCyan
        : BRAND.amber;
    sectionStartFrame = secHook.startFrame;
  } else if (frame < secWorkstreams.startFrame) {
    mood = frame >= ALERT_RESOLVED ? "milestone" : "alert";
    primaryGlow = frame >= ALERT_RESOLVED ? BRAND.emerald : BRAND.amber;
    secondaryGlow = BRAND.electricCyan;
    kicker =
      frame >= ALERT_RESOLVED
        ? "✓ RESOLVED IN ONE CLICK"
        : "DECISION NEEDED · CAPTAIN CONTEXT";
    headline = "Only surface what needs you — unblock in one click.";
    kickerColor = frame >= ALERT_RESOLVED ? BRAND.emerald : BRAND.amber;
    sectionStartFrame = secDecision.startFrame;
  } else if (frame < secMilestone.startFrame) {
    mood = "bliss";
    primaryGlow = BRAND.electricCyan;
    secondaryGlow = frame >= WAKEUPS_OPEN ? BRAND.emerald : BRAND.cobaltStrong;
    kicker =
      frame >= WAKEUPS_OPEN
        ? "0-TOKEN WAKEUPS · ZERO POLLING WASTE"
        : "ACTIVE WORKSTREAMS · STANDARD & TEAMWORK";
    headline = "5 workstreams in one glance. 0-token wakeups watch CI.";
    kickerColor = BRAND.electricCyan;
    sectionStartFrame = secWorkstreams.startFrame;
  } else {
    mood = frame >= CI_CHECKS_GREEN ? "milestone" : "alert";
    primaryGlow = frame >= CI_CHECKS_GREEN ? BRAND.emerald : BRAND.amber;
    secondaryGlow = BRAND.electricCyan;
    kicker =
      frame >= PR_MERGED_CHIME
        ? "✓ PR #412 · MERGED INTO MAIN"
        : frame >= PR_MERGE_REVEAL
          ? "1-CLICK PR MERGE"
          : frame >= DIFF_VIEWER_OPEN
            ? "SIDE-PANEL BRANCH DIFF"
            : frame >= CI_CHECKS_GREEN
              ? "✓ 5/5 CHECKS PASSED"
              : "CI RUNNING · 0-TOKEN WAKEUP";
    headline = "Checks green. Diff reviewed. Merged in one click.";
    kickerColor = frame >= CI_CHECKS_GREEN ? BRAND.emerald : BRAND.amber;
    sectionStartFrame = secMilestone.startFrame;
  }

  // -------------------------------------------------------------------------
  // Hero Cause-and-Effect Animated Overlays (with generous payoff breathing room)
  // -------------------------------------------------------------------------
  const showAlertResolvedBadge =
    frame >= ALERT_RESOLVED && frame < secWorkstreams.startFrame;
  const alertResolvedSpring = showAlertResolvedBadge
    ? spring({
        frame: Math.max(0, frame - ALERT_RESOLVED),
        fps,
        config: { damping: 14, stiffness: 200, mass: 0.7 },
      })
    : 0;

  const showWakeupPill =
    frame >= WAKEUPS_OPEN && frame < secMilestone.startFrame;

  const showCiFlipBadge =
    frame >= secMilestone.startFrame && frame < DIFF_VIEWER_OPEN;
  const ciFlipped = frame >= CI_CHECKS_GREEN;
  const ciFlipSpring = ciFlipped
    ? spring({
        frame: Math.max(0, frame - CI_CHECKS_GREEN),
        fps,
        config: { damping: 12, stiffness: 220, mass: 0.65 },
      })
    : 0;
  const ciSpinnerDeg = (frame * 14) % 360;

  const showPrMergedBadge =
    frame >= PR_MERGED_CHIME && frame < OUTRO_SCALE_OUT;
  const prMergedSpring = showPrMergedBadge
    ? spring({
        frame: Math.max(0, frame - PR_MERGED_CHIME),
        fps,
        config: { damping: 13, stiffness: 200, mass: 0.68 },
      })
    : 0;

  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bgDeep }}>
      {enableAudio && (
        <Audio src={staticFile(CAPTAIN_WORKFLOW_CUES.audioFile)} />
      )}

      <CinematicBackdrop
        primaryGlow={primaryGlow}
        secondaryGlow={secondaryGlow}
        gridOpacity={isChaos ? 0.11 : 0.05}
        pulseOnBeat={isChaos && frame < BREATH_MUTE}
        calmness={isChaos ? 0 : 1}
      />

      {appOpacity > 0.005 && (
        <AbsoluteFill
          style={{
            paddingTop: safe.top,
            paddingBottom: safe.bottom,
            paddingLeft: safe.left,
            paddingRight: safe.right,
            display: "flex",
            flexDirection: "column",
            gap: layout.isVertical ? 14 : 16,
            opacity: appOpacity,
          }}
        >
          <EditorialCaption
            kicker={kicker}
            headline={headline}
            kickerColor={kickerColor}
            sectionStartFrame={sectionStartFrame}
            compact={layout.isVertical}
          />

          <CinematicStage
            scale={stageScale}
            rotateX={stageRotateX}
            translateX={shakeX}
            transformOrigin={transformOrigin}
          >
            <CaptainWorkflowFrame
              variant={variant}
              view={view}
              overlayView={overlayView}
              overlayOpacity={overlayOpacity}
              isSimpleMode={isSimpleMode}
              mood={mood}
              highlightTarget={activeAction ? activeAction.target : null}
              highlightIntensity={highlightIntensity}
              highlightColor={activeAction?.highlightColor ?? BRAND.cyan}
              glowTarget={glowTarget}
              glowIntensity={glowIntensity}
              glowColor={glowColor}
              dimTarget={dimTarget}
              dimIntensity={dimIntensity}
              dimRadius={dimRadius}
              cursorOpacity={cursorOpacity}
              cursorProgress={cursorProgress}
              cursorFrom={cursorFrom}
              cursorTarget={cursorTarget}
              cursorPressScale={cursorPressScale}
              rippleProgress={rippleProgress}
              rippleTarget={activeAction ? activeAction.target : null}
              rippleColor={activeAction?.rippleColor ?? BRAND.electricCyan}
              rippleMaxDiameter={activeAction?.rippleDiameter ?? 420}
            >
              {/* Act 2: Cause-and-effect ✓ Selected / Resolved emerald pill */}
              {showAlertResolvedBadge && (
                <div
                  style={{
                    position: "absolute",
                    bottom: layout.isVertical ? 16 : 22,
                    left: layout.isVertical ? 14 : 22,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 16px",
                    borderRadius: 999,
                    backgroundColor: "rgba(4, 28, 20, 0.96)",
                    border: "1.5px solid rgba(16, 185, 129, 0.9)",
                    boxShadow:
                      "0 14px 36px rgba(0, 0, 0, 0.72), 0 0 26px rgba(16, 185, 129, 0.48)",
                    transform: `scale(${0.84 + 0.16 * alertResolvedSpring}) translateY(${interpolate(alertResolvedSpring, [0, 1], [12, 0])}px)`,
                    opacity: alertResolvedSpring,
                    zIndex: 13,
                  }}
                >
                  <CheckCircle2 size={15} color={BRAND.emerald} />
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontSize: layout.isVertical ? 11.5 : 13,
                      fontWeight: 700,
                      color: "#ecfdf5",
                    }}
                  >
                    ✓ Selected · Postgres unique event_id · Agent unblocked
                  </span>
                </div>
              )}

              {/* Act 3b: 0-token wakeup luminous callout badge */}
              {showWakeupPill && (
                <div
                  style={{
                    position: "absolute",
                    bottom: layout.isVertical ? 16 : 20,
                    right: layout.isVertical ? 14 : 20,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 15px",
                    borderRadius: 999,
                    backgroundColor: "rgba(5, 20, 34, 0.96)",
                    border: "1.5px solid rgba(0, 217, 255, 0.85)",
                    boxShadow:
                      "0 12px 32px rgba(0, 0, 0, 0.7), 0 0 24px rgba(0, 217, 255, 0.42)",
                    zIndex: 12,
                  }}
                >
                  <Clock size={14} color={BRAND.electricCyan} />
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: layout.isVertical ? 10.5 : 12,
                      fontWeight: 700,
                      color: "#ffffff",
                    }}
                  >
                    gh pr checks 412 · exit 0 · 0 tokens
                  </span>
                </div>
              )}

              {/* Act 4a: Hero CI Flip-to-Green Badge (Checking CI... -> ✓ 5/5 checks passed) */}
              {showCiFlipBadge && (
                <div
                  style={{
                    position: "absolute",
                    top: layout.isVertical ? 16 : 20,
                    right: layout.isVertical ? 14 : 22,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 9,
                    padding: layout.isVertical ? "8px 14px" : "10px 18px",
                    borderRadius: 999,
                    backgroundColor: ciFlipped
                      ? "rgba(4, 32, 22, 0.96)"
                      : "rgba(34, 22, 6, 0.96)",
                    border: ciFlipped
                      ? "2px solid rgba(16, 185, 129, 0.92)"
                      : "2px solid rgba(245, 158, 11, 0.82)",
                    boxShadow: ciFlipped
                      ? `0 12px 34px rgba(0, 0, 0, 0.7), 0 0 ${24 + 14 * ciFlipSpring}px rgba(16, 185, 129, 0.55)`
                      : "0 12px 30px rgba(0, 0, 0, 0.65), 0 0 18px rgba(245, 158, 11, 0.32)",
                    transform: ciFlipped
                      ? `scale(${1 + 0.12 * Math.sin(ciFlipSpring * Math.PI)})`
                      : "scale(1)",
                    zIndex: 13,
                  }}
                >
                  {ciFlipped ? (
                    <CheckCircle2 size={16} color={BRAND.emerald} />
                  ) : (
                    <div
                      style={{
                        display: "flex",
                        transform: `rotate(${ciSpinnerDeg}deg)`,
                      }}
                    >
                      <Loader2 size={16} color={BRAND.amber} />
                    </div>
                  )}
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: layout.isVertical ? 11.5 : 13,
                      fontWeight: 800,
                      color: ciFlipped ? "#ecfdf5" : "#fef3c7",
                      letterSpacing: "0.01em",
                    }}
                  >
                    {ciFlipped
                      ? "✓ 5/5 checks passed · PR #412"
                      : "Checking CI… PR #412"}
                  </span>
                </div>
              )}

              {/* Act 4c: Hero 1-Click PR Merged Confirmation Badge */}
              {showPrMergedBadge && (
                <div
                  style={{
                    position: "absolute",
                    bottom: layout.isVertical ? 18 : 24,
                    left: "50%",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 10,
                    padding: layout.isVertical ? "10px 18px" : "12px 24px",
                    borderRadius: 999,
                    backgroundColor: "rgba(4, 34, 24, 0.97)",
                    border: "2px solid rgba(52, 211, 153, 0.95)",
                    boxShadow:
                      "0 16px 44px rgba(0, 0, 0, 0.78), 0 0 34px rgba(16, 185, 129, 0.58)",
                    transform: `translateX(-50%) scale(${0.82 + 0.18 * prMergedSpring})`,
                    opacity: prMergedSpring,
                    zIndex: 14,
                  }}
                >
                  <GitMerge size={17} color={BRAND.emerald} />
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: layout.isVertical ? 12 : 14,
                      fontWeight: 800,
                      color: "#ffffff",
                    }}
                  >
                    ✓ PR #412 Merged into main
                  </span>
                </div>
              )}
            </CaptainWorkflowFrame>
          </CinematicStage>
        </AbsoluteFill>
      )}

      {showOutro && (
        <SocialOutroCard
          outroStartFrame={outroStartFrame}
          badgeText="HELIX · CAPTAIN MODE"
          heroVisual={<HelixLogo size={layout.isVertical ? 88 : 104} />}
          headline="One Captain. Zero babysitting."
          subheadline="5 parallel workstreams, 0-token wakeups, and 1-click PR merges — from one calm chat."
          url="github.com/toolsmith-dev/helix"
          platforms="Open Source · macOS · Windows · Linux"
          highContrastUrl
        />
      )}
    </AbsoluteFill>
  );
};
