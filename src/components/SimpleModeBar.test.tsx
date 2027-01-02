import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SimpleModeBar, { SimpleModeBottomNav } from "./SimpleModeBar";
import { formatCompactRelativeTime } from "./CaptainSwitcher";
import type { Project, Session } from "../types";

const projects: Project[] = [
  {
    id: "proj-1",
    name: "helix-acp",
    description: "",
    instructions: "",
    working_dir: "C:/dev/helix-acp",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  },
  {
    id: "proj-2",
    name: "Health",
    description: "",
    instructions: "",
    working_dir: "C:/dev/health",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  },
];

const captainSessions: Session[] = [
  {
    id: "cap-1",
    project_id: null,
    title: "Workspace Captain",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T13:45:00Z",
  },
  {
    id: "cap-2",
    project_id: "proj-1",
    title: "helix-acp Captain",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
  },
];

describe("SimpleModeBar", () => {
  it("switches between Captain threads by explicit title and opens inline scope picker for + New", async () => {
    const user = userEvent.setup();
    const onSelectCaptainSession = vi.fn();
    const onNewCaptainSession = vi.fn();
    const onToggleInbox = vi.fn();

    render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        runningSessionIds={new Set(["cap-2"])}
        inboxBadgeCount={3}
        showingInbox={false}
        onSelectCaptainSession={onSelectCaptainSession}
        onNewCaptainSession={onNewCaptainSession}
        onToggleInbox={onToggleInbox}
      />,
    );

    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
    expect(screen.getByTestId("simple-captain-switcher")).toHaveAttribute(
      "data-captain-variant",
      "bar",
    );
    expect(screen.getByTestId("simple-needs-attention-btn")).toHaveTextContent(
      "Needs Attention",
    );
    expect(screen.getByTestId("simple-needs-attention-count")).toHaveTextContent(
      "3",
    );

    await user.click(screen.getByTestId("simple-captain-switcher"));
    expect(screen.getByTestId("simple-captain-switcher-menu")).toBeInTheDocument();
    expect(screen.getByText("helix-acp Captain")).toBeInTheDocument();
    expect(screen.getByText("helix-acp")).toBeInTheDocument();

    await user.click(screen.getByText("helix-acp Captain"));
    expect(onSelectCaptainSession).toHaveBeenCalledWith(captainSessions[1]);

    // + New opens inline scope picker (Workspace + projects with monograms + Back)
    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-new-captain-btn"));
    expect(
      screen.getByTestId("simple-new-captain-scope-picker"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("simple-new-captain-workspace")).toHaveTextContent(
      "Workspace",
    );
    expect(screen.getByTestId("simple-new-captain-project-proj-1")).toHaveTextContent(
      "HA",
    );
    expect(screen.getByTestId("simple-new-captain-project-proj-1")).toHaveTextContent(
      "helix-acp",
    );
    expect(screen.getByTestId("simple-new-captain-project-proj-2")).toHaveTextContent(
      "HE",
    );
    expect(screen.getByTestId("simple-new-captain-project-proj-2")).toHaveTextContent(
      "Health",
    );

    // Back returns to the Captain list without creating a new Captain
    await user.click(screen.getByTestId("simple-new-captain-back"));
    expect(
      screen.queryByTestId("simple-new-captain-scope-picker"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("helix-acp Captain")).toBeInTheDocument();
    expect(onNewCaptainSession).not.toHaveBeenCalled();

    // Selecting a project calls onNewCaptainSession with that projectId
    await user.click(screen.getByTestId("simple-new-captain-btn"));
    await user.click(screen.getByTestId("simple-new-captain-project-proj-2"));
    expect(onNewCaptainSession).toHaveBeenCalledWith("proj-2");

    // Selecting Workspace calls onNewCaptainSession(null)
    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-new-captain-btn"));
    await user.click(screen.getByTestId("simple-new-captain-workspace"));
    expect(onNewCaptainSession).toHaveBeenCalledWith(null);

    await user.click(screen.getByTestId("simple-needs-attention-btn"));
    expect(onToggleInbox).toHaveBeenCalledTimes(1);
  });

  it("directly creates a Workspace Captain when no projects exist", async () => {
    const user = userEvent.setup();
    const onNewCaptainSession = vi.fn();

    render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={[]}
        inboxBadgeCount={0}
        showingInbox={false}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={onNewCaptainSession}
        onToggleInbox={vi.fn()}
      />,
    );

    expect(screen.getByTestId("simple-needs-attention-btn")).toHaveTextContent(
      "Inbox",
    );
    expect(
      screen.queryByTestId("simple-needs-attention-count"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-new-captain-btn"));
    expect(onNewCaptainSession).toHaveBeenCalledWith(null);
  });

  it("formats compact relative timestamps cleanly", () => {
    const now = Date.parse("2026-12-25T14:00:00Z");
    expect(formatCompactRelativeTime("2026-12-25T13:59:30Z", now)).toBe("now");
    expect(formatCompactRelativeTime("2026-12-25T13:07:00Z", now)).toBe("53m");
    expect(formatCompactRelativeTime("2026-12-25T11:00:00Z", now)).toBe("3h");
    expect(formatCompactRelativeTime("2026-12-23T14:00:00Z", now)).toBe("2d");
  });

  it("renders centered view switcher (Chat | Mission Control | Inbox | PRs | Issues), respects visibility flags, and highlights active view", async () => {
    const user = userEvent.setup();
    const onSelectView = vi.fn();

    const { rerender } = render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={1}
        showingInbox={false}
        activeView="prs"
        prBadgeCount={2}
        onSelectView={onSelectView}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );

    expect(screen.getByTestId("simple-view-switcher")).toBeInTheDocument();
    expect(screen.getByTestId("simple-view-inbox")).toBeInTheDocument();
    expect(screen.getByTestId("simple-view-prs")).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByTestId("simple-view-chat")).not.toHaveAttribute(
      "aria-current",
    );

    await user.click(screen.getByTestId("simple-view-chat"));
    expect(onSelectView).toHaveBeenCalledWith("chat");

    await user.click(screen.getByTestId("simple-view-mission-control"));
    expect(onSelectView).toHaveBeenCalledWith("mission_control");

    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(onSelectView).toHaveBeenCalledWith("inbox");

    await user.click(screen.getByTestId("simple-view-issues"));
    expect(onSelectView).toHaveBeenCalledWith("issues");

    // Respects sidebar visibility settings
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={0}
        showingInbox={false}
        activeView="chat"
        showMissionControl={false}
        showInbox={true}
        showPullRequests={false}
        showIssues={false}
        onSelectView={onSelectView}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );
    expect(screen.getByTestId("simple-view-chat")).toBeInTheDocument();
    expect(screen.getByTestId("simple-view-inbox")).toBeInTheDocument();
    expect(screen.queryByTestId("simple-view-mission-control")).toBeNull();
    expect(screen.queryByTestId("simple-view-prs")).toBeNull();
    expect(screen.queryByTestId("simple-view-issues")).toBeNull();
  });

  it("renders per-Captain unread dots on Chat nav pill, switcher button, and thread rows (green for milestone, primary for update) and clears when read", async () => {
    const user = userEvent.setup();

    const { rerender } = render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        unreadCaptainSessions={{ "cap-1": "update", "cap-2": "milestone" }}
        inboxBadgeCount={0}
        showingInbox={false}
        activeView="mission_control"
        onSelectView={vi.fn()}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );

    // Away from Chat: Chat nav pill shows green milestone dot (milestone takes precedence over update)
    const chatDot = screen.getByTestId("simple-view-chat-unread-dot");
    expect(chatDot).toHaveAttribute("data-unread-kind", "milestone");
    expect(chatDot.className).toContain("bg-emerald-500");

    // Switcher button shows green dot because another Captain thread (cap-2) has an unread milestone
    const switcherDot = screen.getByTestId(
      "simple-captain-switcher-unread-dot",
    );
    expect(switcherDot).toHaveAttribute("data-unread-kind", "milestone");
    expect(switcherDot.className).toContain("bg-emerald-500");

    // Open switcher menu: each unread row shows its specific unread kind dot
    await user.click(screen.getByTestId("simple-captain-switcher"));
    const row1Dot = screen.getByTestId("simple-captain-row-unread-dot-cap-1");
    expect(row1Dot).toHaveAttribute("data-unread-kind", "update");
    expect(row1Dot.className).toContain("bg-primary");
    const row2Dot = screen.getByTestId("simple-captain-row-unread-dot-cap-2");
    expect(row2Dot).toHaveAttribute("data-unread-kind", "milestone");
    expect(row2Dot.className).toContain("bg-emerald-500");

    // Returning to Chat view hides the Chat nav pill dot; with only update on other thread, switcher shows primary dot
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        unreadCaptainSessions={{ "cap-2": "update" }}
        inboxBadgeCount={0}
        showingInbox={false}
        activeView="chat"
        onSelectView={vi.fn()}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("simple-view-chat-unread-dot"),
    ).not.toBeInTheDocument();
    const updatedSwitcherDot = screen.getByTestId(
      "simple-captain-switcher-unread-dot",
    );
    expect(updatedSwitcherDot).toHaveAttribute("data-unread-kind", "update");
    expect(updatedSwitcherDot.className).toContain("bg-primary");

    // Clearing unread state removes all unread dots
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-2"
        projects={projects}
        unreadCaptainSessions={{}}
        inboxBadgeCount={0}
        showingInbox={false}
        activeView="chat"
        onSelectView={vi.fn()}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("simple-view-chat-unread-dot"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("simple-captain-switcher-unread-dot"),
    ).not.toBeInTheDocument();
  });

  it("uses a single compact top row on mobile (< lg) and a 3-column grid on desktop (lg+)", () => {
    const { rerender } = render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={3}
        showingInbox={false}
        activeView="chat"
        prBadgeCount={2}
        onSelectView={vi.fn()}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("simple-mode-bar");
    expect(bar.className).toContain("h-9");
    expect(bar.className).toContain("lg:h-10");
    expect(bar.className).toContain("grid-cols-[minmax(0,1fr)_auto]");
    expect(bar.className).toContain(
      "lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]",
    );

    // Left: Captain switcher shrinks/truncates cleanly instead of overflowing
    const captainBtn = screen.getByTestId("simple-captain-switcher");
    expect(captainBtn.className).toContain("min-w-0");
    expect(captainBtn.className).toContain("max-w-full");
    expect(captainBtn.className).toContain("h-7");

    // Right: Needs Attention pill is hidden on < lg (bottom nav shows Inbox badge) and visible on lg+
    const needsAttentionBtn = screen.getByTestId("simple-needs-attention-btn");
    expect(needsAttentionBtn.className).toContain("hidden");
    expect(needsAttentionBtn.className).toContain("lg:inline-flex");
    expect(needsAttentionBtn.className).toContain("whitespace-nowrap");
    expect(needsAttentionBtn.className).toContain("shrink-0");
    expect(needsAttentionBtn.parentElement?.className).toContain(
      "lg:col-start-3",
    );

    // Top segmented nav is hidden on < lg (moved to SimpleModeBottomNav) and centered on lg+
    const navScroll = screen.getByTestId("simple-view-switcher-scroll");
    expect(navScroll.className).toContain("hidden");
    expect(navScroll.className).toContain("lg:flex");
    expect(navScroll.className).toContain("lg:col-start-2");
    expect(navScroll.className).toContain("lg:row-start-1");

    // Without nav tabs, collapses cleanly and keeps Needs Attention visible
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={2}
        showingInbox={false}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );
    expect(screen.getByTestId("simple-mode-bar").className).toContain("h-9");
    expect(
      screen.getByTestId("simple-needs-attention-btn").className,
    ).toContain("inline-flex");
    expect(
      screen.queryByTestId("simple-view-switcher-scroll"),
    ).not.toBeInTheDocument();
  });

  it("renders SimpleModeBottomNav for mobile (< lg) with 5 touch-friendly tabs, badges, and unread indicator", async () => {
    const user = userEvent.setup();
    const onSelectView = vi.fn();

    render(
      <SimpleModeBottomNav
        activeView="mission_control"
        showingInbox={false}
        inboxBadgeCount={6}
        prBadgeCount={3}
        unreadCaptainKind="milestone"
        onSelectView={onSelectView}
      />,
    );

    const nav = screen.getByTestId("simple-mode-bottom-nav");
    expect(nav.className).toContain("lg:hidden");
    expect(nav.className).toContain("shrink-0");

    const boardTab = screen.getByTestId("simple-bottom-mission-control");
    expect(boardTab).toHaveTextContent("Board");
    expect(boardTab).toHaveAttribute("aria-current", "page");
    expect(boardTab.className).toContain("min-h-[40px]");

    expect(screen.getByTestId("simple-bottom-inbox-badge")).toHaveTextContent(
      "6",
    );
    expect(screen.getByTestId("simple-bottom-prs-badge")).toHaveTextContent(
      "3",
    );
    expect(
      screen.getByTestId("simple-bottom-chat-unread-dot"),
    ).toHaveAttribute("data-unread-kind", "milestone");

    await user.click(screen.getByTestId("simple-bottom-chat"));
    await user.click(screen.getByTestId("simple-bottom-inbox"));
    await user.click(screen.getByTestId("simple-bottom-prs"));
    await user.click(screen.getByTestId("simple-bottom-issues"));

    expect(onSelectView.mock.calls.map(([v]) => v)).toEqual([
      "chat",
      "inbox",
      "prs",
      "issues",
    ]);
  });

  it("clamps Captain switcher popover within mobile viewport bounds and avoids nested title tooltips", async () => {
    const user = userEvent.setup();
    const onSelectView = vi.fn();

    const { container } = render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={2}
        showingInbox={false}
        activeView="chat"
        onSelectView={onSelectView}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId("simple-captain-switcher"));
    const menu = screen.getByTestId("simple-captain-switcher-menu");
    expect(menu.className).toContain("max-w-[calc(100vw-1.25rem)]");

    // Clicking a nav tab closes the Captain switcher popover cleanly
    await user.click(screen.getByTestId("simple-view-mission-control"));
    expect(
      screen.queryByTestId("simple-captain-switcher-menu"),
    ).not.toBeInTheDocument();
    expect(onSelectView).toHaveBeenCalledWith("mission_control");

    // Ensure no element with a title attribute has an ancestor with a title attribute (prevents doubled tooltips)
    const titledEls = Array.from(container.querySelectorAll("[title]"));
    for (const el of titledEls) {
      expect(el.parentElement?.closest("[title]")).toBeNull();
    }
  });

  it("switches cleanly across all 5 tabs and toggles Needs Attention badge & active state", async () => {
    const user = userEvent.setup();
    const onSelectView = vi.fn();
    const onToggleInbox = vi.fn();

    const { rerender } = render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={4}
        showingInbox={false}
        activeView="chat"
        prBadgeCount={3}
        onSelectView={onSelectView}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={onToggleInbox}
      />,
    );

    // Click all 5 tabs in sequence
    await user.click(screen.getByTestId("simple-view-chat"));
    await user.click(screen.getByTestId("simple-view-mission-control"));
    await user.click(screen.getByTestId("simple-view-inbox"));
    await user.click(screen.getByTestId("simple-view-prs"));
    await user.click(screen.getByTestId("simple-view-issues"));

    expect(onSelectView.mock.calls.map(([view]) => view)).toEqual([
      "chat",
      "mission_control",
      "inbox",
      "prs",
      "issues",
    ]);

    // Needs Attention pill shows count and toggles Inbox
    const needsBtn = screen.getByTestId("simple-needs-attention-btn");
    expect(needsBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("simple-needs-attention-count")).toHaveTextContent(
      "4",
    );
    await user.click(needsBtn);
    expect(onToggleInbox).toHaveBeenCalledTimes(1);

    // When showingInbox is true, Inbox nav tab is current and Needs Attention is pressed
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={4}
        showingInbox={true}
        activeView="chat"
        prBadgeCount={3}
        onSelectView={onSelectView}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={onToggleInbox}
      />,
    );
    expect(screen.getByTestId("simple-needs-attention-btn")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("simple-view-inbox")).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByTestId("simple-view-chat")).not.toHaveAttribute(
      "aria-current",
    );

    // When inboxBadgeCount is 0 and nav tabs are present, the redundant Needs Attention pill hides
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={0}
        showingInbox={false}
        activeView="mission_control"
        onSelectView={onSelectView}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={onToggleInbox}
      />,
    );
    expect(
      screen.queryByTestId("simple-needs-attention-btn"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("simple-view-mission-control")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("uses needsAttentionCount independently from inboxBadgeCount on the Needs Attention pill while keeping inboxBadgeCount on the Inbox nav tab", () => {
    const { rerender } = render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={5}
        needsAttentionCount={2}
        showingInbox={false}
        activeView="chat"
        onSelectView={vi.fn()}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
        onToggleNeedsAttentionDrawer={vi.fn()}
      />,
    );

    expect(screen.getByTestId("simple-view-inbox")).toHaveTextContent("5");
    expect(screen.getByTestId("simple-needs-attention-count")).toHaveTextContent(
      "2",
    );

    // When needsAttentionCount is 0, the right-side pill badge hides even if inboxBadgeCount > 0
    rerender(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        inboxBadgeCount={5}
        needsAttentionCount={0}
        showingInbox={false}
        activeView="chat"
        onSelectView={vi.fn()}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
        onToggleNeedsAttentionDrawer={vi.fn()}
      />,
    );

    expect(screen.getByTestId("simple-view-inbox")).toHaveTextContent("5");
    expect(
      screen.queryByTestId("simple-needs-attention-count"),
    ).not.toBeInTheDocument();
  });

  it("portals the Captain switcher menu to document.body at z-[49] above overlays and below modals, with Escape, outside-click, and focusin dismissal", async () => {
    const user = userEvent.setup();
    const onSelectCaptainSession = vi.fn();
    const parentKeydownSpy = vi.fn();
    window.addEventListener("keydown", parentKeydownSpy);

    try {
      render(
        <>
          <SimpleModeBar
            captainSessions={captainSessions}
            activeCaptainSessionId="cap-1"
            projects={projects}
            inboxBadgeCount={0}
            showingInbox={false}
            onSelectCaptainSession={onSelectCaptainSession}
            onNewCaptainSession={vi.fn()}
            onToggleInbox={vi.fn()}
          />
          <div role="dialog" aria-label="External modal" className="fixed inset-0 z-50">
            <input aria-label="External modal input" />
          </div>
        </>,
      );

      const bar = screen.getByTestId("simple-mode-bar");
      const trigger = screen.getByTestId("simple-captain-switcher");
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
        top: 48,
        bottom: 76,
        left: 10,
        right: 170,
        width: 160,
        height: 28,
        x: 10,
        y: 48,
        toJSON: () => ({}),
      });

      await user.click(trigger);
      const menu = screen.getByTestId("simple-captain-switcher-menu");
      // Escapes SimpleModeBar's z-20 stacking context into document.body at z-[49]
      // (above z-[48] drawers, below z-50+ modals)
      expect(bar.contains(menu)).toBe(false);
      expect(menu.parentElement).toBe(document.body);
      expect(menu.className).toContain("fixed");
      expect(menu.className).toContain("z-[49]");
      expect(menu.style.top).toBe("82px");
      expect(menu.style.left).toBe("10px");

      // Escape closes switcher and restores focus to trigger without leaking
      await user.keyboard("{Escape}");
      expect(
        screen.queryByTestId("simple-captain-switcher-menu"),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(trigger);
      expect(parentKeydownSpy).not.toHaveBeenCalled();

      // Moving focus to an external modal/input dismisses the switcher immediately
      // so subsequent Escape reaches the external modal
      await user.click(trigger);
      expect(screen.getByTestId("simple-captain-switcher-menu")).toBeInTheDocument();
      const modalInput = screen.getByLabelText("External modal input");
      act(() => {
        modalInput.focus();
      });
      expect(
        screen.queryByTestId("simple-captain-switcher-menu"),
      ).not.toBeInTheDocument();
      fireEvent.keyDown(modalInput, { key: "Escape" });
      expect(parentKeydownSpy).toHaveBeenCalledTimes(1);

      // Outside click dismisses switcher
      await user.click(trigger);
      expect(screen.getByTestId("simple-captain-switcher-menu")).toBeInTheDocument();
      await user.click(document.body);
      expect(
        screen.queryByTestId("simple-captain-switcher-menu"),
      ).not.toBeInTheDocument();

      // Clicking a Captain row inside the portaled menu selects it
      await user.click(trigger);
      await user.click(screen.getByRole("menuitem", { name: /helix-acp Captain/i }));
      expect(onSelectCaptainSession).toHaveBeenCalledWith(captainSessions[1]);
      expect(
        screen.queryByTestId("simple-captain-switcher-menu"),
      ).not.toBeInTheDocument();
    } finally {
      window.removeEventListener("keydown", parentKeydownSpy);
    }
  });

  it("threads the active Captain rename handler through the bar variant switcher menu", async () => {
    const user = userEvent.setup();
    const onRenameCaptainSession = vi.fn().mockResolvedValue(undefined);

    render(
      <SimpleModeBar
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-2"
        projects={projects}
        inboxBadgeCount={0}
        showingInbox={false}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onRenameCaptainSession={onRenameCaptainSession}
        onToggleInbox={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-captain-rename-btn"));
    const input = screen.getByTestId(
      "simple-captain-rename-input",
    ) as HTMLInputElement;
    expect(input.value).toBe("helix-acp Captain");

    await user.clear(input);
    await user.type(input, "Renamed Captain");
    await user.click(screen.getByTestId("simple-captain-rename-save"));

    await waitFor(() => {
      expect(onRenameCaptainSession).toHaveBeenCalledWith(
        captainSessions[1],
        "Renamed Captain",
      );
    });
    expect(
      screen.queryByTestId("simple-captain-switcher-menu"),
    ).not.toBeInTheDocument();
  });
});
