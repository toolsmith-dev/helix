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
import { CheckCircle2, Clock, GitBranch, GitMerge, Loader2 } from "lucide-react";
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
  getCaptainWorkflowTypingSrc,
} from "./components/CaptainWorkflowFrame";

export const CAPTAIN_WORKFLOW_FRAMES = CAPTAIN_WORKFLOW_DURATION_FRAMES; // 840f / 28.0s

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

  // Section boundaries driven directly by cues.json via getCaptainWorkflowSection
  const secHook = getCaptainWorkflowSection("hook"); // 0 - 96f (0.0s - 3.2s)
  const secDispatch = getCaptainWorkflowSection("dispatch"); // 96 - 195f (3.2s - 6.5s)
  const secWorkstreams = getCaptainWorkflowSection("workstreamsWakeups"); // 195 - 375f (6.5s - 12.5s)
  const secInbox = getCaptainWorkflowSection("inboxAlert"); // 375 - 555f (12.5s - 18.5s)
  const secMilestone = getCaptainWorkflowSection("milestoneDiff"); // 555 - 750f (18.5s - 25.0s)
  const secOutro = getCaptainWorkflowSection("outro"); // 750 - 840f (25.0s - 28.0s)

  // Act 1: Hook (Chaos -> Exhale)
  const CHAOS_ALERT_1 = cues.chaosAlert1.frame; // 15
  const CHAOS_ALERT_2 = cues.chaosAlert2.frame; // 36
  const CURSOR_TO_SIMPLE = cues.cursorToSimple.frame; // 54
  const BREATH_MUTE = cues.breathMute.frame; // 78
  const SIMPLE_TOGGLE_CLICK = cues.simpleToggleClick.frame; // 87

  // Act 2: Fast Captain Dispatch
  const BLISS_BLOOM = cues.blissBloom.frame; // 96
  const PROMPT_TYPE_START = cues.promptTypeStart.frame; // 105
  const PROMPT_DISPATCH = cues.promptDispatch.frame; // 153
  const CAPTAIN_REPLY = cues.captainReply.frame; // 168

  // Act 3: Workstreams + 0-Token Wakeup
  const WORKSTREAMS_CLICK = cues.workstreamsClick.frame; // 204
  const WORKSTREAMS_OPEN = cues.workstreamsDrawerOpen.frame; // 210
  const WAKEUPS_CLICK = cues.wakeupsClick.frame; // 282
  const WAKEUPS_OPEN = cues.wakeupsPopoverOpen.frame; // 288

  // Act 4: Unified Inbox -> Jump -> Cause-and-Effect Resolution
  const NEEDS_ATTENTION_CLICK = cues.needsAttentionClick.frame; // 384
  const INBOX_OPEN = cues.inboxOpen.frame; // 390
  const INBOX_JUMP_CLICK = cues.inboxJumpClick.frame; // 444
  const ALERT_HIGHLIGHT = cues.alertHighlightRing.frame; // 450
  const ALERT_DECISION_CLICK = cues.alertDecisionClick.frame; // 504
  const ALERT_RESOLVED = cues.alertResolvedChime.frame; // 510

  // Act 5: CI Flip-to-Green -> Diff -> 1-Click PR Merge
  const CI_CHECKS_GREEN = cues.ciChecksGreen.frame; // 588
  const DIFF_VIEWER_OPEN = cues.diffViewerOpen.frame; // 636
  const PR_MERGE_REVEAL = cues.prMergeReveal.frame; // 681
  const PR_MERGE_CLICK = cues.prMergeClick.frame; // 708
  const PR_MERGED_CHIME = cues.prMergedChime.frame; // 714

  // Act 6: Sharpened Brand Outro (full 3.0s clean hold with zero blank transition gap)
  const OUTRO_SCALE_OUT = secOutro.startFrame; // 750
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
  const outroStartFrame = OUTRO_SCALE_OUT + 4; // 754f — smooth overlap so zero black/blank frames
  const showOutro = frame >= outroStartFrame;

  // -------------------------------------------------------------------------
  // Active UI Screenshot & Smooth Cause-and-Effect Crossfade State Machine
  // -------------------------------------------------------------------------
  const isChaos = frame < SIMPLE_TOGGLE_CLICK;
  const isSimpleMode =
    !isChaos && (frame < DIFF_VIEWER_OPEN || frame >= PR_MERGE_REVEAL);

  let view: CaptainWorkflowViewKey = "advancedTiled";
  let overlayView: CaptainWorkflowViewKey | undefined;
  let overlayOpacity = 0;
  let customSrc: string | undefined;

  if (frame < SIMPLE_TOGGLE_CLICK) {
    view = "advancedTiled";
  } else if (frame < WORKSTREAMS_OPEN) {
    view = "simpleCaptainClean";
    if (frame >= PROMPT_TYPE_START && frame < PROMPT_DISPATCH) {
      const typingProgress = interpolate(
        frame,
        [PROMPT_TYPE_START, PROMPT_DISPATCH - 3],
        [0, 15],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
      );
      customSrc = getCaptainWorkflowTypingSrc(variant, typingProgress);
    }
  } else if (frame < WAKEUPS_OPEN) {
    view = "workstreamsDrawer";
  } else if (frame < INBOX_OPEN) {
    view = "wakeupsPopover";
  } else if (frame < ALERT_HIGHLIGHT) {
    view = "unifiedInbox";
  } else if (frame < ALERT_RESOLVED) {
    view = "alertJumpHighlight";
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
  } else if (frame < secMilestone.startFrame) {
    view = "alertResolved";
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
  const wakeupsRect = getCaptainWorkflowTargetRect(variant, "wakeupsPill", true);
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
      startFrame: WORKSTREAMS_CLICK - 14,
      clickFrame: WORKSTREAMS_CLICK,
      endFrame: WORKSTREAMS_OPEN + 8,
      target: "workstreamsBtn",
      from: { x: 0.54, y: 0.36 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 380,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: WAKEUPS_CLICK - 14,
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
      startFrame: NEEDS_ATTENTION_CLICK - 14,
      clickFrame: NEEDS_ATTENTION_CLICK,
      endFrame: INBOX_OPEN + 8,
      target: "needsAttentionBtn",
      from: wakeupsRect
        ? { x: wakeupsRect.cx, y: wakeupsRect.cy + 0.1 }
        : { x: 0.68, y: 0.24 },
      rippleColor: BRAND.amber,
      rippleDiameter: 420,
      highlightColor: BRAND.amber,
    },
    {
      startFrame: INBOX_JUMP_CLICK - 18,
      clickFrame: INBOX_JUMP_CLICK,
      endFrame: ALERT_HIGHLIGHT + 6,
      target: "inboxJumpBtn",
      from: { x: 0.48, y: 0.48 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 460,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: ALERT_DECISION_CLICK - 18,
      clickFrame: ALERT_DECISION_CLICK,
      endFrame: ALERT_RESOLVED + 8,
      target: "alertDecisionPill",
      from: { x: 0.58, y: 0.64 },
      rippleColor: BRAND.emerald,
      rippleDiameter: 480,
      highlightColor: BRAND.emerald,
    },
    {
      startFrame: PR_MERGE_CLICK - 18,
      clickFrame: PR_MERGE_CLICK,
      endFrame: PR_MERGED_CHIME + 10,
      target: mergeClickTarget,
      from: { x: 0.54, y: 0.56 },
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
  // Persistent Luminous Callout Glow Rings (0-token wakeups, Jump, PR Merge)
  // -------------------------------------------------------------------------
  const glowPulse = 0.78 + 0.22 * Math.sin(frame * 0.24);
  let glowTarget: CaptainWorkflowTargetKey | null = null;
  let glowIntensity = 0;
  let glowColor: string = BRAND.electricCyan;

  if (frame >= WAKEUPS_OPEN && frame < NEEDS_ATTENTION_CLICK - 2) {
    glowTarget = "wakeupsPopover";
    glowIntensity =
      computeFocusEnvelope(
        frame,
        WAKEUPS_OPEN,
        WAKEUPS_OPEN + 10,
        NEEDS_ATTENTION_CLICK - 10,
        NEEDS_ATTENTION_CLICK - 2,
      ) * glowPulse;
    glowColor = BRAND.electricCyan;
  } else if (frame >= INBOX_OPEN + 4 && frame < ALERT_HIGHLIGHT) {
    glowTarget = "inboxJumpBtn";
    glowIntensity =
      computeFocusEnvelope(
        frame,
        INBOX_OPEN + 4,
        INBOX_OPEN + 14,
        INBOX_JUMP_CLICK + 2,
        ALERT_HIGHLIGHT,
      ) * glowPulse;
    glowColor = BRAND.electricCyan;
  } else if (frame >= ALERT_HIGHLIGHT && frame < ALERT_RESOLVED) {
    glowTarget = "alertDecisionPill";
    glowIntensity =
      computeFocusEnvelope(
        frame,
        ALERT_HIGHLIGHT,
        ALERT_HIGHLIGHT + 10,
        ALERT_DECISION_CLICK + 2,
        ALERT_RESOLVED,
      ) * glowPulse;
    glowColor = BRAND.amber;
  } else if (frame >= PR_MERGE_REVEAL && frame < PR_MERGED_CHIME + 12) {
    glowTarget = mergeClickTarget;
    glowIntensity =
      computeFocusEnvelope(
        frame,
        PR_MERGE_REVEAL,
        PR_MERGE_REVEAL + 10,
        PR_MERGE_CLICK + 4,
        PR_MERGED_CHIME + 12,
      ) * glowPulse;
    glowColor = BRAND.emerald;
  }

  // -------------------------------------------------------------------------
  // Dynamic Camera Zooms & Continuous Ken Burns Motion (Zero Static Holds!)
  // -------------------------------------------------------------------------
  const hookDrift =
    frame < CURSOR_TO_SIMPLE
      ? interpolate(frame, [0, CURSOR_TO_SIMPLE], [0.0, 0.045], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 0;

  const toggleFocus = computeFocusEnvelope(
    frame,
    CURSOR_TO_SIMPLE,
    SIMPLE_TOGGLE_CLICK,
    SIMPLE_TOGGLE_CLICK + 2,
    BLISS_BLOOM + 14,
  );
  const composerFocus = computeFocusEnvelope(
    frame,
    PROMPT_TYPE_START - 4,
    PROMPT_TYPE_START + 12,
    PROMPT_DISPATCH - 2,
    secWorkstreams.startFrame - 2,
  );
  const workstreamsFocus = computeFocusEnvelope(
    frame,
    WORKSTREAMS_OPEN,
    WORKSTREAMS_OPEN + 14,
    WAKEUPS_CLICK - 8,
    WAKEUPS_CLICK + 2,
  );
  const wakeupsFocus = computeFocusEnvelope(
    frame,
    WAKEUPS_OPEN,
    WAKEUPS_OPEN + 14,
    NEEDS_ATTENTION_CLICK - 10,
    NEEDS_ATTENTION_CLICK,
  );
  const inboxJumpFocus = computeFocusEnvelope(
    frame,
    INBOX_OPEN + 2,
    INBOX_OPEN + 16,
    INBOX_JUMP_CLICK + 2,
    ALERT_HIGHLIGHT + 2,
  );
  const alertFocus = computeFocusEnvelope(
    frame,
    ALERT_HIGHLIGHT,
    ALERT_HIGHLIGHT + 14,
    ALERT_RESOLVED + 16,
    secMilestone.startFrame - 2,
  );
  const ciFlipFocus = computeFocusEnvelope(
    frame,
    secMilestone.startFrame,
    secMilestone.startFrame + 14,
    DIFF_VIEWER_OPEN - 8,
    DIFF_VIEWER_OPEN,
  );
  const diffFocus = computeFocusEnvelope(
    frame,
    DIFF_VIEWER_OPEN,
    DIFF_VIEWER_OPEN + 12,
    PR_MERGE_REVEAL - 6,
    PR_MERGE_REVEAL,
  );
  const prMergeFocus = computeFocusEnvelope(
    frame,
    PR_MERGE_REVEAL,
    PR_MERGE_REVEAL + 14,
    OUTRO_SCALE_OUT - 4,
    OUTRO_SCALE_OUT + 4,
  );

  // Subtle continuous Ken Burns breathing so no frame is ever frozen
  const kenBurnsWave = 0.014 * Math.sin(frame * 0.055);
  let transformOrigin = "50% 50%";
  let zoomAmount = hookDrift;

  if (toggleFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "simpleToggle",
      !isChaos,
    );
    zoomAmount = toggleFocus * (layout.isVertical ? 0.36 : 0.46);
  } else if (composerFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "composer",
      true,
    );
    zoomAmount =
      composerFocus * (layout.isVertical ? 0.16 : 0.28) + kenBurnsWave * 0.5;
  } else if (workstreamsFocus > 0.001) {
    transformOrigin = layout.isVertical ? "74% 34%" : "86% 36%";
    zoomAmount =
      workstreamsFocus * (layout.isVertical ? 0.16 : 0.30) + kenBurnsWave;
  } else if (wakeupsFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "wakeupsPopover",
      true,
    );
    zoomAmount =
      wakeupsFocus * (layout.isVertical ? 0.26 : 0.40) + kenBurnsWave;
  } else if (inboxJumpFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "inboxJumpBtn",
      true,
    );
    zoomAmount =
      inboxJumpFocus * (layout.isVertical ? 0.24 : 0.38) + kenBurnsWave;
  } else if (alertFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "alertDecisionPill",
      true,
    );
    zoomAmount =
      alertFocus * (layout.isVertical ? 0.22 : 0.34) + kenBurnsWave;
  } else if (ciFlipFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "milestoneCta",
      true,
    );
    zoomAmount =
      ciFlipFocus * (layout.isVertical ? 0.20 : 0.30) + kenBurnsWave;
  } else if (diffFocus > 0.001) {
    transformOrigin = layout.isVertical ? "50% 44%" : "72% 48%";
    zoomAmount =
      diffFocus * (layout.isVertical ? 0.14 : 0.24) +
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
      prMergeFocus * (layout.isVertical ? 0.28 : 0.42) + kenBurnsWave;
  }

  const stageScale = Math.max(1, 1 + zoomAmount) * appExitScale;
  const stageRotateX =
    !isChaos && frame < OUTRO_SCALE_OUT ? 0.85 * (1 - toggleFocus) : 0;

  // Chaos micro-shake on alert hits before breath mute
  let shakeX = 0;
  if (isChaos && frame < BREATH_MUTE) {
    for (const af of [CHAOS_ALERT_1, CHAOS_ALERT_2]) {
      const d = frame - af;
      if (d >= 0 && d < 6) {
        shakeX += Math.sin(d * 2.5) * (1 - d / 6) * 2.8;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Mood, Backdrop Colors & Locked Editorial Captions per Act (from cues.json)
  // -------------------------------------------------------------------------
  let mood: CaptainWorkflowMood = "bliss";
  let primaryGlow: string = BRAND.emerald;
  let secondaryGlow: string = BRAND.electricCyan;
  let kicker = "ADVANCED MODE · 4 TILED PANES + ALERTS";
  let headline = "Running 5 agents shouldn't feel like babysitting tabs.";
  let kickerColor: string = BRAND.amber;
  let sectionStartFrame = secHook.startFrame;

  if (frame < secDispatch.startFrame) {
    mood = "chaos";
    primaryGlow = BRAND.amber;
    secondaryGlow = BRAND.rose;
    kicker =
      frame >= BREATH_MUTE
        ? "ONE CLICK TO SIMPLE MODE"
        : "ADVANCED MODE · 4 TILED PANES + ALERTS";
    headline = "Running 5 agents shouldn't feel like babysitting tabs.";
    kickerColor = frame >= BREATH_MUTE ? BRAND.electricCyan : BRAND.amber;
    sectionStartFrame = secHook.startFrame;
  } else if (frame < secWorkstreams.startFrame) {
    mood = "bliss";
    primaryGlow = BRAND.emerald;
    secondaryGlow = BRAND.electricCyan;
    kicker = "CAPTAIN MODE · ONE COORDINATOR";
    headline = "Don't chase agent threads — give them a Captain.";
    kickerColor = BRAND.emerald;
    sectionStartFrame = secDispatch.startFrame;
  } else if (frame < secInbox.startFrame) {
    mood = "bliss";
    primaryGlow = BRAND.electricCyan;
    secondaryGlow = frame >= WAKEUPS_OPEN ? BRAND.emerald : BRAND.cobaltStrong;
    kicker =
      frame >= WAKEUPS_OPEN
        ? "0-TOKEN WAKEUPS · ZERO POLLING WASTE"
        : "ACTIVE WORKSTREAMS · STANDARD & TEAMWORK";
    headline = "5 workstreams tracked in one glance. 0-token wakeups watch CI.";
    kickerColor = BRAND.electricCyan;
    sectionStartFrame = secWorkstreams.startFrame;
  } else if (frame < secMilestone.startFrame) {
    mood = frame >= ALERT_RESOLVED ? "milestone" : "alert";
    primaryGlow = frame >= ALERT_RESOLVED ? BRAND.emerald : BRAND.amber;
    secondaryGlow = BRAND.electricCyan;
    kicker =
      frame >= ALERT_RESOLVED
        ? "✓ RESOLVED IN ONE CLICK"
        : "UNIFIED INBOX · JUMP TO EXACT MESSAGE";
    headline =
      "Only surface what needs you. Jump straight to context and resolve in 1 click.";
    kickerColor = frame >= ALERT_RESOLVED ? BRAND.emerald : BRAND.amber;
    sectionStartFrame = secInbox.startFrame;
  } else {
    mood = frame >= CI_CHECKS_GREEN ? "milestone" : "alert";
    primaryGlow = frame >= CI_CHECKS_GREEN ? BRAND.emerald : BRAND.amber;
    secondaryGlow = BRAND.electricCyan;
    kicker =
      frame >= PR_MERGED_CHIME
        ? "PR #412 · MERGED INTO MAIN"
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
  // Hero Cause-and-Effect Animated Overlays
  // -------------------------------------------------------------------------
  const showDispatchPill = frame >= CAPTAIN_REPLY && frame < WORKSTREAMS_OPEN;
  const showWakeupPill = frame >= WAKEUPS_OPEN && frame < NEEDS_ATTENTION_CLICK;

  // Act 4: Animated Emerald "✓ Selected / Resolved" Pill springing in on decision click
  const showAlertResolvedBadge =
    frame >= ALERT_RESOLVED && frame < secMilestone.startFrame;
  const alertResolvedSpring = showAlertResolvedBadge
    ? spring({
        frame: Math.max(0, frame - ALERT_RESOLVED),
        fps,
        config: { damping: 14, stiffness: 210, mass: 0.7 },
      })
    : 0;

  // Act 5a: Animated CI Status Flip Badge (amber Checking CI... -> green ✓ 5/5 checks passed)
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

  // Act 5c: Animated Emerald "✓ PR #412 Merged into main" Confirmation Badge
  const showPrMergedBadge =
    frame >= PR_MERGED_CHIME && frame < OUTRO_SCALE_OUT;
  const prMergedSpring = showPrMergedBadge
    ? spring({
        frame: Math.max(0, frame - PR_MERGED_CHIME),
        fps,
        config: { damping: 13, stiffness: 210, mass: 0.68 },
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
              customSrc={customSrc}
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
              {/* Act 2: Captain dispatched 5 workstreams pill */}
              {showDispatchPill && (
                <div
                  style={{
                    position: "absolute",
                    bottom: layout.isVertical ? 16 : 20,
                    left: layout.isVertical ? 14 : 20,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 14px",
                    borderRadius: 999,
                    backgroundColor: "rgba(6, 18, 28, 0.94)",
                    border: "1.5px solid rgba(52, 211, 153, 0.62)",
                    boxShadow: "0 12px 32px rgba(0, 0, 0, 0.65)",
                    zIndex: 12,
                  }}
                >
                  <GitBranch size={13} color={BRAND.emerald} />
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontSize: layout.isVertical ? 11 : 12.5,
                      fontWeight: 700,
                      color: "#d1fae5",
                    }}
                  >
                    1 Captain → 5 workstreams (Teamwork + Standard)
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

              {/* Act 4: Cause-and-effect ✓ Selected / Resolved emerald pill */}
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
                    border: "1.5px solid rgba(16, 185, 129, 0.88)",
                    boxShadow:
                      "0 14px 36px rgba(0, 0, 0, 0.7), 0 0 26px rgba(16, 185, 129, 0.45)",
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

              {/* Act 5a: Hero CI Flip-to-Green Badge (Checking CI... -> ✓ 5/5 checks passed) */}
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

              {/* Act 5c: Hero 1-Click PR Merged Confirmation Badge */}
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
