import React from "react";
import {
  AbsoluteFill,
  Audio,
  Easing,
  interpolate,
  staticFile,
  useCurrentFrame,
} from "remotion";
import { CheckCircle2, Clock, GitBranch } from "lucide-react";
import {
  BRAND,
  CAPTAIN_WORKFLOW_CUES,
  CAPTAIN_WORKFLOW_DURATION_FRAMES,
  PromoFormat,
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

export const CAPTAIN_WORKFLOW_FRAMES = CAPTAIN_WORKFLOW_DURATION_FRAMES; // 1200f / 40.0s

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
  return interpolate(delta, [0, 2, 6, 9], [1, 0.88, 1.05, 1], {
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
  const layout = useLayoutMode();
  const safe = useSafeZone();
  const variant: CaptainWorkflowVariant = layout.isVertical
    ? "vertical"
    : "landscape";

  const { cues } = CAPTAIN_WORKFLOW_CUES;

  // Act 1: Hook (Chaos -> Exhale)
  const CHAOS_ALERT_1 = cues.chaosAlert1.frame; // 18 (0.6s)
  const CHAOS_ALERT_2 = cues.chaosAlert2.frame; // 45 (1.5s)
  const CURSOR_TO_SIMPLE = cues.cursorToSimple.frame; // 69 (2.3s)
  const BREATH_MUTE = cues.breathMute.frame; // 96 (3.2s)
  const SIMPLE_TOGGLE_CLICK = cues.simpleToggleClick.frame; // 111 (3.7s)

  // Act 2: Dispatch to Captain
  const BLISS_BLOOM = cues.blissBloom.frame; // 120 (4.0s)
  const PROMPT_TYPE_START = cues.promptTypeStart.frame; // 135 (4.5s)
  const PROMPT_DISPATCH = cues.promptDispatch.frame; // 204 (6.8s)
  const CAPTAIN_REPLY = cues.captainReply.frame; // 228 (7.6s)

  // Act 3: Workstreams + 0-Token Wakeup
  const WORKSTREAMS_CLICK = cues.workstreamsClick.frame; // 294 (9.8s)
  const WORKSTREAMS_OPEN = cues.workstreamsDrawerOpen.frame; // 300 (10.0s)
  const WAKEUPS_CLICK = cues.wakeupsClick.frame; // 414 (13.8s)
  const WAKEUPS_OPEN = cues.wakeupsPopoverOpen.frame; // 423 (14.1s)

  // Act 4: Unified Inbox -> Jump -> Alert
  const NEEDS_ATTENTION_CLICK = cues.needsAttentionClick.frame; // 534 (17.8s)
  const INBOX_OPEN = cues.inboxOpen.frame; // 543 (18.1s)
  const INBOX_JUMP_CLICK = cues.inboxJumpClick.frame; // 630 (21.0s)
  const ALERT_HIGHLIGHT = cues.alertHighlightRing.frame; // 639 (21.3s)
  const ALERT_DECISION_CLICK = cues.alertDecisionClick.frame; // 708 (23.6s)
  const ALERT_RESOLVED = cues.alertResolvedChime.frame; // 717 (23.9s)

  // Act 5: Milestone -> Ready-to-PR Diff
  const MILESTONE_REVEAL = cues.milestoneCardReveal.frame; // 774 (25.8s)
  const MILESTONE_CTA_CLICK = cues.milestoneCtaClick.frame; // 852 (28.4s)
  const DIFF_VIEWER_OPEN = cues.diffViewerOpen.frame; // 861 (28.7s)
  const PR_READY_CHIME = cues.prReadyBadgeChime.frame; // 954 (31.8s)

  // Act 6: Brand Outro
  const OUTRO_SCALE_OUT = cues.outroScaleOut.frame; // 1035 (34.5s)
  const APP_EXIT_FRAMES = 12;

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
  const appExitScale = 1 - 0.04 * appExitProgress; // 100% -> 96%
  const outroStartFrame = OUTRO_SCALE_OUT + APP_EXIT_FRAMES + 2; // 1049f (~35.0s, settles by 35.4s)
  const showOutro = frame >= outroStartFrame;

  // -------------------------------------------------------------------------
  // Active UI Screenshot & Crossfade State Machine
  // -------------------------------------------------------------------------
  const isChaos = frame < SIMPLE_TOGGLE_CLICK;
  const isSimpleMode = !isChaos && frame < DIFF_VIEWER_OPEN;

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
        [PROMPT_TYPE_START, PROMPT_DISPATCH - 6],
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
  } else if (frame < MILESTONE_REVEAL) {
    view = "alertResolved";
  } else if (frame < MILESTONE_CTA_CLICK + 2) {
    view = "milestoneCard";
  } else if (frame < DIFF_VIEWER_OPEN) {
    view = "milestoneAcknowledged";
  } else if (frame < PR_READY_CHIME - 4) {
    view = "diffViewer";
  } else {
    view = "diffViewer";
    overlayView = "prReadyToMerge";
    overlayOpacity = interpolate(
      frame,
      [PR_READY_CHIME - 4, PR_READY_CHIME + 6],
      [0, 1],
      {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
        easing: Easing.inOut(Easing.cubic),
      },
    );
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

  const cursorActions: CursorAction[] = [
    {
      startFrame: CURSOR_TO_SIMPLE,
      clickFrame: SIMPLE_TOGGLE_CLICK,
      endFrame: SIMPLE_TOGGLE_CLICK + 16,
      target: "simpleToggle",
      from: { x: 0.56, y: 0.36 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 2200,
      highlightColor: BRAND.cyan,
    },
    {
      startFrame: WORKSTREAMS_CLICK - 18,
      clickFrame: WORKSTREAMS_CLICK,
      endFrame: WORKSTREAMS_OPEN + 10,
      target: "workstreamsBtn",
      from: { x: 0.52, y: 0.38 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 420,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: WAKEUPS_CLICK - 18,
      clickFrame: WAKEUPS_CLICK,
      endFrame: WAKEUPS_OPEN + 10,
      target: "wakeupsPill",
      from: workstreamsRect
        ? { x: workstreamsRect.cx, y: workstreamsRect.cy }
        : { x: 0.82, y: 0.12 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 420,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: NEEDS_ATTENTION_CLICK - 18,
      clickFrame: NEEDS_ATTENTION_CLICK,
      endFrame: INBOX_OPEN + 10,
      target: "needsAttentionBtn",
      from: wakeupsRect
        ? { x: wakeupsRect.cx, y: wakeupsRect.cy + 0.12 }
        : { x: 0.68, y: 0.24 },
      rippleColor: BRAND.amber,
      rippleDiameter: 460,
      highlightColor: BRAND.amber,
    },
    {
      startFrame: INBOX_JUMP_CLICK - 22,
      clickFrame: INBOX_JUMP_CLICK,
      endFrame: ALERT_HIGHLIGHT + 8,
      target: "inboxJumpBtn",
      from: { x: 0.45, y: 0.46 },
      rippleColor: BRAND.electricCyan,
      rippleDiameter: 520,
      highlightColor: BRAND.electricCyan,
    },
    {
      startFrame: ALERT_DECISION_CLICK - 22,
      clickFrame: ALERT_DECISION_CLICK,
      endFrame: ALERT_RESOLVED + 10,
      target: "alertDecisionPill",
      from: { x: 0.56, y: 0.62 },
      rippleColor: BRAND.emerald,
      rippleDiameter: 500,
      highlightColor: BRAND.amber,
    },
    {
      startFrame: MILESTONE_CTA_CLICK - 22,
      clickFrame: MILESTONE_CTA_CLICK,
      endFrame: DIFF_VIEWER_OPEN + 8,
      target: "milestoneCta",
      from: { x: 0.54, y: 0.62 },
      rippleColor: BRAND.emerald,
      rippleDiameter: 560,
      highlightColor: BRAND.emerald,
    },
  ];

  const activeAction =
    cursorActions.find(
      (a) => frame >= a.startFrame - 4 && frame <= a.endFrame + 14,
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
          activeAction.startFrame - 4,
          activeAction.startFrame + 5,
          activeAction.clickFrame + 7,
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
    activeAction?.target === "simpleToggle" ? 26 : 18;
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
          activeAction.startFrame + 6,
          activeAction.clickFrame - 2,
          activeAction.clickFrame + 14,
        ],
        [0, 0.92, 0],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
      )
    : 0;

  // -------------------------------------------------------------------------
  // Targeted Camera Zooms & Origin Choreography
  // -------------------------------------------------------------------------
  const toggleFocus = computeFocusEnvelope(
    frame,
    CURSOR_TO_SIMPLE,
    SIMPLE_TOGGLE_CLICK,
    SIMPLE_TOGGLE_CLICK + 2,
    SIMPLE_TOGGLE_CLICK + 24,
  );
  const composerFocus = computeFocusEnvelope(
    frame,
    PROMPT_TYPE_START - 6,
    PROMPT_TYPE_START + 14,
    PROMPT_DISPATCH - 4,
    CAPTAIN_REPLY + 6,
  );
  const workstreamsFocus = computeFocusEnvelope(
    frame,
    WORKSTREAMS_OPEN,
    WORKSTREAMS_OPEN + 18,
    WAKEUPS_CLICK - 14,
    WAKEUPS_CLICK,
  );
  const wakeupsFocus = computeFocusEnvelope(
    frame,
    WAKEUPS_OPEN,
    WAKEUPS_OPEN + 18,
    NEEDS_ATTENTION_CLICK - 18,
    NEEDS_ATTENTION_CLICK - 2,
  );
  const alertFocus = computeFocusEnvelope(
    frame,
    ALERT_HIGHLIGHT,
    ALERT_HIGHLIGHT + 16,
    ALERT_RESOLVED + 10,
    MILESTONE_REVEAL - 4,
  );
  const milestoneFocus = computeFocusEnvelope(
    frame,
    MILESTONE_REVEAL,
    MILESTONE_REVEAL + 18,
    DIFF_VIEWER_OPEN - 6,
    DIFF_VIEWER_OPEN + 6,
  );
  const diffDrift =
    frame >= DIFF_VIEWER_OPEN && frame < OUTRO_SCALE_OUT
      ? interpolate(frame, [DIFF_VIEWER_OPEN, OUTRO_SCALE_OUT], [0, 0.025], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 0;

  let transformOrigin = "50% 50%";
  let zoomAmount = 0;

  if (toggleFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "simpleToggle",
      !isChaos,
    );
    zoomAmount = toggleFocus * (layout.isVertical ? 0.34 : 0.46);
  } else if (composerFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "composer",
      true,
    );
    zoomAmount = composerFocus * (layout.isVertical ? 0.08 : 0.12);
  } else if (workstreamsFocus > 0.001) {
    transformOrigin = layout.isVertical ? "74% 34%" : "86% 36%";
    zoomAmount = workstreamsFocus * (layout.isVertical ? 0.06 : 0.1);
  } else if (wakeupsFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "wakeupsPopover",
      true,
    );
    zoomAmount = wakeupsFocus * (layout.isVertical ? 0.1 : 0.16);
  } else if (alertFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "alertDecisionPill",
      true,
    );
    zoomAmount = alertFocus * (layout.isVertical ? 0.08 : 0.12);
  } else if (milestoneFocus > 0.001) {
    transformOrigin = getCaptainWorkflowTransformOrigin(
      variant,
      "milestoneCta",
      true,
    );
    zoomAmount = milestoneFocus * (layout.isVertical ? 0.07 : 0.1);
  } else {
    zoomAmount = diffDrift;
  }

  const stageScale = (1 + zoomAmount) * appExitScale;
  const stageRotateX =
    !isChaos && frame < OUTRO_SCALE_OUT ? 0.9 * (1 - toggleFocus) : 0;

  // Chaos micro-shake on alert hits before breath mute
  let shakeX = 0;
  if (isChaos && frame < BREATH_MUTE) {
    for (const af of [CHAOS_ALERT_1, CHAOS_ALERT_2]) {
      const d = frame - af;
      if (d >= 0 && d < 7) {
        shakeX += Math.sin(d * 2.4) * (1 - d / 7) * 3.0;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Mood, Backdrop Colors & Locked Editorial Captions per Act
  // -------------------------------------------------------------------------
  let mood: CaptainWorkflowMood = "bliss";
  let primaryGlow: string = BRAND.emerald;
  let secondaryGlow: string = BRAND.electricCyan;
  let kicker = "ADVANCED MODE · 4 TILED PANES + ALERTS";
  let headline = "Running 5 agents shouldn't feel like babysitting tabs.";
  let kickerColor: string = BRAND.amber;
  let sectionStartFrame = 0;

  if (frame < BLISS_BLOOM) {
    mood = "chaos";
    primaryGlow = BRAND.amber;
    secondaryGlow = BRAND.rose;
    kicker =
      frame >= BREATH_MUTE
        ? "ONE CLICK TO SIMPLE MODE"
        : "ADVANCED MODE · 4 TILED PANES + ALERTS";
    headline = "Running 5 agents shouldn't feel like babysitting tabs.";
    kickerColor = frame >= BREATH_MUTE ? BRAND.electricCyan : BRAND.amber;
    sectionStartFrame = 0;
  } else if (frame < 285) {
    mood = "bliss";
    primaryGlow = BRAND.emerald;
    secondaryGlow = BRAND.electricCyan;
    kicker = "CAPTAIN MODE · ONE COORDINATOR";
    headline = "Don't chase agent threads — give them a Captain.";
    kickerColor = BRAND.emerald;
    sectionStartFrame = BLISS_BLOOM;
  } else if (frame < WAKEUPS_CLICK) {
    mood = "bliss";
    primaryGlow = BRAND.electricCyan;
    secondaryGlow = BRAND.cobaltStrong;
    kicker = "ACTIVE WORKSTREAMS · STANDARD & TEAMWORK";
    headline = "5 workstreams — Standard & Teamwork — tracked in one glance.";
    kickerColor = BRAND.electricCyan;
    sectionStartFrame = 285;
  } else if (frame < 525) {
    mood = "bliss";
    primaryGlow = BRAND.electricCyan;
    secondaryGlow = BRAND.emerald;
    kicker = "0-TOKEN WAKEUPS · ZERO POLLING WASTE";
    headline = "0-token wakeups watch CI until it's actually ready.";
    kickerColor = BRAND.electricCyan;
    sectionStartFrame = WAKEUPS_CLICK;
  } else if (frame < 765) {
    mood = frame >= ALERT_RESOLVED ? "milestone" : "alert";
    primaryGlow = frame >= ALERT_RESOLVED ? BRAND.emerald : BRAND.amber;
    secondaryGlow = BRAND.electricCyan;
    kicker =
      frame >= ALERT_RESOLVED
        ? "UNBLOCKED IN ONE CLICK"
        : "UNIFIED INBOX · JUMP TO EXACT MESSAGE";
    headline =
      "Only surface what needs you. Snooze, settle, or jump straight to the exact message.";
    kickerColor = frame >= ALERT_RESOLVED ? BRAND.emerald : BRAND.amber;
    sectionStartFrame = 525;
  } else {
    mood = "milestone";
    primaryGlow = BRAND.emerald;
    secondaryGlow = BRAND.electricCyan;
    kicker =
      frame >= PR_READY_CHIME
        ? "PR #412 · ALL CHECKS GREEN"
        : "MILESTONE → DIFF REVIEW → READY TO PR";
    headline = "Tests green. Diff reviewed. Ready to PR in one click.";
    kickerColor = BRAND.emerald;
    sectionStartFrame = 765;
  }

  // Subtle contextual status pill inside the app frame for key beats
  const showDispatchPill = frame >= CAPTAIN_REPLY && frame < WORKSTREAMS_OPEN;
  const showWakeupPill = frame >= WAKEUPS_OPEN && frame < NEEDS_ATTENTION_CLICK;
  const showPrReadyPill = frame >= PR_READY_CHIME && frame < OUTRO_SCALE_OUT;

  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bgDeep }}>
      {enableAudio && (
        <Audio src={staticFile(CAPTAIN_WORKFLOW_CUES.audioFile)} />
      )}

      <CinematicBackdrop
        primaryGlow={primaryGlow}
        secondaryGlow={secondaryGlow}
        gridOpacity={isChaos ? 0.12 : 0.05}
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
            gap: layout.isVertical ? 16 : 18,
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
                    backgroundColor: "rgba(6, 18, 28, 0.92)",
                    border: "1px solid rgba(52, 211, 153, 0.52)",
                    boxShadow: "0 12px 32px rgba(0, 0, 0, 0.6)",
                    zIndex: 12,
                  }}
                >
                  <GitBranch size={13} color={BRAND.emerald} />
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontSize: layout.isVertical ? 11 : 12,
                      fontWeight: 600,
                      color: "#d1fae5",
                    }}
                  >
                    1 Captain → 5 workstreams (Teamwork + Standard)
                  </span>
                </div>
              )}

              {/* Act 3b: 0-token wakeup callout badge */}
              {showWakeupPill && (
                <div
                  style={{
                    position: "absolute",
                    bottom: layout.isVertical ? 16 : 20,
                    right: layout.isVertical ? 14 : 20,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 14px",
                    borderRadius: 999,
                    backgroundColor: "rgba(6, 20, 32, 0.92)",
                    border: "1px solid rgba(56, 189, 248, 0.58)",
                    boxShadow:
                      "0 12px 32px rgba(0, 0, 0, 0.6), 0 0 18px rgba(0, 217, 255, 0.25)",
                    zIndex: 12,
                  }}
                >
                  <Clock size={13} color={BRAND.electricCyan} />
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: layout.isVertical ? 10.5 : 11.5,
                      fontWeight: 700,
                      color: "#e0f2fe",
                    }}
                  >
                    gh pr checks 412 · exit 0 · 0 tokens
                  </span>
                </div>
              )}

              {/* Act 5: PR #412 Ready to Merge badge */}
              {showPrReadyPill && (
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
                    backgroundColor: "rgba(5, 24, 18, 0.94)",
                    border: "1px solid rgba(52, 211, 153, 0.62)",
                    boxShadow:
                      "0 12px 32px rgba(0, 0, 0, 0.6), 0 0 20px rgba(16, 185, 129, 0.3)",
                    zIndex: 12,
                  }}
                >
                  <CheckCircle2 size={14} color={BRAND.emerald} />
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: layout.isVertical ? 11 : 12,
                      fontWeight: 700,
                      color: "#d1fae5",
                    }}
                  >
                    PR #412 · 48/48 checks green · Ready to merge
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
          subheadline="5 parallel workstreams, 0-token wakeups, and one-click PRs — from a single calm chat."
          url="github.com/toolsmith-dev/helix"
          platforms="Open Source · macOS · Windows · Linux"
        />
      )}
    </AbsoluteFill>
  );
};
