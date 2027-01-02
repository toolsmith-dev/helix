import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AdvancedModeBottomNav, {
  MobileAdvancedMoreSheet,
  MobileTabSwitcherSheet,
} from "./AdvancedModeBottomNav";
import type { Project, Session } from "../types";
import type {
  IssueWorkspaceTab,
  PullRequestWorkspaceTab,
} from "./SessionTabBar";

const projects: Project[] = [
  {
    id: "p1",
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
];

const sessions: Session[] = [
  {
    id: "s1",
    project_id: null,
    title: "Workspace Captain",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
  },
  {
    id: "s2",
    project_id: "p1",
    title: "Fix mobile tabs",
    agent_connection_id: null,
    acp_session_id: null,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T11:00:00Z",
  },
];

const prTabs: PullRequestWorkspaceTab[] = [
  {
    id: "pr-inbox",
    kind: "inbox",
    title: "Pull Requests",
  },
];

const issueTabs: IssueWorkspaceTab[] = [
  {
    id: "issue-inbox",
    kind: "inbox",
    title: "Issues",
  },
];

describe("AdvancedModeBottomNav", () => {
  it("renders all 5 mobile destinations with badges, activity dot, and safe-area classes", async () => {
    const user = userEvent.setup();
    const onToggleSidebar = vi.fn();
    const onToggleTabSwitcher = vi.fn();
    const onToggleMoreSheet = vi.fn();
    const onOpenMissionControl = vi.fn();
    const onOpenInbox = vi.fn();

    render(
      <AdvancedModeBottomNav
        sidebarOpen={false}
        onToggleSidebar={onToggleSidebar}
        tabSwitcherOpen={false}
        onToggleTabSwitcher={onToggleTabSwitcher}
        moreSheetOpen={false}
        onToggleMoreSheet={onToggleMoreSheet}
        activeDestination="chat"
        totalOpenTabCount={5}
        tabActivityTone="permission"
        missionControlBadgeCount={3}
        inboxBadgeCount={2}
        prBadgeCount={1}
        onOpenMissionControl={onOpenMissionControl}
        onOpenInbox={onOpenInbox}
      />,
    );

    const nav = screen.getByTestId("advanced-mode-bottom-nav");
    expect(nav.className).toContain("md:hidden");
    expect(nav.className).toContain("z-30");
    expect(nav.className).toContain("safe-area-inset-bottom");

    // All 5 destinations enforce >= 44px touch targets
    for (const id of [
      "advanced-bottom-sessions",
      "advanced-bottom-tabs",
      "advanced-bottom-mission-control",
      "advanced-bottom-inbox",
      "advanced-bottom-more",
    ]) {
      expect(screen.getByTestId(id).className).toContain("min-h-[44px]");
    }

    expect(screen.getByTestId("advanced-bottom-tabs-badge")).toHaveTextContent(
      "5",
    );
    expect(
      screen.getByTestId("advanced-bottom-tabs-activity-dot"),
    ).toHaveAttribute("data-activity-tone", "permission");
    expect(
      screen.getByTestId("advanced-bottom-tabs-activity-dot"),
    ).toHaveAttribute("aria-label", "Session waiting for permission");
    expect(
      screen.getByTestId("advanced-bottom-mission-control-badge"),
    ).toHaveTextContent("3");
    expect(screen.getByTestId("advanced-bottom-inbox-badge")).toHaveTextContent(
      "2",
    );
    expect(screen.getByTestId("advanced-bottom-more-badge")).toHaveTextContent(
      "1",
    );

    await user.click(screen.getByTestId("advanced-bottom-sessions"));
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("advanced-bottom-tabs"));
    expect(onToggleTabSwitcher).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("advanced-bottom-mission-control"));
    expect(onOpenMissionControl).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("advanced-bottom-inbox"));
    expect(onOpenInbox).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("advanced-bottom-more"));
    expect(onToggleMoreSheet).toHaveBeenCalledTimes(1);
  });

  it("hides zero badges, clamps >99 counts to 99+, and maps all activity tones", () => {
    const baseProps = {
      sidebarOpen: false,
      onToggleSidebar: vi.fn(),
      tabSwitcherOpen: false,
      onToggleTabSwitcher: vi.fn(),
      moreSheetOpen: false,
      onToggleMoreSheet: vi.fn(),
      activeDestination: "chat" as const,
      totalOpenTabCount: 0,
      tabActivityTone: null as "permission" | "error" | "finished" | "running" | null,
      missionControlBadgeCount: 0,
      inboxBadgeCount: 0,
      prBadgeCount: 0,
      onOpenMissionControl: vi.fn(),
      onOpenInbox: vi.fn(),
    };

    const { rerender } = render(<AdvancedModeBottomNav {...baseProps} />);

    expect(
      screen.queryByTestId("advanced-bottom-tabs-badge"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("advanced-bottom-tabs-activity-dot"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("advanced-bottom-mission-control-badge"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("advanced-bottom-inbox-badge"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("advanced-bottom-more-badge"),
    ).not.toBeInTheDocument();

    rerender(
      <AdvancedModeBottomNav
        {...baseProps}
        totalOpenTabCount={120}
        missionControlBadgeCount={105}
        inboxBadgeCount={100}
        prBadgeCount={999}
        tabActivityTone="running"
      />,
    );
    expect(screen.getByTestId("advanced-bottom-tabs-badge")).toHaveTextContent(
      "99+",
    );
    expect(
      screen.getByTestId("advanced-bottom-mission-control-badge"),
    ).toHaveTextContent("99+");
    expect(screen.getByTestId("advanced-bottom-inbox-badge")).toHaveTextContent(
      "99+",
    );
    expect(screen.getByTestId("advanced-bottom-more-badge")).toHaveTextContent(
      "99+",
    );
    expect(
      screen.getByTestId("advanced-bottom-tabs-activity-dot"),
    ).toHaveAttribute("aria-label", "Session running");

    rerender(<AdvancedModeBottomNav {...baseProps} tabActivityTone="error" />);
    expect(
      screen.getByTestId("advanced-bottom-tabs-activity-dot"),
    ).toHaveAttribute("aria-label", "Session finished with error");

    rerender(
      <AdvancedModeBottomNav {...baseProps} tabActivityTone="finished" />,
    );
    expect(
      screen.getByTestId("advanced-bottom-tabs-activity-dot"),
    ).toHaveAttribute("aria-label", "Session finished");
  });

  it("tracks active ARIA states across sidebar, tab switcher, board, inbox, and more sheet", () => {
    const baseProps = {
      sidebarOpen: false,
      onToggleSidebar: vi.fn(),
      tabSwitcherOpen: false,
      onToggleTabSwitcher: vi.fn(),
      moreSheetOpen: false,
      onToggleMoreSheet: vi.fn(),
      activeDestination: "mission_control" as const,
      totalOpenTabCount: 3,
      onOpenMissionControl: vi.fn(),
      onOpenInbox: vi.fn(),
    };

    const { rerender } = render(<AdvancedModeBottomNav {...baseProps} />);

    expect(
      screen.getByTestId("advanced-bottom-mission-control"),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("advanced-bottom-inbox")).not.toHaveAttribute(
      "aria-current",
    );
    expect(screen.getByTestId("advanced-bottom-sessions")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // Inbox active
    rerender(
      <AdvancedModeBottomNav {...baseProps} activeDestination="inbox" />,
    );
    expect(screen.getByTestId("advanced-bottom-inbox")).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByTestId("advanced-bottom-mission-control"),
    ).not.toHaveAttribute("aria-current");

    // Sidebar open takes active precedence over board/inbox
    rerender(
      <AdvancedModeBottomNav
        {...baseProps}
        activeDestination="inbox"
        sidebarOpen={true}
      />,
    );
    expect(screen.getByTestId("advanced-bottom-sessions")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("advanced-bottom-inbox")).not.toHaveAttribute(
      "aria-current",
    );

    // Tab switcher open sets aria-expanded and highlights Tabs
    rerender(
      <AdvancedModeBottomNav
        {...baseProps}
        activeDestination="mission_control"
        tabSwitcherOpen={true}
      />,
    );
    expect(screen.getByTestId("advanced-bottom-tabs")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByTestId("advanced-bottom-tabs").className).toContain(
      "bg-primary/10",
    );
    expect(
      screen.getByTestId("advanced-bottom-mission-control"),
    ).not.toHaveAttribute("aria-current");

    // More sheet open sets aria-expanded and highlights More
    rerender(
      <AdvancedModeBottomNav
        {...baseProps}
        activeDestination="mission_control"
        moreSheetOpen={true}
      />,
    );
    expect(screen.getByTestId("advanced-bottom-more")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByTestId("advanced-bottom-more").className).toContain(
      "bg-primary/10",
    );
  });
});

describe("MobileTabSwitcherSheet", () => {
  it("returns null when closed", () => {
    render(
      <MobileTabSwitcherSheet
        open={false}
        onClose={vi.fn()}
        openSessions={sessions}
        focusedSessionId="s1"
        openProjectTabs={[]}
        focusedProjectTabId={null}
        openPrTabs={[]}
        focusedPrTabId={null}
        openIssueTabs={[]}
        focusedIssueTabId={null}
        openMissionControlTab={false}
        focusedMissionControlTab={false}
        onSelectMissionControlTab={vi.fn()}
        openInboxTab={false}
        focusedInboxTab={false}
        onSelectInboxTab={vi.fn()}
        projects={projects}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
        onSelectProjectTab={vi.fn()}
        onCloseProjectTab={vi.fn()}
        onSelectPrTab={vi.fn()}
        onClosePrTab={vi.fn()}
        onSelectIssueTab={vi.fn()}
        onCloseIssueTab={vi.fn()}
        onNewChat={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("mobile-tab-switcher-sheet"),
    ).not.toBeInTheDocument();
  });

  it("lists open tabs, switches tabs, closes tabs, creates new chat/captain, and closes on Escape", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSelectSession = vi.fn();
    const onCloseSession = vi.fn();
    const onSelectMissionControlTab = vi.fn();
    const onCloseMissionControlTab = vi.fn();
    const onSelectInboxTab = vi.fn();
    const onCloseInboxTab = vi.fn();
    const onSelectProjectTab = vi.fn();
    const onCloseProjectTab = vi.fn();
    const onSelectPrTab = vi.fn();
    const onClosePrTab = vi.fn();
    const onSelectIssueTab = vi.fn();
    const onCloseIssueTab = vi.fn();
    const onCloseTabs = vi.fn();
    const onNewChat = vi.fn();
    const onNewCaptain = vi.fn();

    render(
      <MobileTabSwitcherSheet
        open={true}
        onClose={onClose}
        openSessions={sessions}
        focusedSessionId="s1"
        openProjectTabs={projects}
        focusedProjectTabId={null}
        openPrTabs={prTabs}
        focusedPrTabId={null}
        openIssueTabs={issueTabs}
        focusedIssueTabId={null}
        openMissionControlTab={true}
        focusedMissionControlTab={false}
        missionControlBadgeCount={2}
        onSelectMissionControlTab={onSelectMissionControlTab}
        onCloseMissionControlTab={onCloseMissionControlTab}
        openInboxTab={true}
        focusedInboxTab={false}
        inboxBadgeCount={4}
        onSelectInboxTab={onSelectInboxTab}
        onCloseInboxTab={onCloseInboxTab}
        projects={projects}
        sessionActivity={{
          s1: { isLoading: false, hasPendingPermission: true },
          s2: { isLoading: true, hasPendingPermission: false },
        }}
        onSelectSession={onSelectSession}
        onCloseSession={onCloseSession}
        onSelectProjectTab={onSelectProjectTab}
        onCloseProjectTab={onCloseProjectTab}
        onSelectPrTab={onSelectPrTab}
        onClosePrTab={onClosePrTab}
        onSelectIssueTab={onSelectIssueTab}
        onCloseIssueTab={onCloseIssueTab}
        onCloseTabs={onCloseTabs}
        onNewChat={onNewChat}
        onNewCaptain={onNewCaptain}
      />,
    );

    const sheet = screen.getByTestId("mobile-tab-switcher-sheet");
    expect(sheet.className).toContain("z-[55]");
    expect(screen.getByTestId("mobile-tab-switcher-count")).toHaveTextContent(
      "7",
    );
    // >= 6 tabs shows filter input
    expect(screen.getByTestId("mobile-tab-switcher-search")).toBeInTheDocument();
    // Session activity labels
    expect(screen.getByText("Needs approval")).toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();

    // Select Mission Control, Inbox, Session, Project, PR, Issue tabs
    await user.click(screen.getByText("Mission Control"));
    expect(onSelectMissionControlTab).toHaveBeenCalledTimes(1);

    await user.click(screen.getByText("Inbox"));
    expect(onSelectInboxTab).toHaveBeenCalledTimes(1);

    await user.click(screen.getByText("Fix mobile tabs"));
    expect(onSelectSession).toHaveBeenCalledWith(sessions[1]);
    expect(onClose).toHaveBeenCalled();

    await user.click(
      screen.getByTestId("mobile-tab-item-project-p1").querySelector("button")!,
    );
    expect(onSelectProjectTab).toHaveBeenCalledWith(projects[0]);

    await user.click(
      screen.getByTestId("mobile-tab-item-pr-pr-inbox").querySelector("button")!,
    );
    expect(onSelectPrTab).toHaveBeenCalledWith(prTabs[0]);

    await user.click(
      screen
        .getByTestId("mobile-tab-item-issue-issue-inbox")
        .querySelector("button")!,
    );
    expect(onSelectIssueTab).toHaveBeenCalledWith(issueTabs[0]);

    // Close individual tabs across all kinds
    await user.click(
      screen.getByRole("button", { name: "Close tab Mission Control" }),
    );
    expect(onCloseMissionControlTab).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Close tab Inbox" }));
    expect(onCloseInboxTab).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: "Close tab Fix mobile tabs" }),
    );
    expect(onCloseSession).toHaveBeenCalledWith("s2");

    await user.click(
      screen.getByRole("button", { name: "Close tab helix-acp" }),
    );
    expect(onCloseProjectTab).toHaveBeenCalledWith("p1");

    await user.click(
      screen.getByRole("button", { name: "Close tab Pull Requests" }),
    );
    expect(onClosePrTab).toHaveBeenCalledWith("pr-inbox");

    await user.click(screen.getByRole("button", { name: "Close tab Issues" }));
    expect(onCloseIssueTab).toHaveBeenCalledWith("issue-inbox");

    // New Chat & New Captain
    await user.click(screen.getByTestId("mobile-tab-switcher-new-chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-tab-switcher-new-captain"));
    expect(onNewCaptain).toHaveBeenCalledTimes(1);

    // Close other tabs excludes focused s1 and includes the other 6 tabs
    await user.click(screen.getByTestId("mobile-tab-switcher-close-others"));
    expect(onCloseTabs).toHaveBeenCalledTimes(1);
    expect(onCloseTabs).toHaveBeenCalledWith([
      { kind: "mission-control", id: "mission-control" },
      { kind: "inbox", id: "inbox" },
      { kind: "session", id: "s2" },
      { kind: "project", id: "p1" },
      { kind: "pr", id: "pr-inbox" },
      { kind: "issue", id: "issue-inbox" },
    ]);

    // Escape, backdrop, and close button dismiss sheet
    onClose.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: "Close tab switcher backdrop" }),
    );
    expect(onClose).toHaveBeenCalledTimes(2);

    await user.click(
      screen.getByRole("button", { name: "Close tab switcher" }),
    );
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("filters tabs when >= 6 are open, hides filter when < 6, shows empty states, and disables creation when busy", async () => {
    const user = userEvent.setup();
    const baseProps = {
      open: true,
      onClose: vi.fn(),
      openSessions: sessions,
      focusedSessionId: "s1",
      openProjectTabs: projects,
      focusedProjectTabId: null,
      openPrTabs: prTabs,
      focusedPrTabId: null,
      openIssueTabs: issueTabs,
      focusedIssueTabId: null,
      openMissionControlTab: true,
      focusedMissionControlTab: false,
      onSelectMissionControlTab: vi.fn(),
      openInboxTab: true,
      focusedInboxTab: false,
      onSelectInboxTab: vi.fn(),
      projects,
      sessionActivity: {},
      onSelectSession: vi.fn(),
      onCloseSession: vi.fn(),
      onSelectProjectTab: vi.fn(),
      onCloseProjectTab: vi.fn(),
      onSelectPrTab: vi.fn(),
      onClosePrTab: vi.fn(),
      onSelectIssueTab: vi.fn(),
      onCloseIssueTab: vi.fn(),
      onNewChat: vi.fn(),
      onNewCaptain: vi.fn(),
      isCreatingSession: true,
    };

    const { rerender } = render(<MobileTabSwitcherSheet {...baseProps} />);

    // Buttons disabled while creating
    expect(screen.getByTestId("mobile-tab-switcher-new-chat")).toBeDisabled();
    expect(
      screen.getByTestId("mobile-tab-switcher-new-captain"),
    ).toBeDisabled();

    // Filter to a specific session
    const searchInput = screen.getByTestId("mobile-tab-switcher-search");
    await user.type(searchInput, "Fix mobile");
    expect(screen.getByTestId("mobile-tab-item-session-s2")).toBeInTheDocument();
    expect(
      screen.queryByTestId("mobile-tab-item-session-s1"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mobile-tab-item-mission-control"),
    ).not.toBeInTheDocument();

    // Non-matching query displays empty message
    await user.clear(searchInput);
    await user.type(searchInput, "nonexistent-xyz");
    expect(
      screen.getByText('No open tabs matching "nonexistent-xyz"'),
    ).toBeInTheDocument();

    // Reopening clears the search query
    rerender(<MobileTabSwitcherSheet {...baseProps} open={false} />);
    rerender(<MobileTabSwitcherSheet {...baseProps} open={true} />);
    expect(screen.getByTestId("mobile-tab-switcher-search")).toHaveValue("");

    // Fewer than 6 open tabs hides search filter; 0 tabs shows empty state
    rerender(
      <MobileTabSwitcherSheet
        {...baseProps}
        openSessions={[]}
        openProjectTabs={[]}
        openPrTabs={[]}
        openIssueTabs={[]}
        openMissionControlTab={false}
        openInboxTab={false}
      />,
    );
    expect(
      screen.queryByTestId("mobile-tab-switcher-search"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("No open tabs")).toBeInTheDocument();
  });
});

describe("MobileAdvancedMoreSheet", () => {
  it("returns null when closed", () => {
    render(
      <MobileAdvancedMoreSheet
        open={false}
        onClose={vi.fn()}
        onNewChat={vi.fn()}
        onNewCaptain={vi.fn()}
        onOpenPullRequests={vi.fn()}
        onOpenIssues={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        onOpenSettings={vi.fn()}
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("mobile-advanced-more-sheet"),
    ).not.toBeInTheDocument();
  });

  it("invokes actions and closes on selection, backdrop click, close button, or Escape", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onNewChat = vi.fn();
    const onNewCaptain = vi.fn();
    const onOpenPullRequests = vi.fn();
    const onOpenIssues = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onOpenSettings = vi.fn();
    const onToggleDarkMode = vi.fn();

    render(
      <MobileAdvancedMoreSheet
        open={true}
        onClose={onClose}
        onNewChat={onNewChat}
        onNewCaptain={onNewCaptain}
        onOpenPullRequests={onOpenPullRequests}
        onOpenIssues={onOpenIssues}
        onOpenCommandPalette={onOpenCommandPalette}
        onOpenSettings={onOpenSettings}
        darkMode={true}
        onToggleDarkMode={onToggleDarkMode}
        prBadgeCount={3}
      />,
    );

    const sheet = screen.getByTestId("mobile-advanced-more-sheet");
    expect(sheet.className).toContain("z-[55]");
    expect(screen.getByTestId("mobile-more-prs-badge")).toHaveTextContent("3");
    expect(screen.getByTestId("mobile-more-toggle-theme")).toHaveTextContent(
      "Light Mode",
    );

    await user.click(screen.getByTestId("mobile-more-new-chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-new-captain"));
    expect(onNewCaptain).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-prs"));
    expect(onOpenPullRequests).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-issues"));
    expect(onOpenIssues).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-command-palette"));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-toggle-theme"));
    expect(onToggleDarkMode).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: "Close more menu backdrop" }),
    );
    expect(onClose).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: "Close more menu" }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("respects optional Workflows/PR/Issues visibility, clamps PR badge, toggles Dark Mode label, and disables creation when busy", () => {
    render(
      <MobileAdvancedMoreSheet
        open={true}
        onClose={vi.fn()}
        onNewChat={vi.fn()}
        onNewCaptain={vi.fn()}
        onOpenWorkflows={vi.fn()}
        onOpenPullRequests={vi.fn()}
        onOpenIssues={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        onOpenSettings={vi.fn()}
        darkMode={false}
        onToggleDarkMode={vi.fn()}
        showWorkflows={false}
        showPullRequests={false}
        showIssues={false}
        isCreatingSession={true}
      />,
    );

    expect(screen.queryByTestId("mobile-more-workflows")).not.toBeInTheDocument();
    expect(screen.queryByTestId("mobile-more-prs")).not.toBeInTheDocument();
    expect(screen.queryByTestId("mobile-more-issues")).not.toBeInTheDocument();
    expect(screen.getByTestId("mobile-more-toggle-theme")).toHaveTextContent(
      "Dark Mode",
    );
    expect(screen.getByTestId("mobile-more-new-chat")).toBeDisabled();
    expect(screen.getByTestId("mobile-more-new-captain")).toBeDisabled();
  });

  it("renders optional Memory Explorer, MCP Servers, and Import Sessions entries with 44px targets and closes the sheet on selection", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onOpenMemory = vi.fn();
    const onOpenMcpServers = vi.fn();
    const onOpenImportSessions = vi.fn();

    const { unmount } = render(
      <MobileAdvancedMoreSheet
        open={true}
        onClose={onClose}
        onNewChat={vi.fn()}
        onNewCaptain={vi.fn()}
        onOpenPullRequests={vi.fn()}
        onOpenIssues={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenMemory={onOpenMemory}
        onOpenMcpServers={onOpenMcpServers}
        onOpenImportSessions={onOpenImportSessions}
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    const entries = [
      ["mobile-more-memory", "Memory Explorer"],
      ["mobile-more-mcp-servers", "MCP Servers"],
      ["mobile-more-import-sessions", "Import Sessions"],
    ] as const;
    for (const [testId, label] of entries) {
      const entry = screen.getByTestId(testId);
      expect(entry).toHaveTextContent(label);
      expect(entry.className).toContain("min-h-[44px]");
      expect(entry.className).toContain("text-foreground");
    }

    await user.click(screen.getByTestId("mobile-more-memory"));
    expect(onOpenMemory).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("mobile-more-mcp-servers"));
    expect(onOpenMcpServers).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);

    await user.click(screen.getByTestId("mobile-more-import-sessions"));
    expect(onOpenImportSessions).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(3);
    unmount();

    // Omitted cleanly when optional handlers are not supplied.
    render(
      <MobileAdvancedMoreSheet
        open={true}
        onClose={vi.fn()}
        onNewChat={vi.fn()}
        onNewCaptain={vi.fn()}
        onOpenPullRequests={vi.fn()}
        onOpenIssues={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        onOpenSettings={vi.fn()}
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("mobile-more-memory")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mobile-more-mcp-servers"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mobile-more-import-sessions"),
    ).not.toBeInTheDocument();
  });
});
