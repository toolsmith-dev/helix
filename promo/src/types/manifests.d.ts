// Ambient fallback declarations for gitignored UI capture manifests generated
// by `capture-real-ui.mjs` and `capture-captain-workflow-ui.mjs`. When the
// generated JSON files exist on disk, TypeScript resolves them directly; in a
// clean worktree or CI checkout before captures run, these declarations keep
// `npm run typecheck` green.

declare module "*/public/media/real-ui/manifest.json" {
  interface RealUiRect {
    x: number;
    y: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
  }
  interface RealUiVariantSpec {
    width: number;
    height: number;
    scale: number;
    toggleRects: { simple: RealUiRect; advanced: RealUiRect };
    simpleModeToggleRects?: { simple: RealUiRect; advanced: RealUiRect };
    workstreamsBtnRect?: RealUiRect | null;
    interactFrames: string[];
    captures: {
      advancedTiled: string;
      advancedMissionControl: string;
      advancedChat: string;
      simpleCaptainActive: string;
      simpleCaptainWorkstreams: string;
      simpleCaptainMemory: string;
    };
  }
  const manifest: {
    landscape: RealUiVariantSpec;
    vertical: RealUiVariantSpec;
  };
  export default manifest;
}

declare module "*/public/media/captain-workflow/manifest.json" {
  interface CaptainWorkflowRect {
    x: number;
    y: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
  }
  interface CaptainWorkflowVariantSpec {
    width: number;
    height: number;
    scale: number;
    highlightFound: boolean;
    highlightCaptureElapsedMs: number;
    toggleRects: { simple: CaptainWorkflowRect; advanced: CaptainWorkflowRect };
    simpleModeToggleRects: {
      simple: CaptainWorkflowRect;
      advanced: CaptainWorkflowRect;
    };
    workstreamsBtnRect: CaptainWorkflowRect | null;
    targets: {
      simpleToggle: CaptainWorkflowRect | null;
      advancedToggle: CaptainWorkflowRect | null;
      composer: CaptainWorkflowRect | null;
      workstreamsBtn: CaptainWorkflowRect | null;
      wakeupsPill: CaptainWorkflowRect | null;
      wakeupsPopover: CaptainWorkflowRect | null;
      needsAttentionBtn: CaptainWorkflowRect | null;
      inboxNavBtn: CaptainWorkflowRect | null;
      inboxJumpBtn: CaptainWorkflowRect | null;
      inboxSnoozeBtn: CaptainWorkflowRect | null;
      alertDecisionPill: CaptainWorkflowRect | null;
      milestoneCta: CaptainWorkflowRect | null;
      milestoneWorkstreamBtn: CaptainWorkflowRect | null;
      sidePanelBtn: CaptainWorkflowRect | null;
      prsNavBtn: CaptainWorkflowRect | null;
    };
    typingFrames: string[];
    captures: {
      advancedTiled: string;
      simpleCaptainClean: string;
      workstreamsDrawer: string;
      wakeupsPopover: string;
      unifiedInbox: string;
      alertJumpHighlight: string;
      alertResolved: string;
      milestoneCard: string;
      milestoneAcknowledged: string;
      diffViewer: string;
      prReadyToMerge: string;
    };
  }
  const manifest: {
    schemaVersion: number;
    scenario: string;
    generatedAt: string;
    promptText: string;
    landscape: CaptainWorkflowVariantSpec;
    vertical: CaptainWorkflowVariantSpec;
  };
  export default manifest;
}
