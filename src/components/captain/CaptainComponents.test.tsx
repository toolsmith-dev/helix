import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import CaptainMessageCard from "./CaptainMessageCard";
import CaptainStatusBar from "./CaptainStatusBar";
import CaptainWorkstreamsDrawer, {
  resolveWorkstreamState,
  WORKSTREAM_FILTERS_STORAGE_KEY,
} from "./CaptainWorkstreamsDrawer";
import CaptainInternalLogPanel from "./CaptainInternalLogPanel";
import type {
  CaptainInternalTraceEvent,
  CaptainLiveState,
  CaptainWorkstreamSummary,
  Message,
} from "../../types";

afterEach(() => {
  window.localStorage.removeItem(WORKSTREAM_FILTERS_STORAGE_KEY);
});

const sampleWorkstreams: CaptainWorkstreamSummary[] = [
  {
    sessionId: "ws-1",
    title: "Implement auth middleware",
    projectId: "proj-1",
    projectName: "helix-api",
    agentConnectionId: "agent-1",
    worktreePath: "/tmp/wt-auth",
    worktreeBranch: "feat/auth-middleware",
    isRunning: true,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    lastMessagePreview: "Writing JWT verification tests...",
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:01:00Z",
  },
  {
    sessionId: "ws-2",
    title: "Update frontend login form",
    projectId: "proj-2",
    projectName: "helix-web",
    agentConnectionId: "agent-1",
    worktreePath: "/tmp/wt-ui",
    worktreeBranch: "feat/login-ui",
    isRunning: false,
    hasPendingPermission: true,
    hasPendingQuestion: false,
    lastMessagePreview: "Waiting to run npm test",
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:02:00Z",
  },
  {
    sessionId: "ws-3",
    title: "Database migration review",
    projectId: "proj-1",
    projectName: "helix-api",
    agentConnectionId: "agent-1",
    worktreePath: null,
    worktreeBranch: null,
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: true,
    lastMessagePreview: null,
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:03:00Z",
  },
];

describe("CaptainMessageCard", () => {
  it("renders milestone kind, title, markdown body, and clickable related workstream chips", () => {
    const onOpenSession = vi.fn();
    const message: Message = {
      id: "msg-1",
      session_id: "cap-1",
      role: "assistant",
      content: "Auth workstream **completed** all unit tests.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "Auth Middleware Ready",
        relatedSessionIds: ["ws-1"],
      }),
      created_at: "2026-12-25T00:05:00Z",
    };

    render(
      <CaptainMessageCard
        message={message}
        sessionId="cap-1"
        workstreams={sampleWorkstreams}
        onOpenSession={onOpenSession}
      />,
    );

    const card = screen.getByTestId("captain-message-card");
    expect(card.getAttribute("data-captain-kind")).toBe("milestone");
    expect(screen.getByText("Milestone")).toBeTruthy();
    expect(screen.getByText("Auth Middleware Ready")).toBeTruthy();
    expect(screen.getByText(/completed/)).toBeTruthy();

    const wsButton = screen.getByRole("button", {
      name: /Implement auth middleware/i,
    });
    fireEvent.click(wsButton);
    expect(onOpenSession).toHaveBeenCalledWith("ws-1");
  });

  it("renders loop_guard alerts cleanly", () => {
    const message: Message = {
      id: "msg-2",
      session_id: "cap-1",
      role: "assistant",
      content: "Autonomous background updates paused after 10 consecutive wakeups.",
      visibility: "visible",
      metadata_json: JSON.stringify({ captainMessageKind: "loop_guard" }),
      created_at: "2026-12-25T00:06:00Z",
    };

    render(<CaptainMessageCard message={message} sessionId="cap-1" />);
    expect(screen.getByText("Autonomous Updates Paused")).toBeTruthy();
    expect(
      screen.getByText(/Autonomous background updates paused after 10/i),
    ).toBeTruthy();
  });

  it("shows Resume monitoring on paused loop_guard cards and calls the handler with loading state", async () => {
    let resolveResume = () => {};
    const onResumeMonitoring = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve;
        }),
    );
    const message: Message = {
      id: "msg-loop-resume",
      session_id: "cap-1",
      role: "assistant",
      content: "Autonomous background updates paused after 2 wakeups.",
      visibility: "visible",
      metadata_json: JSON.stringify({ captainMessageKind: "loop_guard" }),
      created_at: "2026-12-25T00:06:30Z",
    };

    const { rerender } = render(
      <CaptainMessageCard
        message={message}
        sessionId="cap-1"
        loopGuardPaused={true}
        onResumeMonitoring={onResumeMonitoring}
      />,
    );

    const btn = screen.getByTestId("captain-resume-monitoring-btn");
    expect(btn).toHaveTextContent("Resume monitoring");
    fireEvent.click(btn);
    expect(onResumeMonitoring).toHaveBeenCalledTimes(1);
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent("Resuming…");

    resolveResume();
    await waitFor(() => {
      expect(btn).not.toBeDisabled();
      expect(btn).toHaveTextContent("Resume monitoring");
    });

    rerender(
      <CaptainMessageCard
        message={message}
        sessionId="cap-1"
        loopGuardPaused={false}
        onResumeMonitoring={onResumeMonitoring}
      />,
    );
    expect(screen.queryByTestId("captain-resume-monitoring-btn")).toBeNull();
  });

  it("renders inline Acknowledge button on active Milestone and Alert cards with loading state and transitions to Acknowledged", async () => {
    let resolveAck = () => {};
    const onAck = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAck = resolve;
        }),
    );

    const milestoneMsg: Message = {
      id: "msg-m1",
      session_id: "cap-1",
      role: "assistant",
      content: "PR #117 checks passed.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "PR Ready",
        notificationId: "notif-m1",
      }),
      created_at: "2026-12-25T00:07:00Z",
    };

    const { rerender } = render(
      <CaptainMessageCard
        message={milestoneMsg}
        sessionId="cap-1"
        notificationStatus="active"
        onAcknowledgeNotification={onAck}
      />,
    );

    const ackBtn = screen.getByTestId("captain-message-acknowledge-btn");
    expect(ackBtn).toHaveTextContent("Acknowledge");
    expect(ackBtn).toHaveAttribute(
      "title",
      "Acknowledge and clear linked Inbox notification",
    );
    // Unpressed Acknowledge button uses interactive button styling (rounded-md) and NO checkmark icon
    expect(ackBtn.className).toContain("rounded-md");
    expect(ackBtn.className).not.toContain("rounded-full");
    expect(ackBtn.querySelector("svg")).toBeNull();

    fireEvent.click(ackBtn);
    expect(onAck).toHaveBeenCalledWith("notif-m1");
    expect(ackBtn).toHaveTextContent("Acknowledging…");
    expect(ackBtn).toBeDisabled();
    expect(ackBtn.querySelector("svg")).not.toBeNull();

    resolveAck();
    await waitFor(() => {
      expect(ackBtn).not.toBeDisabled();
    });

    // Once acknowledged, renders muted non-clickable confirmation label WITH green checkmark icon
    rerender(
      <CaptainMessageCard
        message={milestoneMsg}
        sessionId="cap-1"
        notificationStatus="acknowledged"
        onAcknowledgeNotification={onAck}
      />,
    );
    expect(screen.queryByTestId("captain-message-acknowledge-btn")).toBeNull();
    const ackBadge = screen.getByTestId("captain-message-acknowledged-badge");
    expect(ackBadge).toHaveTextContent("Acknowledged");
    expect(ackBadge.tagName).toBe("SPAN");
    expect(ackBadge.className).toContain("select-none");
    expect(ackBadge.querySelector("svg")).not.toBeNull();

    // Alert cards also support inline Acknowledge without checkmark icon
    const alertMsg: Message = {
      id: "msg-a1",
      session_id: "cap-1",
      role: "assistant",
      content: "Staging deploy failed.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "alert",
        title: "Deploy Failed",
        notificationId: "notif-a1",
      }),
      created_at: "2026-12-25T00:08:00Z",
    };

    const onAckAlert = vi.fn().mockResolvedValue(undefined);
    rerender(
      <CaptainMessageCard
        message={alertMsg}
        sessionId="cap-1"
        notificationStatus="active"
        onAcknowledgeNotification={onAckAlert}
      />,
    );
    const alertAckBtn = screen.getByTestId("captain-message-acknowledge-btn");
    expect(alertAckBtn).toHaveTextContent("Acknowledge");
    expect(alertAckBtn.querySelector("svg")).toBeNull();
    expect(alertAckBtn.className).toContain("bg-amber-500");
    fireEvent.click(alertAckBtn);
    expect(onAckAlert).toHaveBeenCalledWith("notif-a1");
  });

  it("does not render Acknowledge control on routine update cards", () => {
    const updateMsg: Message = {
      id: "msg-u1",
      session_id: "cap-1",
      role: "assistant",
      content: "Started background tests.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "update",
        title: "Progress",
        notificationId: "notif-u1",
      }),
      created_at: "2026-12-25T00:09:00Z",
    };

    render(
      <CaptainMessageCard
        message={updateMsg}
        sessionId="cap-1"
        notificationStatus="active"
        onAcknowledgeNotification={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("captain-message-acknowledge-btn")).toBeNull();
    expect(screen.queryByTestId("captain-message-acknowledged-badge")).toBeNull();
  });

  it("renders suggestedActions pill buttons with tooltips, dispatches prompt once, stays clickable while running to queue, and hides after reply or ack", async () => {
    let resolveSend = () => {};
    const onTriggerSuggestedAction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );

    const milestoneMsg: Message = {
      id: "msg-sa-1",
      session_id: "cap-1",
      role: "assistant",
      content: "PR #163 checks are green. Ready to merge?",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "PR #163 Ready",
        notificationId: "notif-sa-1",
        suggestedActions: [
          {
            label: "Approve & merge",
            prompt: "Please **approve** and merge PR #163.",
          },
          {
            label: "Hold off",
            prompt: "Hold off on merging PR #163 for now.",
          },
        ],
      }),
      created_at: "2026-12-25T00:10:00Z",
    };

    const { rerender } = render(
      <CaptainMessageCard
        message={milestoneMsg}
        sessionId="cap-1"
        notificationStatus="active"
        onTriggerSuggestedAction={onTriggerSuggestedAction}
      />,
    );

    expect(screen.getByTestId("captain-suggested-actions")).toBeTruthy();
    const approveBtn = screen.getByTestId("captain-suggested-action-0");
    const holdBtn = screen.getByTestId("captain-suggested-action-1");
    expect(approveBtn).toHaveTextContent("Approve & merge");
    expect(approveBtn).toHaveAttribute(
      "title",
      "Please approve and merge PR #163.",
    );
    expect(holdBtn).toHaveTextContent("Hold off");
    expect(holdBtn).toHaveAttribute(
      "title",
      "Hold off on merging PR #163 for now.",
    );
    expect(approveBtn).not.toBeDisabled();
    expect(holdBtn).not.toBeDisabled();

    // Clicking sends prompt and disables all buttons while in-flight (preventing double-click)
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    fireEvent.click(holdBtn);
    expect(onTriggerSuggestedAction).toHaveBeenCalledTimes(1);
    expect(onTriggerSuggestedAction).toHaveBeenCalledWith(
      "Please **approve** and merge PR #163.",
      "Approve & merge",
    );
    expect(approveBtn).toBeDisabled();
    expect(holdBtn).toBeDisabled();
    expect(approveBtn).toHaveAttribute("aria-busy", "true");
    expect(approveBtn.querySelector("svg")).not.toBeNull();

    resolveSend();
    await waitFor(() => {
      expect(approveBtn).not.toBeDisabled();
      expect(holdBtn).not.toBeDisabled();
    });

    // Remains enabled while Captain is actively running (so users can queue follow-ups)
    rerender(
      <CaptainMessageCard
        message={milestoneMsg}
        sessionId="cap-1"
        notificationStatus="active"
        isCaptainRunning={true}
        onTriggerSuggestedAction={onTriggerSuggestedAction}
      />,
    );
    const runningApproveBtn = screen.getByTestId("captain-suggested-action-0");
    const runningHoldBtn = screen.getByTestId("captain-suggested-action-1");
    expect(runningApproveBtn).toBeEnabled();
    expect(runningHoldBtn).toBeEnabled();
    expect(runningApproveBtn).toHaveAttribute(
      "title",
      "Queue follow-up: Please approve and merge PR #163.",
    );
    expect(runningHoldBtn).toHaveAttribute(
      "title",
      "Queue follow-up: Hold off on merging PR #163 for now.",
    );

    // Clicking while Captain is running still dispatches once and guards against double-click while in-flight
    fireEvent.click(runningHoldBtn);
    fireEvent.click(runningHoldBtn);
    expect(onTriggerSuggestedAction).toHaveBeenCalledTimes(2);
    expect(onTriggerSuggestedAction).toHaveBeenLastCalledWith(
      "Hold off on merging PR #163 for now.",
      "Hold off",
    );
    expect(runningHoldBtn).toBeDisabled();
    expect(runningApproveBtn).toBeDisabled();
    resolveSend();
    await waitFor(() => {
      expect(runningHoldBtn).toBeEnabled();
    });

    // Hidden once this specific card has been acted on; displays chosen option footer when selectedActionLabel is set
    rerender(
      <CaptainMessageCard
        message={milestoneMsg}
        sessionId="cap-1"
        notificationStatus="active"
        isCaptainRunning={false}
        isActed={true}
        selectedActionLabel="Approve & merge"
        onTriggerSuggestedAction={onTriggerSuggestedAction}
      />,
    );
    expect(screen.queryByTestId("captain-suggested-actions")).toBeNull();
    expect(
      screen.getByTestId("captain-message-acknowledged-badge"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("captain-selected-action")).toHaveTextContent(
      "Selected: Approve & merge",
    );

    // Manual acknowledge (no selectedActionLabel) hides suggestedActions and omits the Selected footer
    rerender(
      <CaptainMessageCard
        message={milestoneMsg}
        sessionId="cap-1"
        notificationStatus="acknowledged"
        isCaptainRunning={false}
        isActed={false}
        selectedActionLabel={null}
        onTriggerSuggestedAction={onTriggerSuggestedAction}
      />,
    );
    expect(screen.queryByTestId("captain-suggested-actions")).toBeNull();
    expect(screen.queryByTestId("captain-selected-action")).toBeNull();
    expect(
      screen.getByTestId("captain-message-acknowledged-badge"),
    ).toBeInTheDocument();
  });

  it("renders local Acknowledge button on milestone cards with suggestedActions but no notificationId", () => {
    const onAcknowledgeCard = vi.fn();
    const localMilestoneMsg: Message = {
      id: "msg-local-sa",
      session_id: "cap-1",
      role: "assistant",
      content: "Context is getting full.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "Context Full",
        suggestedActions: [
          { label: "Compact", prompt: "/compact" },
        ],
      }),
      created_at: "2026-12-25T00:11:00Z",
    };

    const { rerender } = render(
      <CaptainMessageCard
        message={localMilestoneMsg}
        sessionId="cap-1"
        notificationStatus={null}
        onAcknowledgeCard={onAcknowledgeCard}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    const ackBtn = screen.getByTestId("captain-message-acknowledge-btn");
    fireEvent.click(ackBtn);
    expect(onAcknowledgeCard).toHaveBeenCalledWith("msg-local-sa");

    rerender(
      <CaptainMessageCard
        message={localMilestoneMsg}
        sessionId="cap-1"
        notificationStatus={null}
        isActed={true}
        onAcknowledgeCard={onAcknowledgeCard}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("captain-suggested-actions")).toBeNull();
    expect(
      screen.getByTestId("captain-message-acknowledged-badge"),
    ).toBeInTheDocument();
  });

  it("renders milestone title with full-width readable layout alongside Acknowledge control", () => {
    const message: Message = {
      id: "msg-title-layout",
      session_id: "cap-1",
      role: "assistant",
      content: "Passed independent review with zero blockers.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "PR #345 ready to merge — Lean Captain MCP params & prompt hygiene",
        notificationId: "notif-345",
      }),
      created_at: "2026-12-29T12:00:00Z",
    };

    render(
      <CaptainMessageCard
        message={message}
        sessionId="cap-1"
        notificationId="notif-345"
        notificationStatus="active"
        onAcknowledgeNotification={vi.fn()}
      />,
    );

    const titleEl = screen.getByTestId("captain-message-title");
    expect(titleEl).toHaveTextContent(
      "PR #345 ready to merge — Lean Captain MCP params & prompt hygiene",
    );
    expect(titleEl.className).toContain("break-words");
    expect(
      screen.getByTestId("captain-message-acknowledge-btn"),
    ).toBeInTheDocument();
  });
});

describe("CaptainStatusBar", () => {
  it("displays live summary, loop-guard banner, and triggers drawer/log callbacks", () => {
    const onToggleWorkstreams = vi.fn();
    const onToggleInternalLog = vi.fn();
    const liveState: CaptainLiveState = {
      sessionId: "cap-1",
      state: "waiting_on_children",
      summary: "Monitoring 2 active workstreams…",
      activeChildCount: 2,
      activeTurnKind: null,
      consecutiveWakeups: 10,
      loopGuardPaused: true,
      recentTraces: [],
      updatedAt: "2026-12-25T00:06:00Z",
    };

    render(
      <CaptainStatusBar
        liveState={liveState}
        workstreamCount={3}
        runningWorkstreamCount={1}
        onToggleWorkstreams={onToggleWorkstreams}
        onToggleInternalLog={onToggleInternalLog}
      />,
    );

    expect(screen.getByTestId("captain-loop-guard-banner")).toBeTruthy();
    expect(screen.getByText("Monitoring 2 active workstreams…")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Toggle active workstreams" }),
    );
    expect(onToggleWorkstreams).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Toggle Captain Internal Log" }),
    );
    expect(onToggleInternalLog).toHaveBeenCalledTimes(1);
  });

  it("shows Resume monitoring in the loop-guard banner and invokes the callback once", async () => {
    const onResumeMonitoring = vi.fn().mockResolvedValue(undefined);
    const liveState: CaptainLiveState = {
      sessionId: "cap-1",
      state: "awaiting_user",
      summary: "Autonomous updates paused after 2 cycles — reply to resume",
      activeChildCount: 0,
      activeTurnKind: null,
      consecutiveWakeups: 2,
      loopGuardPaused: true,
      recentTraces: [],
      updatedAt: "2026-12-25T00:06:00Z",
    };

    render(
      <CaptainStatusBar
        liveState={liveState}
        workstreamCount={0}
        runningWorkstreamCount={0}
        onToggleWorkstreams={vi.fn()}
        onToggleInternalLog={vi.fn()}
        onResumeMonitoring={onResumeMonitoring}
      />,
    );

    const btn = screen.getByTestId("captain-loop-guard-resume-btn");
    expect(btn).toHaveTextContent("Resume monitoring");
    fireEvent.click(btn);
    await waitFor(() => {
      expect(onResumeMonitoring).toHaveBeenCalledTimes(1);
    });
  });

  it("shows amber attention indicator and awaiting_user summary when a workstream needs approval", () => {
    render(
      <CaptainStatusBar
        liveState={null}
        workstreamCount={1}
        runningWorkstreamCount={0}
        attentionWorkstreamCount={1}
        pendingAttentionCount={1}
        onToggleWorkstreams={vi.fn()}
        onToggleInternalLog={vi.fn()}
      />,
    );

    expect(screen.getByText("Waiting for your input")).toBeTruthy();
    expect(screen.getByTestId("captain-status-bar-attention-dot")).toBeTruthy();
    expect(screen.queryByTestId("captain-status-bar-running-dot")).toBeNull();
  });
});

describe("CaptainWorkstreamsDrawer", () => {
  it("renders empty state when no workstreams exist", () => {
    render(
      <CaptainWorkstreamsDrawer workstreams={[]} onOpenSession={vi.fn()} />,
    );
    expect(
      screen.getByText(/No active workstreams yet/i),
    ).toBeTruthy();
  });

  it("renders status dots, borderless metadata, whole-card click-to-open, and hover Stop confirmation", () => {
    const onOpenSession = vi.fn();
    const onCancelWorkstream = vi.fn();

    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={onOpenSession}
        onCancelWorkstream={onCancelWorkstream}
      />,
    );

    const runningDot = screen.getByTestId("captain-workstream-status-dot-ws-1");
    expect(runningDot).toHaveAttribute("aria-label", "Running");
    expect(runningDot).toHaveAttribute("title", "Running");
    expect(screen.getAllByText("Needs you")).toHaveLength(2);
    expect(screen.getByText("feat/auth-middleware")).toBeTruthy();
    expect(screen.getByText("helix-web")).toBeTruthy();

    // Whole card is clickable (and keyboard accessible)
    const card1 = screen.getByTestId("captain-workstream-ws-1");
    fireEvent.click(card1);
    expect(onOpenSession).toHaveBeenCalledWith("ws-1");

    fireEvent.keyDown(card1, { key: "Enter" });
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(card1, { key: " " });
    expect(onOpenSession).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByTestId("captain-workstream-stop-ws-1"));
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(onOpenSession).toHaveBeenCalledTimes(3);

    const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    expect(within(dialog).getByText("Implement auth middleware")).toBeTruthy();
    expect(
      within(dialog).getByText(
        'Stopping "Implement auth middleware" will immediately cancel the agent\'s current turn.',
      ),
    ).toBeTruthy();

    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const describedByIds = (describedBy ?? "").split(/\s+/);
    expect(describedByIds).toHaveLength(2);
    const describedText = describedByIds
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(describedText).toContain(
      'Stopping "Implement auth middleware" will immediately cancel the agent\'s current turn.',
    );
    expect(describedText).toContain(
      "Pending permissions and questions for this workstream will also be cleared.",
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop workstream" }),
    );
    expect(onCancelWorkstream).toHaveBeenCalledTimes(1);
    expect(onCancelWorkstream).toHaveBeenCalledWith("ws-1");
    expect(onOpenSession).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Inline quick-action Stop is hidden once the modal takes focus, so focus
    // returns to the always-visible overflow menu trigger.
    expect(document.activeElement).toBe(
      screen.getByTestId("captain-workstream-menu-trigger-ws-1"),
    );
  });

  it("handles cancel, backdrop, X, Escape, and focus for the Stop confirmation modal", () => {
    const onOpenSession = vi.fn();
    const onCancelWorkstream = vi.fn();
    const onClose = vi.fn();

    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={onOpenSession}
        onCancelWorkstream={onCancelWorkstream}
        onClose={onClose}
      />,
    );

    expect(screen.queryByRole("dialog")).toBeNull();

    const stopButton = screen.getByTestId("captain-workstream-stop-ws-1");
    const menuTrigger = screen.getByTestId(
      "captain-workstream-menu-trigger-ws-1",
    );
    stopButton.focus();
    fireEvent.click(stopButton);

    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    expect(within(dialog).getByText("Implement auth middleware")).toBeTruthy();
    const keepRunningButton = within(dialog).getByRole("button", {
      name: "Keep running",
    });
    expect(document.activeElement).toBe(keepRunningButton);

    // The inline Stop trigger is hidden while the modal is open, so closing
    // restores focus to the card's always-visible overflow menu trigger.
    fireEvent.click(keepRunningButton);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);

    fireEvent.click(stopButton);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Close stop workstream confirmation",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);

    fireEvent.click(stopButton);
    fireEvent.click(screen.getByRole("dialog", { name: "Stop workstream?" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);

    fireEvent.click(stopButton);
    const escapeDialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    expect(
      within(escapeDialog).getByRole("button", { name: "Keep running" }),
    ).toBe(document.activeElement);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);

    // Once the modal is closed, Escape still closes the drawer as before.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("traps Tab and Shift+Tab inside the Stop confirmation modal and restores focus on close", () => {
    const onCancelWorkstream = vi.fn();

    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={vi.fn()}
        onCancelWorkstream={onCancelWorkstream}
      />,
    );

    const stopButton = screen.getByTestId("captain-workstream-stop-ws-1");
    const menuTrigger = screen.getByTestId(
      "captain-workstream-menu-trigger-ws-1",
    );
    stopButton.focus();
    fireEvent.click(stopButton);

    const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    const closeButton = within(dialog).getByRole("button", {
      name: "Close stop workstream confirmation",
    });
    const keepRunningButton = within(dialog).getByRole("button", {
      name: "Keep running",
    });
    const confirmButton = within(dialog).getByRole("button", {
      name: "Stop workstream",
    });
    const pressTab = (shiftKey = false) => {
      fireEvent.keyDown(document.activeElement ?? window, {
        key: "Tab",
        shiftKey,
      });
    };

    expect(document.activeElement).toBe(keepRunningButton);

    pressTab();
    expect(document.activeElement).toBe(confirmButton);
    pressTab();
    expect(document.activeElement).toBe(closeButton);
    pressTab();
    expect(document.activeElement).toBe(keepRunningButton);

    pressTab(true);
    expect(document.activeElement).toBe(closeButton);
    pressTab(true);
    expect(document.activeElement).toBe(confirmButton);
    pressTab(true);
    expect(document.activeElement).toBe(keepRunningButton);

    // Even if focus is moved outside the modal, the next Tab pulls it back in.
    stopButton.focus();
    expect(dialog.contains(document.activeElement)).toBe(false);
    pressTab();
    expect(document.activeElement).toBe(closeButton);
    pressTab();
    expect(document.activeElement).toBe(keepRunningButton);

    fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);

    fireEvent.click(stopButton);
    const secondDialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    fireEvent.click(
      within(secondDialog).getByRole("button", { name: "Keep running" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);
  });

  it("falls back to the overflow menu trigger when the inline Stop trigger has zero client rects", () => {
    const onCancelWorkstream = vi.fn();
    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={vi.fn()}
        onCancelWorkstream={onCancelWorkstream}
      />,
    );

    const stopButton = screen.getByTestId(
      "captain-workstream-stop-ws-1",
    ) as HTMLButtonElement;
    const menuTrigger = screen.getByTestId(
      "captain-workstream-menu-trigger-ws-1",
    );
    // Simulates the browser state while the modal is open: the inline
    // quick-action is display:none, so it has no client rects and cannot
    // receive focus.
    const rectsSpy = vi
      .spyOn(stopButton, "getClientRects")
      .mockReturnValue([] as unknown as DOMRectList);

    stopButton.focus();
    fireEvent.click(stopButton);
    const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    expect(
      within(dialog).getByRole("button", { name: "Keep running" }),
    ).toBe(document.activeElement);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);
    expect(document.activeElement).not.toBe(stopButton);
    expect(document.activeElement).not.toBe(document.body);

    // Confirm also leaves focus on the visible overflow trigger.
    fireEvent.click(stopButton);
    fireEvent.click(
      screen.getByRole("button", { name: "Stop workstream" }),
    );
    expect(onCancelWorkstream).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);
    expect(document.activeElement).not.toBe(document.body);

    rectsSpy.mockRestore();
  });

  it("restores focus to the inline Stop trigger when it is still rendered on close", () => {
    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={vi.fn()}
        onCancelWorkstream={vi.fn()}
      />,
    );

    const stopButton = screen.getByTestId(
      "captain-workstream-stop-ws-1",
    ) as HTMLButtonElement;
    const rectsSpy = vi
      .spyOn(stopButton, "getClientRects")
      .mockReturnValue([
        { width: 24, height: 24 } as DOMRect,
      ] as unknown as DOMRectList);

    stopButton.focus();
    fireEvent.click(stopButton);
    const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Keep running" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(stopButton);

    rectsSpy.mockRestore();
  });

  it("restores focus to the ⋮ trigger after closing the overflow-menu Stop confirmation", () => {
    const onCancelWorkstream = vi.fn();
    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={vi.fn()}
        onCancelWorkstream={onCancelWorkstream}
      />,
    );

    const menuTrigger = screen.getByTestId(
      "captain-workstream-menu-trigger-ws-1",
    ) as HTMLButtonElement;
    const rectsSpy = vi
      .spyOn(menuTrigger, "getClientRects")
      .mockReturnValue([
        { width: 24, height: 24 } as DOMRect,
      ] as unknown as DOMRectList);

    menuTrigger.focus();
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByTestId("captain-workstream-menu-stop-ws-1"));
    const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    expect(
      within(dialog).getByRole("button", { name: "Keep running" }),
    ).toBe(document.activeElement);

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Keep running" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onCancelWorkstream).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuTrigger);

    rectsSpy.mockRestore();
  });

  it("renders all 6 state badges, active header state counts, and Archive completed button when ready/merged exist", () => {
    const onClearCompleted = vi.fn();
    const onDismissWorkstream = vi.fn();
    const allStateWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-running",
        title: "Running task",
        state: "running",
        isRunning: true,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[1],
        sessionId: "ws-needs",
        title: "Needs input task",
        state: "needs_you",
        isRunning: false,
        hasPendingPermission: true,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-ready",
        title: "Ready PR task",
        state: "ready",
        workstreamStatus: "ready",
        isRunning: false,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged",
        title: "Merged branch task",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-failed",
        title: "Failed build task",
        state: "failed",
        workstreamStatus: "failed",
        isRunning: false,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-idle",
        title: "Idle draft task",
        state: "idle",
        isRunning: false,
        dismissedAt: null,
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={allStateWorkstreams}
        onOpenSession={vi.fn()}
        onDismissWorkstream={onDismissWorkstream}
        onClearCompleted={onClearCompleted}
      />,
    );

    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-running"),
    ).toHaveAttribute("aria-label", "Running");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-needs"),
    ).toHaveAttribute("aria-label", "Needs you");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-ready"),
    ).toHaveAttribute("aria-label", "Ready");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-failed"),
    ).toHaveAttribute("aria-label", "Failed");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-idle"),
    ).toHaveAttribute("aria-label", "Idle");
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    // Merged is hidden by default until its filter pill is toggled ON
    expect(screen.queryByTestId("captain-workstream-ws-merged")).toBeNull();

    // Header active count excludes merged (5 in-flight/active vs 1 merged)
    expect(screen.getByTestId("captain-workstreams-active-count").textContent).toBe("5");
    const headerCounts = screen.getByTestId("captain-workstreams-header-counts").textContent ?? "";
    expect(headerCounts).toContain("1 needs you");
    expect(headerCounts).toContain("1 running");
    expect(headerCounts).toContain("1 ready");
    expect(headerCounts).toContain("1 failed");
    expect(headerCounts).toContain("1 merged");
    expect(headerCounts).toContain("1 idle");

    // Toggle Merged pill ON to reveal merged card and verify its status dot
    const mergedFilterPill = screen.getByTestId("captain-workstreams-filter-merged");
    expect(mergedFilterPill).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(mergedFilterPill);
    expect(mergedFilterPill).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-merged"),
    ).toHaveAttribute("aria-label", "Merged");

    // Running card overflow menu has no Dismiss item
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-running"),
    );
    expect(screen.queryByTestId("captain-workstream-dismiss-ws-running")).toBeNull();

    // Ready card overflow menu has Dismiss item and triggers callback
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-ready"),
    );
    const readyDismiss = screen.getByTestId("captain-workstream-dismiss-ws-ready");
    fireEvent.click(readyDismiss);
    expect(onDismissWorkstream).toHaveBeenCalledWith("ws-ready");

    // Archive completed button triggers callback
    const clearBtn = screen.getByTestId("captain-workstreams-clear-completed");
    expect(clearBtn.textContent).toBe("Archive completed");
    fireEvent.click(clearBtn);
    expect(onClearCompleted).toHaveBeenCalledTimes(1);
  });

  it("shows Mark as done for active non-merged workstreams and Reopen for merged workstreams in the overflow menu", () => {
    const onOpenSession = vi.fn();
    const onMarkWorkstreamMerged = vi.fn();
    const onReopenWorkstream = vi.fn();
    const base = {
      ...sampleWorkstreams[0],
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      isQueued: false,
      dismissedAt: null,
    };
    const workstreams: CaptainWorkstreamSummary[] = [
      {
        ...base,
        sessionId: "ws-ready",
        title: "Ready PR",
        state: "ready",
        workstreamStatus: "ready",
      },
      {
        ...base,
        sessionId: "ws-queued",
        title: "Queued PR",
        state: "idle",
        workstreamStatus: null,
        isQueued: true,
      },
      {
        ...base,
        sessionId: "ws-running",
        title: "Running PR",
        state: "running",
        workstreamStatus: null,
        isRunning: true,
      },
      {
        ...base,
        sessionId: "ws-needs",
        title: "Needs input PR",
        state: "needs_you",
        workstreamStatus: null,
        hasPendingPermission: true,
      },
      {
        ...base,
        sessionId: "ws-idle",
        title: "Idle draft PR",
        state: "idle",
        workstreamStatus: null,
      },
      {
        ...base,
        sessionId: "ws-merged",
        title: "Merged PR",
        state: "merged",
        workstreamStatus: "merged",
      },
      {
        ...base,
        sessionId: "ws-done-merged",
        title: "Dismissed merged PR",
        state: "merged",
        workstreamStatus: "merged",
        dismissedAt: "2026-12-25T01:00:00Z",
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={workstreams}
        onOpenSession={onOpenSession}
        onMarkWorkstreamMerged={onMarkWorkstreamMerged}
        onReopenWorkstream={onReopenWorkstream}
      />,
    );

    // Ready card overflow menu offers Mark as done and triggers the handler without opening the card.
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-ready"));
    const markDone = screen.getByTestId("captain-workstream-menu-mark-done-ws-ready");
    expect(markDone.textContent).toContain("Mark as done");
    expect(markDone.getAttribute("title")).toBe("Mark as done (moves to Done)");
    expect(screen.queryByTestId("captain-workstream-menu-reopen-ws-ready")).toBeNull();
    fireEvent.click(markDone);
    expect(onMarkWorkstreamMerged).toHaveBeenCalledWith("ws-ready");
    expect(onOpenSession).not.toHaveBeenCalled();

    // Queued card never offers Mark as done or Reopen.
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-queued"));
    expect(screen.queryByTestId("captain-workstream-menu-mark-done-ws-queued")).toBeNull();
    expect(screen.queryByTestId("captain-workstream-menu-reopen-ws-queued")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // Running card never offers Mark as done.
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-running"));
    expect(screen.queryByTestId("captain-workstream-menu-mark-done-ws-running")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // Needs-you and idle active cards offer Mark as done.
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-needs"));
    const needsMarkDone = screen.getByTestId("captain-workstream-menu-mark-done-ws-needs");
    fireEvent.click(needsMarkDone);
    expect(onMarkWorkstreamMerged).toHaveBeenCalledWith("ws-needs");

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-idle"));
    expect(screen.getByTestId("captain-workstream-menu-mark-done-ws-idle")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    // Active merged workstream is hidden by default until the Merged filter pill is toggled on.
    fireEvent.click(screen.getByTestId("captain-workstreams-filter-merged"));
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-merged"));
    const reopen = screen.getByTestId("captain-workstream-menu-reopen-ws-merged");
    expect(reopen.textContent).toContain("Reopen");
    expect(reopen.getAttribute("title")).toBe("Reopen as active workstream");
    expect(screen.queryByTestId("captain-workstream-menu-mark-done-ws-merged")).toBeNull();
    fireEvent.click(reopen);
    expect(onReopenWorkstream).toHaveBeenCalledWith("ws-merged");

    // Dismissed merged workstream inside Completed also offers Reopen.
    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-done-merged"));
    fireEvent.click(screen.getByTestId("captain-workstream-menu-reopen-ws-done-merged"));
    expect(onReopenWorkstream).toHaveBeenCalledWith("ws-done-merged");
  });

  it("omits Mark as done and Reopen menu items when handlers are not provided", () => {
    const workstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-ready",
        title: "Ready PR",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "ready",
        workstreamStatus: "ready",
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged",
        title: "Merged PR",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "merged",
        workstreamStatus: "merged",
        dismissedAt: null,
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={workstreams}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-ready"));
    expect(screen.queryByTestId("captain-workstream-menu-mark-done-ws-ready")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.click(screen.getByTestId("captain-workstreams-filter-merged"));
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-merged"));
    expect(screen.queryByTestId("captain-workstream-menu-reopen-ws-merged")).toBeNull();
  });

  it("hides Archive completed when no active Ready/Merged workstreams exist and collapses/expands Completed (N) with Restore and Open", () => {
    const onOpenSession = vi.fn();
    const onRestoreWorkstream = vi.fn();
    const mixedWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-active-1",
        title: "Active runner",
        state: "running",
        isRunning: true,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-done-1",
        title: "Shipped auth PR",
        state: "ready",
        workstreamStatus: "ready",
        isRunning: false,
        dismissedAt: "2026-12-25T01:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-done-2",
        title: "Merged docs fix",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        dismissedAt: "2026-12-25T01:05:00Z",
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={mixedWorkstreams}
        onOpenSession={onOpenSession}
        onRestoreWorkstream={onRestoreWorkstream}
        onClearCompleted={vi.fn()}
      />,
    );

    // Only 1 active running workstream -> header stays crisp without redundant "1 running" pill
    expect(screen.getByTestId("captain-workstreams-active-count").textContent).toBe("1");
    expect(screen.queryByTestId("captain-workstreams-header-counts")).toBeNull();
    // No active ready/merged -> Archive completed hidden
    expect(screen.queryByTestId("captain-workstreams-clear-completed")).toBeNull();

    // Completed (2) section starts collapsed
    const completedToggle = screen.getByTestId("captain-workstreams-completed-toggle");
    expect(completedToggle.textContent).toContain("Completed (2)");
    expect(completedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("captain-workstreams-completed-list")).toBeNull();
    expect(screen.queryByText("Shipped auth PR")).toBeNull();

    // Expand Completed (2)
    fireEvent.click(completedToggle);
    expect(completedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("captain-workstreams-completed-list")).toBeTruthy();
    expect(screen.getByText("Shipped auth PR")).toBeTruthy();
    expect(screen.getByText("Merged docs fix")).toBeTruthy();

    // Restore works via overflow menu without triggering card open
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-done-1"),
    );
    fireEvent.click(screen.getByTestId("captain-workstream-restore-ws-done-1"));
    expect(onRestoreWorkstream).toHaveBeenCalledWith("ws-done-1");
    expect(onOpenSession).not.toHaveBeenCalled();

    // Whole dismissed card is clickable to open
    fireEvent.click(screen.getByTestId("captain-workstream-ws-done-1"));
    expect(onOpenSession).toHaveBeenCalledWith("ws-done-1");
  });

  it("stops click propagation when opening a workstream so parent pane focus does not override tab switch", () => {
    const onOpenSession = vi.fn();
    const onParentPaneClick = vi.fn();

    render(
      <div onClick={onParentPaneClick}>
        <CaptainWorkstreamsDrawer
          workstreams={sampleWorkstreams}
          onOpenSession={onOpenSession}
        />
      </div>,
    );

    fireEvent.click(screen.getByTestId("captain-workstream-ws-1"));
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-1"),
    );
    fireEvent.click(screen.getByTestId("captain-workstream-menu-open-ws-1"));

    expect(onOpenSession).toHaveBeenCalledTimes(2);
    expect(onOpenSession).toHaveBeenNthCalledWith(1, "ws-1");
    expect(onOpenSession).toHaveBeenNthCalledWith(2, "ws-1");
    expect(onParentPaneClick).not.toHaveBeenCalled();
  });

  it("strips markdown syntax on actionable workstream previews and keeps running cards clean two-line cards", () => {
    const failedWorkstream: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      sessionId: "ws-md-failed",
      title: "Review PR #59",
      isRunning: false,
      state: "failed",
      lastMessagePreview:
        "## Verdict: **Build Failed** *(pending Frontend CI)* Commit `b081573`",
    };
    const runningWorkstream: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      sessionId: "ws-md-running",
      title: "Implement search indexing",
      isRunning: true,
      state: "running",
      lastMessagePreview: "Still compiling crates...",
    };

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[failedWorkstream, runningWorkstream]}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("captain-workstream-actionable-preview-ws-md-failed"),
    ).toHaveTextContent(
      "Verdict: Build Failed (pending Frontend CI) Commit b081573",
    );
    // Normal running card does not clutter with preview text
    expect(
      screen.queryByTestId(
        "captain-workstream-actionable-preview-ws-md-running",
      ),
    ).toBeNull();
    expect(screen.queryByText("Still compiling crates...")).toBeNull();
  });

  it("renders queued workstream inline status, reason, and triggers Force Start and Cancel via overflow menu", () => {
    const onOpenSession = vi.fn();
    const onForceStartWorkstream = vi.fn();
    const onCancelWorkstream = vi.fn();

    const queuedWorkstream: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      sessionId: "ws-queued-1",
      title: "Refactor billing webhooks",
      isRunning: false,
      isQueued: true,
      queueItemId: "q-1",
      queuePosition: 1,
      queueReason: "concurrency_limit",
      queueReasonDetail: "Concurrency limit reached (3/3 active local workstreams)",
      queuedAt: "2026-12-25T00:05:00Z",
    };

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[sampleWorkstreams[0], queuedWorkstream]}
        onOpenSession={onOpenSession}
        onForceStartWorkstream={onForceStartWorkstream}
        onCancelWorkstream={onCancelWorkstream}
      />,
    );

    expect(screen.getByTestId("captain-workstreams-filter-queued")).toHaveTextContent(
      "1 queued",
    );
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-queued-1"),
    ).toHaveAttribute("aria-label", "Queued · waiting for resources");
    expect(screen.getByText("Queue #1")).toBeTruthy();
    expect(
      screen.getByTestId("captain-workstream-queue-reason-ws-queued-1"),
    ).toHaveTextContent(
      "Concurrency limit reached (3/3 active local workstreams)",
    );

    // Open overflow menu for queued card -> Force Start
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-queued-1"),
    );
    fireEvent.click(
      screen.getByTestId("captain-workstream-force-start-ws-queued-1"),
    );
    expect(onForceStartWorkstream).toHaveBeenCalledWith("ws-queued-1");
    expect(onOpenSession).not.toHaveBeenCalled();

    // Open overflow menu again -> Cancel queued
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-queued-1"),
    );
    fireEvent.click(
      screen.getByTestId("captain-workstream-cancel-ws-queued-1"),
    );
    expect(onCancelWorkstream).toHaveBeenCalledWith("ws-queued-1");
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it("renders active Teamwork workstreams as Running with compact progress, awaiting_approval as Needs approval, and failed as Failed instead of Idle", () => {
    const teamworkWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-tw-running",
        title: "Teamwork API refactor",
        isRunning: false,
        state: "running",
        teamworkStatus: "running",
        teamworkCompletedTasks: 2,
        teamworkTotalTasks: 5,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-tw-planning",
        title: "Teamwork migration plan",
        isRunning: false,
        state: undefined,
        teamworkStatus: "planning",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-tw-approval",
        title: "Teamwork schema changes",
        isRunning: false,
        state: "needs_you",
        hasPendingPermission: false,
        hasPendingQuestion: false,
        teamworkStatus: "awaiting_approval",
        teamworkCompletedTasks: 0,
        teamworkTotalTasks: 4,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-tw-failed",
        title: "Teamwork broken build",
        isRunning: false,
        state: undefined,
        teamworkStatus: "failed",
        teamworkCompletedTasks: 1,
        teamworkTotalTasks: 3,
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={teamworkWorkstreams}
        onOpenSession={vi.fn()}
        onCancelWorkstream={vi.fn()}
      />,
    );

    // None of the Teamwork workstreams should show as Idle
    expect(screen.queryByText("Idle")).toBeNull();

    // Running & planning workstreams both resolve to running
    const runningCard = screen.getByTestId("captain-workstream-ws-tw-running");
    expect(runningCard.getAttribute("data-workstream-state")).toBe("running");
    expect(
      screen.getByTestId("captain-workstream-teamwork-ws-tw-running").textContent,
    ).toBe("Teamwork 2/5");

    const planningCard = screen.getByTestId("captain-workstream-ws-tw-planning");
    expect(planningCard.getAttribute("data-workstream-state")).toBe("running");
    expect(
      screen.getByTestId("captain-workstream-teamwork-ws-tw-planning").textContent,
    ).toBe("Teamwork planning");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-tw-running"),
    ).toHaveAttribute("aria-label", "Running");
    expect(
      screen.getByTestId("captain-workstream-status-dot-ws-tw-planning"),
    ).toHaveAttribute("aria-label", "Running");

    // awaiting_approval renders with Needs approval badge & needs_you state
    const approvalCard = screen.getByTestId("captain-workstream-ws-tw-approval");
    expect(approvalCard.getAttribute("data-workstream-state")).toBe("needs_you");
    expect(screen.getByText("Needs approval")).toBeTruthy();
    expect(
      screen.getByTestId("captain-workstream-teamwork-ws-tw-approval").textContent,
    ).toBe("Teamwork 0/4");

    // failed renders as Failed with progress
    const failedCard = screen.getByTestId("captain-workstream-ws-tw-failed");
    expect(failedCard.getAttribute("data-workstream-state")).toBe("failed");
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(
      screen.getByTestId("captain-workstream-teamwork-ws-tw-failed").textContent,
    ).toBe("Teamwork 1/3");

    // Header counts reflect 1 needs you, 2 running, 1 failed
    const headerCounts =
      screen.getByTestId("captain-workstreams-header-counts").textContent ?? "";
    expect(headerCounts).toContain("1 needs you");
    expect(headerCounts).toContain("2 running");
    expect(headerCounts).toContain("1 failed");
    expect(headerCounts).not.toContain("idle");
  });

  it("resolveWorkstreamState falls back to teamworkStatus when state is omitted or stale idle", () => {
    const base: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: undefined,
    };

    expect(
      resolveWorkstreamState({ ...base, teamworkStatus: "planning" }),
    ).toBe("running");
    expect(
      resolveWorkstreamState({ ...base, state: "idle", teamworkStatus: "running" }),
    ).toBe("running");
    expect(
      resolveWorkstreamState({ ...base, teamworkStatus: "synthesizing" }),
    ).toBe("running");
    expect(
      resolveWorkstreamState({ ...base, state: "idle", teamworkStatus: "awaiting_approval" }),
    ).toBe("needs_you");
    expect(
      resolveWorkstreamState({ ...base, teamworkStatus: "failed" }),
    ).toBe("failed");
    expect(
      resolveWorkstreamState({ ...base, teamworkStatus: "blocked" }),
    ).toBe("failed");
  });

  it("resolveWorkstreamState lets explicit merged status win over needs_you/running/failed", () => {
    const base: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "needs_you",
      workstreamStatus: "merged",
    };

    expect(resolveWorkstreamState(base)).toBe("merged");
    expect(
      resolveWorkstreamState({ ...base, hasPendingPermission: true }),
    ).toBe("merged");
    expect(
      resolveWorkstreamState({ ...base, state: "running", isRunning: true }),
    ).toBe("merged");
    expect(
      resolveWorkstreamState({
        ...base,
        state: "failed",
        teamworkStatus: "failed",
      }),
    ).toBe("merged");

    // Non-merged statuses keep derived precedence.
    expect(resolveWorkstreamState({ ...base, workstreamStatus: null })).toBe(
      "needs_you",
    );
    expect(
      resolveWorkstreamState({
        ...base,
        state: "running",
        isRunning: true,
        workstreamStatus: null,
      }),
    ).toBe("running");
  });

  it("renders delegated Project Captain cards with Project Captain badge, project pill, nested workstream counts, and click-to-open alongside regular workstreams", () => {
    const onOpenSession = vi.fn();
    const mixed: CaptainWorkstreamSummary[] = [
      {
        sessionId: "pc-api",
        title: "Captain — helix-api",
        projectId: "proj-1",
        projectName: "helix-api",
        agentConnectionId: "agent-1",
        worktreePath: null,
        worktreeBranch: null,
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview: "Coordinating OAuth token refresh and rate limits.",
        isProjectCaptain: true,
        nestedActiveWorkstreamCount: 2,
        nestedWorkstreamCount: 3,
        delegationId: "del-1",
        delegationStatus: "active",
        createdAt: "2026-12-25T00:00:00Z",
        updatedAt: "2026-12-25T00:05:00Z",
      },
      {
        sessionId: "pc-web",
        title: "Captain — helix-web",
        projectId: "proj-2",
        projectName: "helix-web",
        agentConnectionId: "agent-1",
        worktreePath: null,
        worktreeBranch: null,
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "ready",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview: "Completed responsive login updates.",
        isProjectCaptain: true,
        nestedActiveWorkstreamCount: 0,
        nestedWorkstreamCount: 2,
        delegationId: "del-2",
        delegationStatus: "completed",
        createdAt: "2026-12-25T00:00:00Z",
        updatedAt: "2026-12-25T00:04:00Z",
      },
      sampleWorkstreams[0],
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={mixed}
        onOpenSession={onOpenSession}
      />,
    );

    // Delegated Project Captain #1: running with 2 active / 3 total nested workstreams
    const pcApiCard = screen.getByTestId("captain-workstream-pc-api");
    expect(pcApiCard.getAttribute("data-project-captain")).toBe("true");
    expect(
      screen.getByTestId("captain-workstream-project-captain-badge-pc-api")
        .textContent,
    ).toContain("Project Captain");
    expect(
      screen.getByTestId("captain-workstream-project-pill-pc-api").textContent,
    ).toContain("helix-api");
    expect(
      screen.getByTestId("captain-workstream-nested-count-pc-api").textContent,
    ).toBe("2 active / 3 workstreams");

    // Delegated Project Captain #2: ready with 0 active · 2 workstreams
    const pcWebCard = screen.getByTestId("captain-workstream-pc-web");
    expect(pcWebCard.getAttribute("data-project-captain")).toBe("true");
    expect(
      screen.getByTestId("captain-workstream-project-captain-badge-pc-web")
        .textContent,
    ).toContain("Project Captain");
    expect(
      screen.getByTestId("captain-workstream-project-pill-pc-web").textContent,
    ).toContain("helix-web");
    expect(
      screen.getByTestId("captain-workstream-nested-count-pc-web").textContent,
    ).toBe("0 active · 2 workstreams");

    // Regular workstream has no Project Captain badge or nested count
    const regularCard = screen.getByTestId("captain-workstream-ws-1");
    expect(regularCard.getAttribute("data-project-captain")).toBeNull();
    expect(
      screen.queryByTestId("captain-workstream-project-captain-badge-ws-1"),
    ).toBeNull();
    expect(
      screen.queryByTestId("captain-workstream-nested-count-ws-1"),
    ).toBeNull();

    // Click-to-open works for delegated Project Captain via whole card click and overflow menu
    fireEvent.click(screen.getByTestId("captain-workstream-pc-api"));
    expect(onOpenSession).toHaveBeenCalledWith("pc-api");

    fireEvent.click(screen.getByTestId("captain-workstream-pc-web"));
    expect(onOpenSession).toHaveBeenCalledWith("pc-web");
  });

  it("renders as a docked right-side panel on desktop and a mobile slide-over drawer with backdrop and Escape close", () => {
    const onClose = vi.fn();

    render(
      <CaptainWorkstreamsDrawer
        workstreams={sampleWorkstreams}
        onOpenSession={vi.fn()}
        onClose={onClose}
      />,
    );

    const drawer = screen.getByTestId("captain-workstreams-drawer");
    expect(drawer.tagName).toBe("ASIDE");
    // Desktop docked right-panel layout
    expect(drawer.className).toContain("md:relative");
    expect(drawer.className).toContain("md:z-10");
    expect(drawer.className).toContain("md:shrink-0");
    expect(drawer.className).toContain("border-l");
    // Mobile overlay drawer + bottom safe-area inset
    expect(drawer.className).toContain("fixed");
    expect(drawer.className).toContain("inset-y-0");
    expect(drawer.className).toContain("right-0");
    expect(drawer.className).toContain("pb-[env(safe-area-inset-bottom)]");

    // Vertical stack list inside the right panel
    const activeList = screen.getByTestId("captain-workstreams-active-list");
    expect(activeList.className).toContain("flex-col");

    // Mobile backdrop scrim closes drawer on tap
    const backdrop = screen.getByTestId("captain-workstreams-backdrop");
    expect(backdrop.className).toContain("fixed");
    expect(backdrop.className).toContain("md:hidden");
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape key closes drawer
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);

    // Close X button closes drawer
    fireEvent.click(
      screen.getByRole("button", { name: "Close workstreams drawer" }),
    );
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("hides merged workstreams by default, toggles status filter pills cleanly, and sorts by priority group then updatedAt desc", () => {
    const unsortedWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged-older",
        title: "Older merged PR",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        updatedAt: "2026-12-25T01:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-ready-1",
        title: "Ready PR task",
        state: "ready",
        workstreamStatus: "ready",
        isRunning: false,
        updatedAt: "2026-12-25T05:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-queued-1",
        title: "Queued task",
        state: "idle",
        isRunning: false,
        isQueued: true,
        queuePosition: 1,
        updatedAt: "2026-12-25T06:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-running-older",
        title: "Running older task",
        state: "running",
        isRunning: true,
        updatedAt: "2026-12-25T02:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-running-newer",
        title: "Running newer task",
        state: "running",
        isRunning: true,
        updatedAt: "2026-12-25T04:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-failed-1",
        title: "Failed CI task",
        state: "failed",
        workstreamStatus: "failed",
        isRunning: false,
        updatedAt: "2026-12-25T01:30:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged-newer",
        title: "Newer merged PR",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        updatedAt: "2026-12-25T07:00:00Z",
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={unsortedWorkstreams}
        onOpenSession={vi.fn()}
        onClearCompleted={vi.fn()}
      />,
    );

    // Active header count excludes the 2 merged items -> 5
    expect(screen.getByTestId("captain-workstreams-active-count").textContent).toBe("5");

    // Default aria-pressed states: failed/running/queued/ready ON, merged OFF
    const failedPill = screen.getByTestId("captain-workstreams-filter-failed");
    const runningPill = screen.getByTestId("captain-workstreams-filter-running");
    const queuedPill = screen.getByTestId("captain-workstreams-filter-queued");
    const readyPill = screen.getByTestId("captain-workstreams-filter-ready");
    const mergedPill = screen.getByTestId("captain-workstreams-filter-merged");

    expect(failedPill).toHaveAttribute("aria-pressed", "true");
    expect(runningPill).toHaveAttribute("aria-pressed", "true");
    expect(queuedPill).toHaveAttribute("aria-pressed", "true");
    expect(readyPill).toHaveAttribute("aria-pressed", "true");
    expect(mergedPill).toHaveAttribute("aria-pressed", "false");

    // Merged cards are hidden by default; active cards sorted Failed -> Running (newer first) -> Queued -> Ready
    const getVisibleIds = () =>
      Array.from(
        screen.getByTestId("captain-workstreams-active-list").children,
      ).map((el) => el.getAttribute("data-testid"));

    expect(getVisibleIds()).toEqual([
      "captain-workstream-ws-failed-1",
      "captain-workstream-ws-running-newer",
      "captain-workstream-ws-running-older",
      "captain-workstream-ws-queued-1",
      "captain-workstream-ws-ready-1",
    ]);

    // Toggling Merged ON appends merged cards at the end, sorted by updatedAt desc
    fireEvent.click(mergedPill);
    expect(mergedPill).toHaveAttribute("aria-pressed", "true");
    expect(getVisibleIds()).toEqual([
      "captain-workstream-ws-failed-1",
      "captain-workstream-ws-running-newer",
      "captain-workstream-ws-running-older",
      "captain-workstream-ws-queued-1",
      "captain-workstream-ws-ready-1",
      "captain-workstream-ws-merged-newer",
      "captain-workstream-ws-merged-older",
    ]);

    // Toggling Running and Ready OFF hides those groups cleanly
    fireEvent.click(runningPill);
    fireEvent.click(readyPill);
    expect(runningPill).toHaveAttribute("aria-pressed", "false");
    expect(readyPill).toHaveAttribute("aria-pressed", "false");
    expect(getVisibleIds()).toEqual([
      "captain-workstream-ws-failed-1",
      "captain-workstream-ws-queued-1",
      "captain-workstream-ws-merged-newer",
      "captain-workstream-ws-merged-older",
    ]);

    // Toggling Merged OFF hides merged cards again
    fireEvent.click(mergedPill);
    expect(mergedPill).toHaveAttribute("aria-pressed", "false");
    expect(getVisibleIds()).toEqual([
      "captain-workstream-ws-failed-1",
      "captain-workstream-ws-queued-1",
    ]);
  });

  it("shows helpful filtered-empty state with 1-tap Show merged button when only merged workstreams exist", () => {
    const mergedOnly: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-m1",
        title: "Merged PR #101",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        updatedAt: "2026-12-25T02:00:00Z",
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-m2",
        title: "Merged PR #102",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        updatedAt: "2026-12-25T03:00:00Z",
      },
    ];

    render(
      <CaptainWorkstreamsDrawer
        workstreams={mergedOnly}
        onOpenSession={vi.fn()}
        onClearCompleted={vi.fn()}
      />,
    );

    // Header active badge shows 0 while merged pill shows "2 merged" (OFF)
    expect(screen.getByTestId("captain-workstreams-active-count").textContent).toBe("0");
    expect(screen.getByTestId("captain-workstreams-filter-merged")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("captain-workstreams-clear-completed")).toBeTruthy();

    // Filtered empty state explains all caught up and offers 1-tap Show 2 merged
    const emptyBox = screen.getByTestId("captain-workstreams-filtered-empty");
    expect(emptyBox.textContent).toContain("All caught up");
    expect(emptyBox.textContent).toContain("2 merged");

    fireEvent.click(screen.getByTestId("captain-workstreams-show-merged"));
    expect(screen.getByTestId("captain-workstreams-filter-merged")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByTestId("captain-workstreams-filtered-empty")).toBeNull();
    expect(screen.getByTestId("captain-workstream-ws-m2")).toBeTruthy();
    expect(screen.getByTestId("captain-workstream-ws-m1")).toBeTruthy();
  });

  it("renders a Helper badge on lightweight helper workstreams", () => {
    const helperWorkstream: CaptainWorkstreamSummary = {
      sessionId: "ws-helper-1",
      title: "Quick PR Triage",
      projectId: "proj-1",
      projectName: "Helix",
      agentConnectionId: "agent-1",
      worktreePath: null,
      worktreeBranch: null,
      isRunning: true,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "running",
      isHelper: true,
      lastMessagePreview: "Checking open PRs…",
      createdAt: "2026-12-25T00:00:00Z",
      updatedAt: "2026-12-25T00:01:00Z",
    };

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[helperWorkstream]}
        onOpenSession={vi.fn()}
      />,
    );

    const card = screen.getByTestId("captain-workstream-ws-helper-1");
    expect(card).toHaveAttribute("data-helper", "true");
    const badge = screen.getByTestId(
      "captain-workstream-helper-badge-ws-helper-1",
    );
    expect(badge.textContent).toContain("Helper");
  });

  it("supports hover quick actions and portaled overflow menu (Reference, Copy with feedback, Open, Stop, Escape & outside-click close)", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onOpenSession = vi.fn();
    const onReferenceWorkstream = vi.fn();
    const onCancelWorkstream = vi.fn();
    const onClose = vi.fn();

    try {
      render(
        <CaptainWorkstreamsDrawer
          workstreams={[sampleWorkstreams[0]]}
          onOpenSession={onOpenSession}
          onReferenceWorkstream={onReferenceWorkstream}
          onCancelWorkstream={onCancelWorkstream}
          onClose={onClose}
        />,
      );

      // Hover quick action: Reference in Captain (stops propagation)
      const quickRefBtn = screen.getByTestId("captain-workstream-reference-ws-1");
      fireEvent.click(quickRefBtn);
      expect(onReferenceWorkstream).toHaveBeenCalledTimes(1);
      expect(onReferenceWorkstream).toHaveBeenCalledWith(sampleWorkstreams[0]);
      expect(onOpenSession).not.toHaveBeenCalled();

      // Open overflow menu via ⋮ trigger (stops propagation)
      const menuTrigger = screen.getByTestId(
        "captain-workstream-menu-trigger-ws-1",
      );
      fireEvent.click(menuTrigger);
      expect(onOpenSession).not.toHaveBeenCalled();
      expect(menuTrigger).toHaveAttribute("aria-expanded", "true");

      const menu = screen.getByTestId("captain-workstream-menu-ws-1");
      expect(menu).toHaveAttribute("role", "menu");

      // Menu item: Copy workstream reference + brief Copied! feedback
      const copyItem = screen.getByTestId("captain-workstream-menu-copy-ws-1");
      expect(copyItem).toHaveTextContent("Copy workstream reference");
      await act(async () => {
        fireEvent.click(copyItem);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(writeText).toHaveBeenCalledWith(
        'Workstream "Implement auth middleware" (session_id: ws-1)',
      );
      expect(copyItem).toHaveTextContent("Copied!");
      expect(onOpenSession).not.toHaveBeenCalled();

      // Menu item: Copy branch name + per-item feedback (reference item resets)
      const copyBranchItem = screen.getByTestId(
        "captain-workstream-menu-copy-branch-ws-1",
      );
      expect(copyBranchItem).toHaveTextContent("Copy branch name");
      await act(async () => {
        fireEvent.click(copyBranchItem);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(writeText).toHaveBeenLastCalledWith("feat/auth-middleware");
      expect(copyBranchItem).toHaveTextContent("Branch copied!");
      expect(copyItem).toHaveTextContent("Copy workstream reference");

      // Menu item: Copy worktree path + per-item feedback (branch item resets)
      const copyWorktreeItem = screen.getByTestId(
        "captain-workstream-menu-copy-worktree-ws-1",
      );
      expect(copyWorktreeItem).toHaveTextContent("Copy worktree path");
      await act(async () => {
        fireEvent.click(copyWorktreeItem);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(writeText).toHaveBeenLastCalledWith("/tmp/wt-auth");
      expect(copyWorktreeItem).toHaveTextContent("Path copied!");
      expect(copyBranchItem).toHaveTextContent("Copy branch name");
      expect(copyItem).toHaveTextContent("Copy workstream reference");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(copyWorktreeItem).toHaveTextContent("Copy worktree path");
      expect(copyItem).toHaveTextContent("Copy workstream reference");

      // Escape closes the overflow menu WITHOUT closing the drawer
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("captain-workstream-menu-ws-1")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Re-open menu and close on outside mousedown
      fireEvent.click(menuTrigger);
      expect(screen.getByTestId("captain-workstream-menu-ws-1")).toBeTruthy();
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId("captain-workstream-menu-ws-1")).toBeNull();

      // Re-open menu -> Reference in Captain
      fireEvent.click(menuTrigger);
      fireEvent.click(
        screen.getByTestId("captain-workstream-menu-reference-ws-1"),
      );
      expect(onReferenceWorkstream).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("captain-workstream-menu-ws-1")).toBeNull();
      expect(onOpenSession).not.toHaveBeenCalled();

      // Re-open menu -> Open session
      fireEvent.click(menuTrigger);
      fireEvent.click(screen.getByTestId("captain-workstream-menu-open-ws-1"));
      expect(onOpenSession).toHaveBeenCalledWith("ws-1");
      expect(screen.queryByTestId("captain-workstream-menu-ws-1")).toBeNull();

      // Re-open menu -> Stop workstream opens confirmation modal
      fireEvent.click(menuTrigger);
      fireEvent.click(screen.getByTestId("captain-workstream-menu-stop-ws-1"));
      expect(screen.queryByTestId("captain-workstream-menu-ws-1")).toBeNull();
      const dialog = screen.getByRole("dialog", { name: "Stop workstream?" });
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Stop workstream" }),
      );
      expect(onCancelWorkstream).toHaveBeenCalledWith("ws-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows copy branch and copy worktree path menu items only when those fields are set", () => {
    const branchOnly: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      sessionId: "ws-branch-only",
      title: "Branch only workstream",
      worktreeBranch: "feat/branch-only",
      worktreePath: null,
    };
    const pathOnly: CaptainWorkstreamSummary = {
      ...sampleWorkstreams[0],
      sessionId: "ws-path-only",
      title: "Path only workstream",
      worktreeBranch: null,
      worktreePath: "/tmp/wt-path-only",
    };

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[branchOnly, pathOnly, sampleWorkstreams[2]]}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-branch-only"),
    );
    const branchMenu = screen.getByTestId(
      "captain-workstream-menu-ws-branch-only",
    );
    expect(
      within(branchMenu).getByTestId(
        "captain-workstream-menu-copy-branch-ws-branch-only",
      ),
    ).toBeTruthy();
    expect(
      within(branchMenu).queryByTestId(
        "captain-workstream-menu-copy-worktree-ws-branch-only",
      ),
    ).toBeNull();

    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-path-only"),
    );
    const pathMenu = screen.getByTestId("captain-workstream-menu-ws-path-only");
    expect(
      within(pathMenu).queryByTestId(
        "captain-workstream-menu-copy-branch-ws-path-only",
      ),
    ).toBeNull();
    expect(
      within(pathMenu).getByTestId(
        "captain-workstream-menu-copy-worktree-ws-path-only",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-3"));
    const emptyMenu = screen.getByTestId("captain-workstream-menu-ws-3");
    expect(
      within(emptyMenu).queryByTestId("captain-workstream-menu-copy-branch-ws-3"),
    ).toBeNull();
    expect(
      within(emptyMenu).queryByTestId(
        "captain-workstream-menu-copy-worktree-ws-3",
      ),
    ).toBeNull();
    expect(
      within(emptyMenu).getByTestId("captain-workstream-menu-copy-ws-3"),
    ).toBeTruthy();
  });

  it("persists filter pill selection across close/reopen (unmount/remount) via localStorage", () => {
    const filterWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-running",
        title: "Running task",
        state: "running",
        workstreamStatus: null,
        isRunning: true,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[1],
        sessionId: "ws-ready",
        title: "Ready task",
        state: "ready",
        workstreamStatus: "ready",
        isRunning: false,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged",
        title: "Merged task",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        dismissedAt: null,
      },
    ];

    const { unmount } = render(
      <CaptainWorkstreamsDrawer
        workstreams={filterWorkstreams}
        onOpenSession={vi.fn()}
      />,
    );

    const readyPill = screen.getByTestId("captain-workstreams-filter-ready");
    expect(readyPill).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("captain-workstream-ws-running")).toBeTruthy();
    expect(screen.getByTestId("captain-workstream-ws-ready")).toBeTruthy();
    expect(screen.queryByTestId("captain-workstream-ws-merged")).toBeNull();

    // Simulate filtering by "running" (turn "ready" off)
    fireEvent.click(readyPill);
    expect(readyPill).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("captain-workstream-ws-running")).toBeTruthy();
    expect(screen.queryByTestId("captain-workstream-ws-ready")).toBeNull();

    expect(
      JSON.parse(
        window.localStorage.getItem("helix_captain_workstreams_filters") ??
          "null",
      ),
    ).toEqual({
      needs_you: true,
      failed: true,
      running: true,
      watching: true,
      queued: true,
      ready: false,
      idle: true,
      merged: false,
    });

    // Close drawer (unmount) then reopen (remount)
    unmount();
    render(
      <CaptainWorkstreamsDrawer
        workstreams={filterWorkstreams}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("captain-workstreams-filter-ready"),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByTestId("captain-workstreams-filter-running"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("captain-workstream-ws-running")).toBeTruthy();
    expect(screen.queryByTestId("captain-workstream-ws-ready")).toBeNull();
  });

  it("falls back to default filters for corrupt or malformed stored state without throwing", () => {
    const filterWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-running",
        title: "Running task",
        state: "running",
        workstreamStatus: null,
        isRunning: true,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[1],
        sessionId: "ws-ready",
        title: "Ready task",
        state: "ready",
        workstreamStatus: "ready",
        isRunning: false,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged",
        title: "Merged task",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        dismissedAt: null,
      },
    ];

    window.localStorage.setItem(
      "helix_captain_workstreams_filters",
      "not-json",
    );
    const first = render(
      <CaptainWorkstreamsDrawer
        workstreams={filterWorkstreams}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      screen.getByTestId("captain-workstreams-filter-ready"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("captain-workstreams-filter-running"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("captain-workstreams-filter-merged"),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("captain-workstream-ws-running")).toBeTruthy();
    expect(screen.getByTestId("captain-workstream-ws-ready")).toBeTruthy();
    expect(screen.queryByTestId("captain-workstream-ws-merged")).toBeNull();
    first.unmount();

    // Non-boolean values for known keys and unknown keys are ignored
    window.localStorage.setItem(
      "helix_captain_workstreams_filters",
      JSON.stringify({ ready: "nope", running: 0, bogus: false }),
    );
    render(
      <CaptainWorkstreamsDrawer
        workstreams={filterWorkstreams}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      screen.getByTestId("captain-workstreams-filter-ready"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("captain-workstreams-filter-running"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("captain-workstreams-filter-merged"),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("captain-workstream-ws-running")).toBeTruthy();
    expect(screen.getByTestId("captain-workstream-ws-ready")).toBeTruthy();
    expect(screen.queryByTestId("captain-workstream-ws-merged")).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem("helix_captain_workstreams_filters") ??
          "null",
      ),
    ).toEqual({
      needs_you: true,
      failed: true,
      running: true,
      watching: true,
      queued: true,
      ready: true,
      idle: true,
      merged: false,
    });
  });

  it("restores only stored boolean values for known filter keys and ignores unknown keys", () => {
    const filterWorkstreams: CaptainWorkstreamSummary[] = [
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-running",
        title: "Running task",
        state: "running",
        workstreamStatus: null,
        isRunning: true,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[1],
        sessionId: "ws-ready",
        title: "Ready task",
        state: "ready",
        workstreamStatus: "ready",
        isRunning: false,
        dismissedAt: null,
      },
      {
        ...sampleWorkstreams[0],
        sessionId: "ws-merged",
        title: "Merged task",
        state: "merged",
        workstreamStatus: "merged",
        isRunning: false,
        dismissedAt: null,
      },
    ];

    window.localStorage.setItem(
      "helix_captain_workstreams_filters",
      JSON.stringify({ ready: false, merged: true, bogus: true }),
    );
    render(
      <CaptainWorkstreamsDrawer
        workstreams={filterWorkstreams}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("captain-workstreams-filter-ready"),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByTestId("captain-workstreams-filter-running"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByTestId("captain-workstreams-filter-merged"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("captain-workstream-ws-ready")).toBeNull();
    expect(screen.getByTestId("captain-workstream-ws-running")).toBeTruthy();
    expect(screen.getByTestId("captain-workstream-ws-merged")).toBeTruthy();

    expect(
      JSON.parse(
        window.localStorage.getItem("helix_captain_workstreams_filters") ??
          "null",
      ),
    ).toEqual({
      needs_you: true,
      failed: true,
      running: true,
      watching: true,
      queued: true,
      ready: false,
      idle: true,
      merged: true,
    });
  });
});

describe("CaptainMessageCard split workstream pills", () => {
  it("renders split pills with separate Open and Reference buttons when onReferenceWorkstream is provided", () => {
    const onOpenSession = vi.fn();
    const onReferenceWorkstream = vi.fn();
    const message: Message = {
      id: "msg-split-1",
      session_id: "cap-1",
      role: "assistant",
      content: "Auth workstream updated.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "update",
        relatedSessionIds: ["ws-1"],
      }),
      created_at: "2026-12-25T00:05:00Z",
    };

    render(
      <CaptainMessageCard
        message={message}
        sessionId="cap-1"
        workstreams={sampleWorkstreams}
        onOpenSession={onOpenSession}
        onReferenceWorkstream={onReferenceWorkstream}
      />,
    );

    const pill = screen.getByTestId("captain-related-workstream-pill-ws-1");
    const openBtn = within(pill).getByRole("button", {
      name: "Implement auth middleware",
    });
    const refBtn = screen.getByTestId("captain-related-workstream-ref-ws-1");

    fireEvent.click(openBtn);
    expect(onOpenSession).toHaveBeenCalledWith("ws-1");
    expect(onReferenceWorkstream).not.toHaveBeenCalled();

    fireEvent.click(refBtn);
    expect(onReferenceWorkstream).toHaveBeenCalledWith("ws-1");
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });
});

describe("CaptainStatusBar queued workstreams chip", () => {
  it("shows queued count chip when workstreams are waiting for resources", () => {
    render(
      <CaptainStatusBar
        liveState={null}
        workstreamCount={2}
        runningWorkstreamCount={1}
        queuedWorkstreamCount={1}
        onToggleWorkstreams={vi.fn()}
        onToggleInternalLog={vi.fn()}
      />,
    );

    const chip = screen.getByTestId("captain-status-queued-chip");
    expect(chip).toHaveTextContent("1 queued");
    expect(chip).toHaveAttribute("title", "Queued · waiting for resources");
  });
});

describe("CaptainInternalLogPanel", () => {
  it("renders persisted internal messages and live traces with working category filters", () => {
    const internalMessages: Message[] = [
      {
        id: "int-1",
        session_id: "cap-1",
        role: "thought",
        content: "Evaluating whether to split backend and frontend tasks.",
        visibility: "internal",
        created_at: "2026-12-25T00:01:00Z",
      },
      {
        id: "int-2",
        session_id: "cap-1",
        role: "system",
        content: "[Workspace Update] Child ws-1 finished.",
        visibility: "internal",
        created_at: "2026-12-25T00:02:00Z",
      },
    ];

    const liveTraces: CaptainInternalTraceEvent[] = [
      {
        sessionId: "cap-1",
        turnId: "turn-1",
        turnKind: "user",
        traceType: "tool_call",
        summary: "app_create_session(Implement auth middleware)",
        payload: { useWorktree: true },
        timestamp: "2026-12-25T00:03:00Z",
      },
    ];

    render(
      <CaptainInternalLogPanel
        internalMessages={internalMessages}
        liveTraces={liveTraces}
      />,
    );

    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(1);
    expect(
      screen.getByText("app_create_session(Implement auth middleware)"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Wakeups" }));
    expect(screen.getAllByTestId("captain-internal-log-entry")).toHaveLength(1);
    expect(screen.getByText(/Child ws-1 finished/i)).toBeTruthy();
  });
});
