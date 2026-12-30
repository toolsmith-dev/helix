import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ProjectSidebar, { formatRelativeTime } from "./ProjectSidebar";
import type { AgentConnection, Project, Session, Tag } from "../types";
import * as api from "../api";

vi.mock("../api", () => ({
  pickDirectory: vi.fn(),
  getPinnedSessions: vi.fn().mockResolvedValue([]),
  setPinnedSessions: vi.fn().mockImplementation(async (ids) => ids),
  togglePinSession: vi.fn().mockResolvedValue([]),
}));

vi.mock("../backend", () => ({
  isLocalBackend: vi.fn(() => true),
  getActiveRemoteBackend: vi.fn(() => null),
  backendListen: vi.fn().mockResolvedValue(() => {}),
}));

const sampleProjects: Project[] = [
  {
    id: "p1",
    name: "Alpha",
    description: "First project",
    instructions: "",
    working_dir: "C:\\alpha",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleSessions: Record<string, Session[]> = {
  p1: [
    {
      id: "s1",
      project_id: "p1",
      title: "Chat Alpha",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
  ],
};

describe("ProjectSidebar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem("helix_sidebar_view");
    localStorage.removeItem("helix_pinned_sessions");
    localStorage.removeItem("helix_sidebar_expanded_projects");
    localStorage.removeItem("helix_sidebar_captains_expanded");
    localStorage.removeItem("helix_sidebar_quick_chats_expanded");
    let mockPinned: string[] = [];
    vi.mocked(api.getPinnedSessions).mockImplementation(async () => [...mockPinned]);
    vi.mocked(api.setPinnedSessions).mockImplementation(async (ids) => {
      mockPinned = [...ids];
      return [...mockPinned];
    });
    vi.mocked(api.togglePinSession).mockImplementation(async (sessionId) => {
      mockPinned = mockPinned.includes(sessionId)
        ? mockPinned.filter((id) => id !== sessionId)
        : [sessionId, ...mockPinned];
      return [...mockPinned];
    });
  });

  it("renders projects + nested sessions, creates a project, tiles a session, and opens modals", async () => {
    const user = userEvent.setup();
    const onSelectProject = vi.fn();
    const onCreateProject = vi.fn();
    const onCreateSession = vi.fn();
    const onCreateStandaloneSession = vi.fn();
    const onDeleteSession = vi.fn();
    const onOpenSession = vi.fn();
    const onRenameSession = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenBackends = vi.fn();
    const onToggleDarkMode = vi.fn();

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={["s1"]}
        focusedSessionId="s1"
        sessionActivity={{ s1: { isLoading: true, hasPendingPermission: false } }}
        onSelectProject={onSelectProject}
        onCreateProject={onCreateProject}
        onCreateSession={onCreateSession}
        onCreateStandaloneSession={onCreateStandaloneSession}
        onDeleteSession={onDeleteSession}
        onOpenSession={onOpenSession}
        onRenameSession={onRenameSession}
        onOpenSettings={onOpenSettings}
        onOpenBackends={onOpenBackends}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={onToggleDarkMode}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByTitle("Agent running")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New chat" }));
    expect(onCreateStandaloneSession).toHaveBeenCalled();

    await user.click(screen.getByText("Alpha"));
    expect(onSelectProject).toHaveBeenCalledWith("p1");

    await user.click(screen.getByRole("button", { name: "New chat in Alpha" }));
    expect(onCreateSession).toHaveBeenCalledWith("p1");

    await user.click(screen.getByText("Chat Alpha"));
    expect(onOpenSession).toHaveBeenCalledWith(sampleSessions.p1[0], "focus");

    await user.click(screen.getByRole("button", { name: "Tile Chat Alpha" }));
    expect(onOpenSession).toHaveBeenCalledWith(sampleSessions.p1[0], "tile");

    await user.click(screen.getByRole("button", { name: "Delete Chat Alpha" }));
    expect(onDeleteSession).toHaveBeenCalledWith(sampleSessions.p1[0]);

    await user.click(screen.getByRole("button", { name: "Rename Chat Alpha" }));
    const renameInput = screen.getByLabelText("Rename sidebar chat");
    await user.clear(renameInput);
    await user.type(renameInput, "Renamed Alpha{Enter}");
    expect(onRenameSession).toHaveBeenCalledWith(
      sampleSessions.p1[0],
      "Renamed Alpha",
    );

    await user.click(screen.getByRole("button", { name: "New project" }));
    await user.type(screen.getByPlaceholderText("Project name"), "Beta");
    await user.type(
      screen.getByPlaceholderText("Description (optional)"),
      "Second",
    );
    vi.mocked(api.pickDirectory).mockResolvedValueOnce("C:\\beta");
    await user.click(
      screen.getByRole("button", { name: "Browse working directory" }),
    );
    expect(
      screen.getByPlaceholderText("Working directory (optional)"),
    ).toHaveValue("C:\\beta");
    await user.click(screen.getByRole("button", { name: "Create" }));

    expect(onCreateProject).toHaveBeenCalledWith("Beta", "Second", "C:\\beta");

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /Server:/i }));
    expect(onOpenBackends).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("menuitem", { name: "Dark mode" }));
    expect(onToggleDarkMode).toHaveBeenCalledTimes(1);
  });

  it("renders the minimal bottom bar (Pull Requests + badge, Usage, More popover, Settings) and compacts footer buttons", async () => {
    const user = userEvent.setup();
    const onOpenPullRequests = vi.fn();
    const onOpenMcpServers = vi.fn();
    const onOpenImportSessions = vi.fn();
    const onOpenMemory = vi.fn();
    const onOpenUsageReport = vi.fn();
    const onOpenSettings = vi.fn();
    const onToggleDarkMode = vi.fn();

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={["s1"]}
        focusedSessionId="s1"
        sessionActivity={{
          s1: { isLoading: false, hasPendingPermission: false },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenPullRequests={onOpenPullRequests}
        pullRequestBadgeCount={3}
        onOpenMcpServers={onOpenMcpServers}
        onOpenImportSessions={onOpenImportSessions}
        onOpenMemory={onOpenMemory}
        onOpenUsageReport={onOpenUsageReport}
        onOpenSettings={onOpenSettings}
        onOpenBackends={vi.fn()}
        activeBackendLabel="windows (127.0.0.1)"
        darkMode={true}
        onToggleDarkMode={onToggleDarkMode}
      />,
    );

    const serverBtn = screen.getByRole("button", {
      name: /Server: windows \(127\.0\.0\.1\)/,
    });
    expect(serverBtn.className).toContain("h-7");
    expect(serverBtn).toHaveTextContent("windows (127.0.0.1)");

    // Top-level bottom bar has the minimal icon buttons (Usage Report, More, Settings),
    // while Pull Requests lives in the top Workspace Nav.
    for (const name of ["Usage Report", "More", "Settings"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn.className).toContain("h-7");
      expect(btn.className).toContain("w-7");
      expect(btn.className).not.toContain("border");
    }

    // Secondary items are tucked inside the More popover, not cluttering the bottom bar
    expect(screen.queryByRole("button", { name: "Toggle theme" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "MCP Servers" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import Sessions" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Memory" })).not.toBeInTheDocument();

    // Pull Requests button displays the numeric review badge and opens PRs
    expect(screen.getByTestId("pr-review-badge")).toHaveTextContent("3");
    await user.click(screen.getByRole("button", { name: "Pull Requests" }));
    expect(onOpenPullRequests).toHaveBeenCalledTimes(1);

    // More (⋯) popover reveals Memory Explorer, MCP Servers, and Light/Dark Mode
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menu", { name: "More actions" })).toBeInTheDocument();

    await user.click(screen.getByRole("menuitem", { name: "Memory Explorer" }));
    expect(onOpenMemory).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu", { name: "More actions" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("menuitem", { name: "MCP Servers" }));
    expect(onOpenMcpServers).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("menuitem", { name: "Import Sessions" }));
    expect(onOpenImportSessions).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu", { name: "More actions" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("menuitem", { name: "Light mode" }));
    expect(onToggleDarkMode).toHaveBeenCalledTimes(1);
  });

  it("supports status filtering via popover with counts, rich card metadata, and Working strip", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    const now = Date.now();
    const sevenMinsAgo = new Date(now - 7 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000).toISOString();

    expect(formatRelativeTime(sevenMinsAgo, now)).toBe("7m");
    expect(formatRelativeTime(twoHoursAgo, now)).toBe("2h");

    const agents: AgentConnection[] = [
      {
        id: "a1",
        name: "Claude Code",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const sessions: Record<string, Session[]> = {
      p1: [
        {
          id: "s1",
          project_id: "p1",
          title: "Site favorites",
          agent_connection_id: "a1",
          acp_session_id: null,
          worktree_branch: "t3/site-favorites",
          created_at: twoHoursAgo,
          updated_at: twoHoursAgo,
        },
        {
          id: "s2",
          project_id: "p1",
          title: "Needs approval task",
          agent_connection_id: "a1",
          acp_session_id: null,
          created_at: sevenMinsAgo,
          updated_at: sevenMinsAgo,
        },
      ],
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sessions}
        standaloneSessions={[]}
        agentConnections={agents}
        selectedProjectId="p1"
        openSessionIds={["s1"]}
        focusedSessionId={null}
        sessionActivity={{
          s1: { isLoading: false, hasPendingPermission: false, mode: "plan" },
          s2: { isLoading: true, hasPendingPermission: true, mode: "code" },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={onOpenSession}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));

    // Rich card metadata: branch, agent name, and Working status (mode omitted)
    expect(screen.getByText("t3/site-favorites")).toBeInTheDocument();
    expect(screen.queryByText("plan")).not.toBeInTheDocument();
    expect(screen.getAllByText("Claude Code").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Waiting")).toBeInTheDocument();

    // Working strip jumps to the active/waiting session
    const workingStrip = screen.getByRole("button", { name: /Working/i });
    await user.click(workingStrip);
    expect(onOpenSession).toHaveBeenCalledWith(sessions.p1[1], "focus");

    // Status filter trigger shows amber attention indicator when an approval is pending
    const statusTrigger = screen.getByRole("button", {
      name: "Filter by status",
    });
    expect(statusTrigger.className).toContain("amber-500");
    expect(statusTrigger).toHaveTextContent("All");
    expect(statusTrigger).toHaveTextContent("1");

    // Open status popover and verify counts + filter by Needs approval
    await user.click(statusTrigger);
    expect(
      screen.getByRole("menuitemradio", { name: /All\s*2/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitemradio", { name: /Working\s*1/i }),
    ).toBeInTheDocument();
    const approvalItem = screen.getByRole("menuitemradio", {
      name: /Needs approval\s*1/i,
    });
    expect(approvalItem.className).toContain("text-amber-500");
    await user.click(approvalItem);

    expect(screen.queryByRole("menu", { name: "Status filter" })).not.toBeInTheDocument();
    expect(statusTrigger).toHaveTextContent("Approval");
    expect(statusTrigger).toHaveAttribute(
      "title",
      "Filter by status: Needs approval",
    );
    expect(screen.queryByText("Site favorites")).not.toBeInTheDocument();
    expect(screen.getByText("Needs approval task")).toBeInTheDocument();
  });

  it("allows collapsing and expanding the Quick Chats section", async () => {
    const user = userEvent.setup();
    const standalone: Session[] = [
      {
        id: "sq1",
        project_id: null,
        title: "Standalone check",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    render(
      <ProjectSidebar
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={standalone}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    expect(screen.queryByText("Standalone check")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    expect(screen.getByText("Standalone check")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    expect(screen.queryByText("Standalone check")).not.toBeInTheDocument();
  });

  it("explains Quick Chats and offers an inline start action when empty", async () => {
    const user = userEvent.setup();
    const onCreateStandaloneSession = vi.fn();

    render(
      <ProjectSidebar
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={onCreateStandaloneSession}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    expect(
      screen.getByText("One-off chats not tied to a project."),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /Start a quick chat/i }),
    );
    expect(onCreateStandaloneSession).toHaveBeenCalledTimes(1);
  });

  it("supports pinning chats and switching between Grouped and Recent views", async () => {
    const user = userEvent.setup();
    const standalone: Session[] = [
      {
        id: "sq-new",
        project_id: null,
        title: "Newest Quick Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-03T00:00:00Z",
        updated_at: "2026-01-03T00:00:00Z",
      },
    ];
    const projSessions: Record<string, Session[]> = {
      p1: [
        {
          id: "s-mid",
          project_id: "p1",
          title: "Project Mid Chat",
          agent_connection_id: null,
          acp_session_id: null,
          created_at: "2026-01-02T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
        },
        {
          id: "s-old",
          project_id: "p1",
          title: "Project Old Chat",
          agent_connection_id: null,
          acp_session_id: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={projSessions}
        standaloneSessions={standalone}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Toggle Pinned" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    await user.click(
      screen.getByRole("button", { name: "Pin Project Old Chat" }),
    );
    expect(
      screen.getByRole("button", { name: "Toggle Pinned" }),
    ).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("helix_pinned_sessions")!)).toEqual([
      "s-old",
    ]);

    await user.click(screen.getByRole("button", { name: "Recent" }));
    expect(localStorage.getItem("helix_sidebar_view")).toBe("recent");
    expect(
      screen.queryByRole("button", { name: "Toggle Quick Chats" }),
    ).not.toBeInTheDocument();

    // Pinned chat appears in Pinned, and unpinned chats appear once in Recent sorted newest-first
    const newBtn = screen.getByRole("button", { name: "Newest Quick Chat" });
    const midBtn = screen.getByRole("button", { name: "Project Mid Chat" });
    expect(
      newBtn.compareDocumentPosition(midBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "Project Old Chat" }),
    ).toHaveLength(1);
    // Unscoped chats omit the redundant "Quick chat" badge so project badges pop
    expect(screen.queryByText("Quick chat")).not.toBeInTheDocument();
    expect(screen.getAllByTitle("Project: Alpha").length).toBeGreaterThan(0);

    await user.click(
      screen.getByRole("button", { name: "Unpin Project Old Chat" }),
    );
    expect(
      screen.queryByRole("button", { name: "Toggle Pinned" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Project Old Chat" }),
    ).toBeInTheDocument();
  });

  it("caps sections at 5 chats with Show N more and bypasses the cap while filtering", async () => {
    const user = userEvent.setup();
    const manySessions: Session[] = Array.from({ length: 7 }, (_, i) => ({
      id: `s-${i + 1}`,
      project_id: "p1",
      title: `Session ${i + 1}`,
      agent_connection_id: null,
      acp_session_id: null,
      created_at: `2026-01-01T00:0${i}:00Z`,
      updated_at: `2026-01-01T00:0${i}:00Z`,
    }));

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: manySessions }}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{
          "s-7": { isLoading: true, hasPendingPermission: false },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("Session 5")).toBeInTheDocument();
    expect(screen.queryByText("Session 6")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getByText("Session 6")).toBeInTheDocument();
    expect(screen.getByText("Session 7")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByText("Session 7")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Filter by status" }));
    await user.click(
      screen.getByRole("menuitemradio", { name: /Working/i }),
    );
    expect(screen.getByText("Session 7")).toBeInTheDocument();
  });

  it("nests child worker sessions under parent session behind a collapsed agent runs disclosure", async () => {
    const user = userEvent.setup();
    const parentSession: Session = {
      id: "parent-1",
      project_id: "p1",
      title: "Markdown Note Taking CLI",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:00:00Z",
      updated_at: "2026-12-13T10:00:00Z",
    };
    const child1: Session = {
      id: "child-1",
      project_id: "p1",
      parent_session_id: "parent-1",
      title: "[T1] Scaffold",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:01:00Z",
      updated_at: "2026-12-13T10:01:00Z",
    };
    const child2: Session = {
      id: "child-2",
      project_id: "p1",
      parent_session_id: "parent-1",
      title: "[T2] Parser",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:02:00Z",
      updated_at: "2026-12-13T10:02:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: [parentSession, child1, child2] }}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId="parent-1"
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("Markdown Note Taking CLI")).toBeInTheDocument();
    expect(screen.queryByText("[T1] Scaffold")).not.toBeInTheDocument();

    const disclosure = screen.getByRole("button", {
      name: /2 agent runs/i,
    });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("[T1] Scaffold")).toBeInTheDocument();
    expect(screen.getByText("[T2] Parser")).toBeInTheDocument();
  });

  it("marks the agent runs disclosure when a nested worker session is focused", async () => {
    const user = userEvent.setup();
    const parentSession: Session = {
      id: "parent-2",
      project_id: "p1",
      title: "Parent Two",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "",
      updated_at: "",
    };
    const child: Session = {
      id: "child-9",
      project_id: "p1",
      parent_session_id: "parent-2",
      title: "[T1] Worker",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "",
      updated_at: "",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: [parentSession, child] }}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId="child-9"
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    const disclosure = screen.getByRole("button", { name: /1 agent run/i });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(disclosure.className).toContain("text-violet-300");
  });

  it("opens chat when clicking anywhere on the card without bubbling action buttons", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const onDeleteSession = vi.fn();
    const chat: Session = {
      id: "chat-click-1",
      project_id: "p1",
      title: "Clickable Card Chat",
      agent_connection_id: null,
      acp_session_id: null,
      worktree_branch: "feat/clickable-card",
      created_at: "2026-12-13T10:00:00Z",
      updated_at: "2026-12-13T10:00:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: [chat] }}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={onDeleteSession}
        onOpenSession={onOpenSession}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    // Click the worktree branch metadata label in row 2 (outside the title button)
    await user.click(screen.getByText("feat/clickable-card"));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith(chat, "focus");

    onOpenSession.mockClear();
    await user.click(
      screen.getByRole("button", { name: "Tile Clickable Card Chat" }),
    );
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith(chat, "tile");

    onOpenSession.mockClear();
    await user.click(
      screen.getByRole("button", { name: "Delete Clickable Card Chat" }),
    );
    expect(onDeleteSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it("renders clickable Create a Project callout when empty and triggers onOpenCreateProject", async () => {
    const user = userEvent.setup();
    const onOpenCreateProject = vi.fn();

    render(
      <ProjectSidebar
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onOpenCreateProject={onOpenCreateProject}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    const callout = screen.getByRole("button", { name: /Create a Project/i });
    expect(callout).toBeInTheDocument();
    await user.click(callout);
    expect(onOpenCreateProject).toHaveBeenCalledTimes(1);
  });

  it("keeps live running worker child sessions nested under agent runs instead of top-level Working strip", async () => {
    const user = userEvent.setup();
    const parentSession: Session = {
      id: "parent-1",
      project_id: "p1",
      title: "Neon Pomodoro App Planning",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const workerSession: Session = {
      id: "worker-1",
      project_id: "p1",
      parent_session_id: "parent-1",
      title: "[T1] Scaffold Vite",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:01:00Z",
      updated_at: "2026-01-01T00:01:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: [parentSession, workerSession] }}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={["parent-1"]}
        focusedSessionId="parent-1"
        sessionActivity={{
          "worker-1": { isLoading: true, hasPendingPermission: false },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("1 agent run")).toBeInTheDocument();
    expect(screen.queryByText("[T1] Scaffold Vite")).not.toBeInTheDocument();
    expect(screen.queryByText("Working")).not.toBeInTheDocument();
  });

  it("renders 2-row sidebar header without search input, supports keyboard status menu, empty filter state, and narrow mode", async () => {
    const user = userEvent.setup();
    const onCreateStandaloneSession = vi.fn();
    const onOpenCreateProject = vi.fn();

    const { rerender } = render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onOpenCreateProject={onOpenCreateProject}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={onCreateStandaloneSession}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Row 1: + New chat (Ctrl+N moved to tooltip, not inside button)
    const newChatBtn = screen.getByRole("button", { name: "New chat" });
    expect(newChatBtn).toHaveAttribute("title", "New chat (Ctrl+N)");
    expect(newChatBtn).not.toHaveTextContent("Ctrl+N");
    await user.click(newChatBtn);
    expect(onCreateStandaloneSession).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "New project" }));
    await user.click(screen.getByRole("button", { name: "Add project" }));
    expect(onOpenCreateProject).toHaveBeenCalledTimes(2);

    // Redundant local text search input is removed
    expect(
      screen.queryByPlaceholderText("Filter chats & projects..."),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Search chats")).not.toBeInTheDocument();

    // Row 2: Status filter dropdown with keyboard support & empty filter state
    const filterBtn = screen.getByRole("button", { name: "Filter by status" });
    expect(filterBtn.className).not.toContain("text-primary");
    await user.click(filterBtn);

    // ArrowDown cycles options, Escape closes
    await user.keyboard("{ArrowDown}");
    expect(
      screen.getByRole("menuitemradio", { name: /Working/i }),
    ).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(
      screen.getByRole("menuitemradio", { name: /Needs approval/i }),
    ).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("menu", { name: "Status filter" }),
    ).not.toBeInTheDocument();

    // Selecting Needs approval when 0 pending shows empty filter state with Show all link
    await user.click(filterBtn);
    await user.click(
      screen.getByRole("menuitemradio", { name: /Needs approval/i }),
    );
    expect(filterBtn.className).toContain("text-amber-500");
    expect(screen.getByText("No chats need approval.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Show all" }));
    expect(filterBtn).toHaveTextContent("All");
    expect(
      screen.queryByText("No chats need approval."),
    ).not.toBeInTheDocument();

    const newProjBtn = screen.getByRole("button", { name: "New project" });
    expect(newProjBtn.className).toContain("text-foreground/75");
    expect(newProjBtn.className).toContain("hover:text-foreground");

    // Narrow sidebar collapses Grouped / Recent tabs to icon-only buttons with tooltips
    rerender(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onOpenCreateProject={onOpenCreateProject}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={onCreateStandaloneSession}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
        width={220}
      />,
    );
    const groupedTab = screen.getByRole("button", { name: "Grouped" });
    const recentTab = screen.getByRole("button", { name: "Recent" });
    expect(groupedTab).toHaveAttribute("title", "Grouped");
    expect(recentTab).toHaveAttribute("title", "Recent");
    expect(groupedTab).not.toHaveTextContent("Grouped");
    expect(recentTab).not.toHaveTextContent("Recent");
  });

  it("hides orphaned child sessions and deduplicates legacy unlinked worker runs in project lists", async () => {
    const user = userEvent.setup();
    const parentSession: Session = {
      id: "parent-1",
      project_id: "p1",
      title: "Neon Pomodoro App Planning",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:00:00Z",
      updated_at: "2026-12-13T10:00:00Z",
    };
    const linkedWorker: Session = {
      id: "worker-1",
      project_id: "p1",
      parent_session_id: "parent-1",
      title: "[T1] Scaffold Vite",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:01:00Z",
      updated_at: "2026-12-13T10:01:00Z",
    };
    const legacyUnlinkedDuplicate: Session = {
      id: "legacy-worker-1",
      project_id: "p1",
      parent_session_id: null,
      title: "[T1] Scaffold Vite",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:01:30Z",
      updated_at: "2026-12-13T10:01:30Z",
    };
    const orphanedWorker: Session = {
      id: "orphan-1",
      project_id: "p1",
      parent_session_id: "deleted-parent",
      title: "[T2] Orphaned Run",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-13T10:02:00Z",
      updated_at: "2026-12-13T10:02:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{
          p1: [
            parentSession,
            linkedWorker,
            legacyUnlinkedDuplicate,
            orphanedWorker,
          ],
        }}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("Neon Pomodoro App Planning")).toBeInTheDocument();
    expect(screen.getByText("1 agent run")).toBeInTheDocument();
    expect(screen.queryByText("[T1] Scaffold Vite")).not.toBeInTheDocument();
    expect(screen.queryByText("[T2] Orphaned Run")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /1 agent run/i }));
    expect(screen.getAllByText("[T1] Scaffold Vite")).toHaveLength(1);
  });

  it("defaults Quick Chats and all projects to collapsed and persists expanded state", async () => {
    const user = userEvent.setup();
    const projects: Project[] = [
      ...sampleProjects,
      {
        id: "p2",
        name: "Beta",
        description: "Second project",
        instructions: "",
        working_dir: "C:\\beta",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const sessionsByProject: Record<string, Session[]> = {
      ...sampleSessions,
      p2: [
        {
          id: "s2",
          project_id: "p2",
          title: "Chat Beta",
          agent_connection_id: null,
          acp_session_id: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    };
    const standalone: Session[] = [
      {
        id: "sq1",
        project_id: null,
        title: "Quick One",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    const props = {
      projects,
      sessionsByProject,
      standaloneSessions: standalone,
      selectedProjectId: "p1",
      openSessionIds: [],
      focusedSessionId: null,
      sessionActivity: {},
      onSelectProject: vi.fn(),
      onCreateProject: vi.fn(),
      onCreateSession: vi.fn(),
      onCreateStandaloneSession: vi.fn(),
      onDeleteSession: vi.fn(),
      onOpenSession: vi.fn(),
      onRenameSession: vi.fn(),
      onOpenBackends: vi.fn(),
      activeBackendLabel: "Local",
      darkMode: true,
      onToggleDarkMode: vi.fn(),
    };

    const { unmount } = render(<ProjectSidebar {...props} />);

    // Everything starts collapsed by default even when a project is selected
    expect(screen.queryByText("Quick One")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat Alpha")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat Beta")).not.toBeInTheDocument();

    // Expand Quick Chats and Alpha
    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("Quick One")).toBeInTheDocument();
    expect(screen.getByText("Chat Alpha")).toBeInTheDocument();
    expect(screen.queryByText("Chat Beta")).not.toBeInTheDocument();

    expect(
      localStorage.getItem("helix_sidebar_quick_chats_expanded"),
    ).toBe("true");
    expect(
      JSON.parse(localStorage.getItem("helix_sidebar_expanded_projects")!),
    ).toEqual(["p1"]);

    // Remounting restores persisted expanded state
    unmount();
    render(<ProjectSidebar {...props} />);
    expect(screen.getByText("Quick One")).toBeInTheDocument();
    expect(screen.getByText("Chat Alpha")).toBeInTheDocument();
    expect(screen.queryByText("Chat Beta")).not.toBeInTheDocument();
  });

  it("supports accordion mode for projects and a Collapse/Expand all toggle", async () => {
    const user = userEvent.setup();
    const projects: Project[] = [
      ...sampleProjects,
      {
        id: "p2",
        name: "Beta",
        description: "Second project",
        instructions: "",
        working_dir: "C:\\beta",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const sessionsByProject: Record<string, Session[]> = {
      ...sampleSessions,
      p2: [
        {
          id: "s2",
          project_id: "p2",
          title: "Chat Beta",
          agent_connection_id: null,
          acp_session_id: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    };
    const standalone: Session[] = [
      {
        id: "sq1",
        project_id: null,
        title: "Quick One",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    render(
      <ProjectSidebar
        projects={projects}
        sessionsByProject={sessionsByProject}
        standaloneSessions={standalone}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Starts with Expand all button when everything is collapsed
    const expandAllBtn = screen.getByRole("button", { name: "Expand all" });
    await user.click(expandAllBtn);
    expect(screen.getByText("Quick One")).toBeInTheDocument();
    expect(screen.getByText("Chat Alpha")).toBeInTheDocument();
    expect(screen.getByText("Chat Beta")).toBeInTheDocument();

    // Now button switches to Collapse all and collapses everything
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByText("Quick One")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat Alpha")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat Beta")).not.toBeInTheDocument();

    // Accordion mode: expanding Alpha, then expanding Beta collapses Alpha
    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("Chat Alpha")).toBeInTheDocument();
    expect(screen.queryByText("Chat Beta")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Toggle Beta" }));
    expect(screen.queryByText("Chat Alpha")).not.toBeInTheDocument();
    expect(screen.getByText("Chat Beta")).toBeInTheDocument();

    // Filtering disables Collapse/Expand all
    await user.click(screen.getByRole("button", { name: "Filter by status" }));
    await user.click(
      screen.getByRole("menuitemradio", { name: /Working/i }),
    );
    expect(
      screen.getByRole("button", { name: "Expand all" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Filter by status" }));
    await user.click(screen.getByRole("menuitemradio", { name: /All/i }));

    // Switching to Recent hides the Collapse/Expand all toggle
    await user.click(screen.getByRole("button", { name: "Recent" }));
    expect(
      screen.queryByRole("button", { name: /Collapse all|Expand all/i }),
    ).not.toBeInTheDocument();
  });

  it("supports dragging quick chats to projects, chats between projects, and project chats to Quick Chats", async () => {
    const user = userEvent.setup();
    const onMoveSessionToProject = vi.fn();
    const projects: Project[] = [
      ...sampleProjects,
      {
        id: "p2",
        name: "Beta",
        description: "Second project",
        instructions: "",
        working_dir: "C:\\beta",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const quickChat: Session = {
      id: "sq1",
      project_id: null,
      title: "Quick Note",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const { container } = render(
      <ProjectSidebar
        projects={projects}
        sessionsByProject={{ p1: sampleSessions.p1, p2: [] }}
        standaloneSessions={[quickChat]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onMoveSessionToProject={onMoveSessionToProject}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Expand Quick Chats and Alpha
    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));

    const quickRow = container.querySelector('[data-session-id="sq1"]')!;
    const alphaRow = container.querySelector('[data-session-id="s1"]')!;
    const alphaDropZone = screen.getByTestId("drop-zone-project-p1");
    const betaDropZone = screen.getByTestId("drop-zone-project-p2");
    const quickDropZone = screen.getByTestId("drop-zone-quick-chats");

    expect(quickRow).toHaveAttribute("draggable", "true");
    expect(alphaRow).toHaveAttribute("draggable", "true");

    // 1. Drag Quick Chat -> Project Beta
    fireEvent.dragStart(quickRow, {
      dataTransfer: { setData: vi.fn(), effectAllowed: "" },
    });
    fireEvent.dragOver(betaDropZone, {
      dataTransfer: { dropEffect: "" },
    });
    expect(screen.getByText("Move here")).toBeInTheDocument();
    fireEvent.drop(betaDropZone);
    expect(onMoveSessionToProject).toHaveBeenCalledWith(quickChat, "p2");

    // 2. Drag Project Alpha chat -> Project Alpha (no-op)
    onMoveSessionToProject.mockClear();
    fireEvent.dragStart(alphaRow, {
      dataTransfer: { setData: vi.fn(), effectAllowed: "" },
    });
    fireEvent.dragOver(alphaDropZone, {
      dataTransfer: { dropEffect: "" },
    });
    expect(screen.queryByText("Move here")).not.toBeInTheDocument();
    fireEvent.drop(alphaDropZone);
    expect(onMoveSessionToProject).not.toHaveBeenCalled();

    // 3. Drag Project Alpha chat -> Project Beta
    fireEvent.dragStart(alphaRow, {
      dataTransfer: { setData: vi.fn(), effectAllowed: "" },
    });
    fireEvent.dragOver(betaDropZone, {
      dataTransfer: { dropEffect: "" },
    });
    fireEvent.drop(betaDropZone);
    expect(onMoveSessionToProject).toHaveBeenCalledWith(
      sampleSessions.p1[0],
      "p2",
    );

    // 4. Drag Project Alpha chat -> Quick Chats
    onMoveSessionToProject.mockClear();
    fireEvent.dragStart(alphaRow, {
      dataTransfer: { setData: vi.fn(), effectAllowed: "" },
    });
    fireEvent.dragOver(quickDropZone, {
      dataTransfer: { dropEffect: "" },
    });
    expect(screen.getByText("Move here")).toBeInTheDocument();
    fireEvent.drop(quickDropZone);
    expect(onMoveSessionToProject).toHaveBeenCalledWith(
      sampleSessions.p1[0],
      null,
    );
  });

  it("opens right-click context menu on sidebar chats to move between projects and Quick Chats", async () => {
    const user = userEvent.setup();
    const onMoveSessionToProject = vi.fn();
    const projects: Project[] = [
      ...sampleProjects,
      {
        id: "p2",
        name: "Beta",
        description: "Second project",
        instructions: "",
        working_dir: "C:\\beta",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    const { container } = render(
      <ProjectSidebar
        projects={projects}
        sessionsByProject={{ p1: sampleSessions.p1, p2: [] }}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onMoveSessionToProject={onMoveSessionToProject}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    const alphaRow = container.querySelector('[data-session-id="s1"]')!;
    fireEvent.contextMenu(alphaRow, { clientX: 120, clientY: 140 });

    const menu = screen.getByRole("menu", {
      name: "Chat actions for Chat Alpha",
    });
    expect(menu).toBeInTheDocument();

    // Current project (Alpha) is disabled; Beta and Quick Chats are enabled
    const alphaMenuItem = screen.getByRole("menuitem", { name: /Alpha/i });
    const betaMenuItem = screen.getByRole("menuitem", { name: /Beta/i });
    const quickMenuItem = screen.getByRole("menuitem", {
      name: /Quick Chats/i,
    });
    expect(alphaMenuItem).toBeDisabled();
    expect(betaMenuItem).toBeEnabled();
    expect(quickMenuItem).toBeEnabled();

    await user.click(betaMenuItem);
    expect(onMoveSessionToProject).toHaveBeenCalledWith(
      sampleSessions.p1[0],
      "p2",
    );
    expect(
      screen.queryByRole("menu", { name: "Chat actions for Chat Alpha" }),
    ).not.toBeInTheDocument();

    // Re-open context menu and move to Quick Chats
    onMoveSessionToProject.mockClear();
    fireEvent.contextMenu(alphaRow, { clientX: 120, clientY: 140 });
    await user.click(screen.getByRole("menuitem", { name: /Quick Chats/i }));
    expect(onMoveSessionToProject).toHaveBeenCalledWith(
      sampleSessions.p1[0],
      null,
    );
  });

  it("renders finished (emerald) and error (rose) dots on sidebar session rows with accessible labels and pulse-to-solid transition", () => {
    vi.useFakeTimers();
    try {
      const baseNow = new Date("2026-06-01T12:00:00Z").getTime();
      vi.setSystemTime(baseNow);
      localStorage.setItem("helix_sidebar_expanded_projects", JSON.stringify(["p1"]));

      const sessions: Record<string, Session[]> = {
        p1: [
          sampleSessions.p1[0],
          {
            id: "s2",
            project_id: "p1",
            title: "Errored Chat",
            agent_connection_id: "a1",
            acp_session_id: null,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
      };

      render(
        <ProjectSidebar
          projects={sampleProjects}
          sessionsByProject={sessions}
          standaloneSessions={[]}
          selectedProjectId="p1"
          openSessionIds={["s1", "s2"]}
          focusedSessionId={null}
          sessionActivity={{
            s1: {
              isLoading: false,
              hasPendingPermission: false,
              completionState: "finished",
              completionPulseUntil: baseNow + 2000,
            },
            s2: {
              isLoading: false,
              hasPendingPermission: false,
              completionState: "error",
              completionPulseUntil: baseNow + 4000,
            },
          }}
          onSelectProject={vi.fn()}
          onCreateProject={vi.fn()}
          onCreateSession={vi.fn()}
          onCreateStandaloneSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onOpenSession={vi.fn()}
          onRenameSession={vi.fn()}
          onOpenBackends={vi.fn()}
          activeBackendLabel="Local"
          darkMode={true}
          onToggleDarkMode={vi.fn()}
        />,
      );

      const finishedDot = screen.getByTestId("sidebar-status-dot-s1");
      const errorDot = screen.getByTestId("sidebar-status-dot-s2");

      expect(finishedDot).toHaveAttribute("title", "Finished");
      expect(finishedDot).toHaveAttribute("aria-label", "Finished");
      expect(finishedDot.className).toContain("bg-emerald-500");
      expect(finishedDot.className).toContain("animate-pulse");

      expect(errorDot).toHaveAttribute("title", "Finished with error");
      expect(errorDot).toHaveAttribute("aria-label", "Finished with error");
      expect(errorDot.className).toContain("bg-rose-500");
      expect(errorDot.className).toContain("animate-pulse");

      act(() => {
        vi.advanceTimersByTime(2100);
      });
      expect(screen.getByTestId("sidebar-status-dot-s1").className).not.toContain(
        "animate-pulse",
      );
      expect(screen.getByTestId("sidebar-status-dot-s2").className).toContain(
        "animate-pulse",
      );

      act(() => {
        vi.advanceTimersByTime(2100);
      });
      expect(screen.getByTestId("sidebar-status-dot-s2").className).not.toContain(
        "animate-pulse",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders conversation tag chips, filters project and quick chats by tag, and toggles tags via popover", async () => {
    const user = userEvent.setup();
    const bugTag: Tag = {
      id: "t-bug",
      name: "Bug",
      color: "#ef4444",
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };
    const ideaTag: Tag = {
      id: "t-idea",
      name: "Idea",
      color: "#10b981",
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };
    const quickChat: Session = {
      id: "q1",
      project_id: null,
      title: "Quick Idea Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-02T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    };

    const onToggleSessionTag = vi.fn();
    const onCreateTag = vi.fn().mockResolvedValue({
      id: "t-urgent",
      name: "Urgent",
      color: "#f59e0b",
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    });

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[quickChat]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        tags={[bugTag, ideaTag]}
        sessionTagIds={{ s1: ["t-bug"], q1: ["t-idea"] }}
        onCreateTag={onCreateTag}
        onUpdateTag={vi.fn()}
        onDeleteTag={vi.fn()}
        onToggleSessionTag={onToggleSessionTag}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Filter bar shows both tags
    const bugFilterBtn = screen.getByRole("button", { name: "Filter by tag Bug" });
    const ideaFilterBtn = screen.getByRole("button", { name: "Filter by tag Idea" });

    // Filter by Bug -> shows Chat Alpha (s1), hides Quick Idea Chat (q1)
    await user.click(bugFilterBtn);
    expect(screen.getByText("Chat Alpha")).toBeInTheDocument();
    expect(screen.queryByText("Quick Idea Chat")).not.toBeInTheDocument();
    expect(screen.getByTestId("session-tags-s1")).toHaveTextContent("Bug");

    // Filter by Idea -> shows Quick Idea Chat (q1), hides Chat Alpha (s1)
    await user.click(ideaFilterBtn);
    expect(screen.getByText("Quick Idea Chat")).toBeInTheDocument();
    expect(screen.queryByText("Chat Alpha")).not.toBeInTheDocument();

    // Clear filter and expand Quick Chats to verify unfiltered state
    await user.click(screen.getByRole("button", { name: "Clear tag filter" }));
    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    expect(screen.getByText("Quick Idea Chat")).toBeInTheDocument();

    // Open session tag popover and toggle Bug tag on Quick Idea Chat
    await user.click(
      screen.getByRole("button", { name: "Manage tags for Quick Idea Chat" }),
    );
    const bugCheckbox = screen.getByRole("menuitemcheckbox", { name: "Bug" });
    await user.click(bugCheckbox);
    expect(onToggleSessionTag).toHaveBeenCalledWith("q1", "t-bug");

    // Inline create tag assigns it immediately
    await user.type(screen.getByLabelText("New tag name"), "Urgent");
    await user.keyboard("{Enter}");
    expect(onCreateTag).toHaveBeenCalledWith("Urgent", expect.any(String));
  });

  it("renders a compact worker badge on remote-bound sessions and strips ad-hoc (Linux) title suffixes", () => {
    const workerNodes = [
      {
        id: "wn-linux",
        name: "Linux Box",
        kind: "remote_helix",
        url: "https://linux.local:8443",
        hasToken: true,
        os: "linux",
        labels: ["linux"],
        configJson: "{}",
        enabled: true,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];

    const sessionsWithRemote: Record<string, Session[]> = {
      p1: [
        {
          id: "s-remote",
          project_id: "p1",
          title: "Investigate crash (Linux)",
          agent_connection_id: null,
          acp_session_id: null,
          worker_node_id: "wn-linux",
          remote_working_dir: "/home/dev/alpha",
          remote_sync_mode: "existing_path",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "s-local",
          project_id: "p1",
          title: "Local refactor (Linux)",
          agent_connection_id: "a1",
          acp_session_id: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    };

    localStorage.setItem(
      "helix_sidebar_expanded_projects",
      JSON.stringify(["p1"]),
    );

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sessionsWithRemote}
        standaloneSessions={[]}
        workerNodes={workerNodes}
        selectedProjectId="p1"
        openSessionIds={["s-remote"]}
        focusedSessionId="s-remote"
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Remote-bound session displays compact worker badge and stripped title
    expect(screen.getByTestId("sidebar-worker-badge-s-remote")).toHaveTextContent(
      "Linux Box",
    );
    expect(screen.getByText("Investigate crash")).toBeInTheDocument();
    expect(
      screen.queryByText("Investigate crash (Linux)"),
    ).not.toBeInTheDocument();

    // Local session does not render worker badge and keeps title verbatim
    expect(
      screen.queryByTestId("sidebar-worker-badge-s-local"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Local refactor (Linux)")).toBeInTheDocument();
  });

  it("renders Workspace Nav, project health counters, pinned/grouped/paused/archived organization, sort modes, and context menu actions", async () => {
    const user = userEvent.setup();
    const onOpenMissionControl = vi.fn();
    const onOpenPullRequests = vi.fn();
    const onTogglePinProject = vi.fn();
    const onSetProjectLifecycle = vi.fn();
    const onSetProjectGroup = vi.fn();

    const projects: Project[] = [
      {
        id: "p-pinned",
        name: "Pinned Core",
        description: "",
        instructions: "",
        working_dir: "C:\\core",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        lifecycle_status: "active",
        pinned: true,
        group_name: null,
        sort_order: 2,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      },
      {
        id: "p-work",
        name: "Backend API",
        description: "",
        instructions: "",
        working_dir: "C:\\api",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        lifecycle_status: "paused",
        pinned: false,
        group_name: "Work",
        sort_order: 1,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-03T00:00:00Z",
      },
      {
        id: "p-archived",
        name: "Legacy CLI",
        description: "",
        instructions: "",
        working_dir: "C:\\legacy",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        lifecycle_status: "archived",
        pinned: false,
        group_name: null,
        sort_order: 3,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    render(
      <ProjectSidebar
        projects={projects}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        projectActivityById={{
          "p-pinned": {
            projectId: "p-pinned",
            lifecycleStatus: "active",
            pinned: true,
            groupName: null,
            sortOrder: 2,
            accentColor: null,
            runningSessionsCount: 1,
            runningTasksCount: 1,
            queuedTasksCount: 3,
            needsReviewTasksCount: 1,
            pendingPermissionsCount: 1,
            needsAttentionCount: 2,
            lastActivityAt: "2026-01-03T00:00:00Z",
            autoStart: true,
            maxConcurrency: 2,
            healthState: "needs_you",
            activeSessions: [],
            runningTasks: [],
            needsReviewTasks: [],
            pendingPermissions: [],
          },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenMissionControl={onOpenMissionControl}
        isMissionControlActive={true}
        missionControlBadgeCount={2}
        onOpenPullRequests={onOpenPullRequests}
        pullRequestBadgeCount={4}
        onTogglePinProject={onTogglePinProject}
        onSetProjectLifecycle={onSetProjectLifecycle}
        onSetProjectGroup={onSetProjectGroup}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Workspace Nav below CTA
    const nav = screen.getByTestId("sidebar-workspace-nav");
    expect(nav).toBeInTheDocument();
    expect(screen.getByTestId("mission-control-attention-badge")).toHaveTextContent("2");
    expect(screen.getByTestId("pr-review-badge")).toHaveTextContent("4");
    await user.click(screen.getByRole("button", { name: "Mission Control" }));
    expect(onOpenMissionControl).toHaveBeenCalledTimes(1);

    // Compact collapsed health counters on p-pinned
    expect(screen.getByTestId("project-health-attention-p-pinned")).toHaveTextContent("2");
    expect(screen.getByTestId("project-health-running-p-pinned")).toHaveTextContent("2");
    expect(screen.getByTestId("project-health-queued-p-pinned")).toHaveTextContent("3");

    // Pinned section & Group folder & Paused badge
    expect(screen.getByTestId("sidebar-pinned-projects")).toHaveTextContent("Pinned Core");
    expect(screen.getByTestId("sidebar-project-group-Work")).toHaveTextContent("Backend API");
    expect(screen.getByTestId("project-paused-badge-p-work")).toHaveTextContent("Paused");

    // Archived project is hidden until Archived toggle is expanded
    expect(screen.queryByText("Legacy CLI")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Archived/i }));
    expect(screen.getByText("Legacy CLI")).toBeInTheDocument();

    // Sort menu switches sort mode
    await user.click(screen.getByRole("button", { name: "Sort projects" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Name" }));
    expect(localStorage.getItem("helix_sidebar_project_sort")).toBe("name");

    // Project context menu actions (Pin/Unpin, Resume, Archive, Move to Group)
    await user.click(screen.getByRole("button", { name: "Project actions for Backend API" }));
    await user.click(screen.getByRole("menuitem", { name: "Resume project" }));
    expect(onSetProjectLifecycle).toHaveBeenCalledWith(projects[1], "active");

    await user.click(screen.getByRole("button", { name: "Project actions for Pinned Core" }));
    await user.click(screen.getByRole("menuitem", { name: "Unpin project" }));
    expect(onTogglePinProject).toHaveBeenCalledWith(projects[0]);

    await user.click(screen.getByRole("button", { name: "Project actions for Pinned Core" }));
    await user.click(screen.getByRole("menuitem", { name: "Move to Group…" }));
    const groupInput = screen.getByLabelText("Group name");
    await user.type(groupInput, "Infra");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSetProjectGroup).toHaveBeenCalledWith(projects[0], "Infra");
  });

  it("renders Inbox badge, collapsible Snoozed sessions section, and per-session Snooze presets (15m, 1h, Tomorrow, Custom)", async () => {
    const user = userEvent.setup();
    const onOpenInbox = vi.fn();
    const onSnoozeSession = vi.fn();
    const onUnsnoozeSession = vi.fn();
    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    const activeSess: Session = {
      id: "s-active",
      project_id: "p1",
      title: "Active Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    };
    const snoozedSess: Session = {
      id: "s-snoozed",
      project_id: "p1",
      title: "Snoozed Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      snoozed_until: futureIso,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: [activeSess, snoozedSess] }}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenInbox={onOpenInbox}
        isInboxActive={false}
        inboxBadgeCount={7}
        onSnoozeSession={onSnoozeSession}
        onUnsnoozeSession={onUnsnoozeSession}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Inbox nav item with live unified badge
    expect(screen.getByTestId("inbox-unread-badge")).toHaveTextContent("7");
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    expect(onOpenInbox).toHaveBeenCalledTimes(1);

    // Expand project Alpha: Active Chat is visible, Snoozed Chat is moved out
    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(screen.getByText("Active Chat")).toBeInTheDocument();
    expect(screen.queryByText("Snoozed Chat")).not.toBeInTheDocument();

    // Collapsible Snoozed section reveals Snoozed Chat and Wake button
    const snoozedSection = screen.getByTestId("sidebar-snoozed-sessions");
    await user.click(
      screen.getByRole("button", { name: /Snoozed/i }),
    );
    expect(snoozedSection).toHaveTextContent("Snoozed Chat");
    await user.click(
      screen.getByRole("button", { name: "Unsnooze Snoozed Chat" }),
    );
    expect(onUnsnoozeSession).toHaveBeenCalledWith(snoozedSess);

    // Snooze preset popover from session row
    await user.click(screen.getByRole("button", { name: "Snooze Active Chat" }));
    await user.click(screen.getByRole("button", { name: "15 minutes" }));
    expect(onSnoozeSession).toHaveBeenCalledWith(
      activeSess,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    );

    // Custom snooze modal
    await user.click(screen.getByRole("button", { name: "Snooze Active Chat" }));
    await user.click(screen.getByRole("button", { name: "Custom time…" }));
    expect(
      screen.getByRole("dialog", { name: "Custom snooze for Active Chat" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Snooze" }));
    expect(onSnoozeSession).toHaveBeenCalledTimes(2);
  });

  it("opens right-click context menu on Mission Control, Workflows, Inbox, Pull Requests, and Issues & Work Items to hide them from the sidebar", async () => {
    const user = userEvent.setup();
    const onHideWorkspaceNavItem = vi.fn();

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenMissionControl={vi.fn()}
        onOpenWorkflows={vi.fn()}
        onOpenInbox={vi.fn()}
        onOpenPullRequests={vi.fn()}
        onOpenIssues={vi.fn()}
        onHideWorkspaceNavItem={onHideWorkspaceNavItem}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={vi.fn()}
      />,
    );

    const targets: Array<{ label: string; expectedId: string }> = [
      { label: "Mission Control", expectedId: "missionControl" },
      { label: "Workflows", expectedId: "workflows" },
      { label: "Inbox", expectedId: "inbox" },
      { label: "Pull Requests", expectedId: "pullRequests" },
      { label: "Issues & Work Items", expectedId: "issues" },
    ];

    for (const { label, expectedId } of targets) {
      const btn = screen.getByRole("button", { name: label });
      fireEvent.contextMenu(btn, { clientX: 40, clientY: 60 });
      const menu = screen.getByRole("menu", {
        name: `Sidebar actions for ${label}`,
      });
      expect(menu).toBeInTheDocument();
      await user.click(
        within(menu).getByRole("menuitem", { name: "Hide from sidebar" }),
      );
      expect(onHideWorkspaceNavItem).toHaveBeenCalledWith(expectedId);
    }

    expect(onHideWorkspaceNavItem).toHaveBeenCalledTimes(5);
  });

  it("automatically wakes a snoozed session when snoozed_until expires on the client clock", async () => {
    vi.useFakeTimers();
    try {
      const baseNow = new Date("2026-06-01T12:00:00.000Z").getTime();
      vi.setSystemTime(baseNow);

      const snoozedSoon: Session = {
        id: "s-expire",
        project_id: null,
        title: "Expiring Snooze Chat",
        agent_connection_id: null,
        acp_session_id: null,
        snoozed_until: new Date(baseNow + 5_000).toISOString(),
        created_at: "2026-06-01T11:00:00.000Z",
        updated_at: "2026-06-01T11:55:00.000Z",
      };

      render(
        <ProjectSidebar
          projects={[]}
          sessionsByProject={{}}
          standaloneSessions={[snoozedSoon]}
          selectedProjectId={null}
          openSessionIds={[]}
          focusedSessionId={null}
          sessionActivity={{}}
          onSelectProject={vi.fn()}
          onCreateProject={vi.fn()}
          onCreateSession={vi.fn()}
          onCreateStandaloneSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onOpenSession={vi.fn()}
          onRenameSession={vi.fn()}
          onOpenBackends={vi.fn()}
          activeBackendLabel="Local"
          darkMode={false}
          onToggleDarkMode={vi.fn()}
        />,
      );

      // Initially snoozed -> inside Snoozed drawer, not in Quick Chats
      expect(screen.getByTestId("sidebar-snoozed-sessions")).toBeInTheDocument();
      expect(screen.queryByText("Expiring Snooze Chat")).not.toBeInTheDocument();

      // Advance past snoozed_until without any WS event
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });

      expect(
        screen.queryByTestId("sidebar-snoozed-sessions"),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Quick Chats/i }));
      expect(screen.getByText("Expiring Snooze Chat")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides stale attention, running, and queued health counters on archived and paused projects", () => {
    const lifecycleProjects: Project[] = [
      {
        ...sampleProjects[0],
        id: "p-arch",
        name: "Archived App",
        lifecycle_status: "archived",
      },
      {
        ...sampleProjects[0],
        id: "p-pause",
        name: "Paused App",
        lifecycle_status: "paused",
      },
    ];

    render(
      <ProjectSidebar
        projects={lifecycleProjects}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        projectActivityById={{
          "p-arch": {
            projectId: "p-arch",
            lifecycleStatus: "archived",
            pinned: false,
            groupName: null,
            sortOrder: 0,
            accentColor: null,
            runningSessionsCount: 1,
            runningTasksCount: 1,
            queuedTasksCount: 2,
            needsReviewTasksCount: 1,
            pendingPermissionsCount: 1,
            needsAttentionCount: 2,
            lastActivityAt: "2026-01-03T12:00:00Z",
            autoStart: true,
            maxConcurrency: 1,
            healthState: "archived",
            activeSessions: [],
            runningTasks: [],
            needsReviewTasks: [],
            pendingPermissions: [],
          },
          "p-pause": {
            projectId: "p-pause",
            lifecycleStatus: "paused",
            pinned: false,
            groupName: null,
            sortOrder: 1,
            accentColor: null,
            runningSessionsCount: 1,
            runningTasksCount: 0,
            queuedTasksCount: 2,
            needsReviewTasksCount: 1,
            pendingPermissionsCount: 0,
            needsAttentionCount: 1,
            lastActivityAt: "2026-01-03T12:00:00Z",
            autoStart: true,
            maxConcurrency: 1,
            healthState: "paused",
            activeSessions: [],
            runningTasks: [],
            needsReviewTasks: [],
            pendingPermissions: [],
          },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={false}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Reveal archived projects
    fireEvent.click(screen.getByRole("button", { name: /Archived/i }));

    expect(
      screen.queryByTestId("project-health-counters-p-arch"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("project-health-counters-p-pause"),
    ).not.toBeInTheDocument();
  });

  it("renders CAPTAINS section below PINNED and above QUICK CHATS, excludes Captains from Quick Chats and Projects, omits redundant CAPTAIN pill, and expands workstreams", async () => {
    const user = userEvent.setup();
    const onCreateCaptainSession = vi.fn();
    const onOpenSession = vi.fn();

    const workspaceCaptain: Session = {
      id: "cap-ws",
      project_id: null,
      title: "Workspace Captain",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-02T10:00:00Z",
      updated_at: "2026-01-03T12:00:00Z",
    };
    const projectCaptain: Session = {
      id: "cap-p1",
      project_id: "p1",
      title: "Alpha Captain",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-02T09:00:00Z",
      updated_at: "2026-01-03T11:00:00Z",
    };
    const workstream1: Session = {
      id: "ws-1",
      project_id: "p1",
      parent_session_id: "cap-ws",
      title: "Fix sidebar layout",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-03T10:00:00Z",
      updated_at: "2026-01-03T10:30:00Z",
    };
    const workstream2: Session = {
      id: "ws-2",
      project_id: "p1",
      parent_session_id: "cap-ws",
      title: "Add scope picker tests",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-03T10:05:00Z",
      updated_at: "2026-01-03T10:35:00Z",
    };
    const regularQuickChat: Session = {
      id: "qc-1",
      project_id: null,
      title: "Quick Note",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T10:00:00Z",
      updated_at: "2026-01-02T10:00:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{
          p1: [...sampleSessions.p1, projectCaptain, workstream1, workstream2],
        }}
        standaloneSessions={[workspaceCaptain, regularQuickChat]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        pinnedSessionIds={["cap-p1"]}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onCreateCaptainSession={onCreateCaptainSession}
        onDeleteSession={vi.fn()}
        onOpenSession={onOpenSession}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    const pinnedBtn = screen.getByRole("button", { name: "Toggle Pinned" });
    const captainsSection = screen.getByTestId("sidebar-captains-section");
    const quickChatsZone = screen.getByTestId("drop-zone-quick-chats");
    const projectZone = screen.getByTestId("drop-zone-project-p1");

    // Order: PINNED -> CAPTAINS -> QUICK CHATS -> PROJECTS
    expect(
      pinnedBtn.compareDocumentPosition(captainsSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      captainsSection.compareDocumentPosition(quickChatsZone) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      quickChatsZone.compareDocumentPosition(projectZone) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Count badge shows both Workspace + Project Captains
    expect(screen.getByTestId("sidebar-captains-count")).toHaveTextContent("2");
    expect(within(captainsSection).getByText("Workspace Captain")).toBeInTheDocument();
    expect(within(captainsSection).getByText("Alpha Captain")).toBeInTheDocument();
    // Project Captain shows subtle project indicator inside CAPTAINS
    expect(within(captainsSection).getByTitle("Project: Alpha")).toHaveTextContent(
      "Alpha",
    );

    // Redundant CAPTAIN pill is omitted inside CAPTAINS, but kept in PINNED for pinned Captain
    expect(
      within(captainsSection).queryByTestId("sidebar-captain-badge-cap-ws"),
    ).not.toBeInTheDocument();
    expect(
      within(captainsSection).queryByTestId("sidebar-captain-badge-cap-p1"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("sidebar-captain-badge-cap-p1"),
    ).toBeInTheDocument();

    // Expandable workstreams tree expands, opens child sessions, and collapses under CAPTAINS
    const workstreamsBtn = within(captainsSection).getByRole("button", {
      name: "2 workstreams",
    });
    expect(workstreamsBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Fix sidebar layout")).not.toBeInTheDocument();
    await user.click(workstreamsBtn);
    expect(workstreamsBtn).toHaveAttribute("aria-expanded", "true");
    expect(within(captainsSection).getByText("Fix sidebar layout")).toBeInTheDocument();
    expect(
      within(captainsSection).getByText("Add scope picker tests"),
    ).toBeInTheDocument();

    await user.click(within(captainsSection).getByText("Fix sidebar layout"));
    expect(onOpenSession).toHaveBeenCalledWith(workstream1, "focus");

    await user.click(workstreamsBtn);
    expect(workstreamsBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      within(captainsSection).queryByText("Fix sidebar layout"),
    ).not.toBeInTheDocument();

    // Quick Chats excludes Workspace Captain and only shows regular Quick Chat
    await user.click(screen.getByRole("button", { name: "Toggle Quick Chats" }));
    expect(within(quickChatsZone).getByText("Quick Note")).toBeInTheDocument();
    expect(
      within(quickChatsZone).queryByText("Workspace Captain"),
    ).not.toBeInTheDocument();

    // Projects excludes Project Captain so it is not awkwardly duplicated
    await user.click(screen.getByRole("button", { name: "Toggle Alpha" }));
    expect(within(projectZone).getByText("Chat Alpha")).toBeInTheDocument();
    expect(
      within(projectZone).queryByText("Alpha Captain"),
    ).not.toBeInTheDocument();

    // Collapsing and re-expanding CAPTAINS updates aria-expanded and persists state
    const toggleCaptainsBtn = screen.getByRole("button", {
      name: "Toggle Captains",
    });
    expect(toggleCaptainsBtn).toHaveAttribute("aria-expanded", "true");
    await user.click(toggleCaptainsBtn);
    expect(toggleCaptainsBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      within(captainsSection).queryByText("Workspace Captain"),
    ).not.toBeInTheDocument();
    expect(localStorage.getItem("helix_sidebar_captains_expanded")).toBe("false");

    await user.click(toggleCaptainsBtn);
    expect(toggleCaptainsBtn).toHaveAttribute("aria-expanded", "true");
    expect(
      within(captainsSection).getByText("Workspace Captain"),
    ).toBeInTheDocument();
    expect(localStorage.getItem("helix_sidebar_captains_expanded")).toBe("true");
  });

  it("opens the shared CaptainScopePicker from CAPTAINS + button, supports dismiss interactions, and renders empty state when no Captains exist", async () => {
    const user = userEvent.setup();
    const onCreateCaptainSession = vi.fn();

    const multiProjects: Project[] = [
      ...sampleProjects,
      {
        id: "p2",
        name: "Helix Core",
        description: "Second project",
        instructions: "",
        working_dir: "C:\\helix-core",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#6366f1",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    const { rerender } = render(
      <ProjectSidebar
        projects={multiProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onCreateCaptainSession={onCreateCaptainSession}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    // Quiet empty state when no Captains exist (no count badge)
    expect(screen.queryByTestId("sidebar-captains-count")).not.toBeInTheDocument();
    expect(screen.getByTestId("sidebar-captains-empty")).toBeInTheDocument();
    expect(
      screen.getByTestId("sidebar-captains-empty-start-btn"),
    ).toHaveTextContent("Start a Captain");

    // Clicking inline + opens the scope picker with Workspace + Projects + monograms
    const newCaptainBtn = screen.getByTestId("sidebar-captains-new-btn");
    expect(newCaptainBtn).toHaveAttribute("aria-expanded", "false");
    await user.click(newCaptainBtn);
    expect(newCaptainBtn).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("menu", { name: "New Captain scope" }),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("sidebar-new-captain-scope-picker"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-new-captain-workspace")).toHaveTextContent(
      "Workspace",
    );
    expect(screen.getByTestId("sidebar-new-captain-project-p1")).toHaveTextContent(
      "Alpha",
    );
    expect(screen.getByTestId("sidebar-new-captain-project-p2")).toHaveTextContent(
      "HC",
    );
    expect(screen.getByTestId("sidebar-new-captain-project-p2")).toHaveTextContent(
      "Helix Core",
    );

    // Escape closes popover without creating a Captain
    await user.keyboard("{Escape}");
    expect(
      screen.queryByTestId("sidebar-new-captain-scope-picker"),
    ).not.toBeInTheDocument();
    expect(onCreateCaptainSession).not.toHaveBeenCalled();

    // Clicking + twice toggles the scope picker closed
    await user.click(newCaptainBtn);
    expect(
      screen.getByTestId("sidebar-new-captain-scope-picker"),
    ).toBeInTheDocument();
    await user.click(newCaptainBtn);
    expect(
      screen.queryByTestId("sidebar-new-captain-scope-picker"),
    ).not.toBeInTheDocument();

    // Clicking outside closes the scope picker
    await user.click(newCaptainBtn);
    expect(
      screen.getByTestId("sidebar-new-captain-scope-picker"),
    ).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(
      screen.queryByTestId("sidebar-new-captain-scope-picker"),
    ).not.toBeInTheDocument();

    // Selecting a project calls onCreateCaptainSession(projectId)
    await user.click(newCaptainBtn);
    await user.click(screen.getByTestId("sidebar-new-captain-project-p2"));
    expect(onCreateCaptainSession).toHaveBeenCalledWith("p2");
    expect(
      screen.queryByTestId("sidebar-new-captain-scope-picker"),
    ).not.toBeInTheDocument();

    // Selecting Workspace from the empty-state trigger calls onCreateCaptainSession(null)
    await user.click(screen.getByTestId("sidebar-captains-empty-start-btn"));
    await user.click(screen.getByTestId("sidebar-new-captain-workspace"));
    expect(onCreateCaptainSession).toHaveBeenCalledWith(null);

    // With no projects, clicking + creates a Workspace Captain directly without opening picker
    onCreateCaptainSession.mockClear();
    rerender(
      <ProjectSidebar
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onCreateCaptainSession={onCreateCaptainSession}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );
    await user.click(screen.getByTestId("sidebar-captains-new-btn"));
    expect(onCreateCaptainSession).toHaveBeenCalledWith(null);
    expect(
      screen.queryByTestId("sidebar-new-captain-scope-picker"),
    ).not.toBeInTheDocument();

    // Without onCreateCaptainSession, + button is omitted and empty state stays quiet
    rerender(
      <ProjectSidebar
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("sidebar-captains-new-btn"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("sidebar-captains-empty")).toHaveTextContent(
      "No Captains yet.",
    );
  });

  it("restores collapsed CAPTAINS state from localStorage and auto-reveals matching Captains while filtering", async () => {
    const user = userEvent.setup();
    localStorage.setItem("helix_sidebar_captains_expanded", "false");

    const runningCaptain: Session = {
      id: "cap-run",
      project_id: null,
      title: "Active Workspace Captain",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-02T10:00:00Z",
      updated_at: "2026-01-03T12:00:00Z",
    };
    const idleCaptain: Session = {
      id: "cap-idle",
      project_id: "p1",
      title: "Idle Alpha Captain",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-02T09:00:00Z",
      updated_at: "2026-01-03T10:00:00Z",
    };

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={{ p1: [idleCaptain] }}
        standaloneSessions={[runningCaptain]}
        selectedProjectId={null}
        openSessionIds={[]}
        focusedSessionId={null}
        sessionActivity={{
          "cap-run": { isLoading: true, hasPendingPermission: false },
          "cap-idle": { isLoading: false, hasPendingPermission: false },
        }}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onCreateCaptainSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    const toggleCaptainsBtn = screen.getByRole("button", {
      name: "Toggle Captains",
    });
    expect(toggleCaptainsBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText("Active Workspace Captain"),
    ).not.toBeInTheDocument();

    // Filtering by Working reveals only the running Captain even when collapsed
    await user.click(screen.getByRole("button", { name: "Filter by status" }));
    await user.click(
      screen.getByRole("menuitemradio", { name: /Working/i }),
    );
    expect(screen.getByText("Active Workspace Captain")).toBeInTheDocument();
    expect(screen.queryByText("Idle Alpha Captain")).not.toBeInTheDocument();
    expect(screen.getByTestId("sidebar-captains-count")).toHaveTextContent("1");
  });

  it("renders mobile drawer close button and mobile session overflow menu trigger", async () => {
    const user = userEvent.setup();
    const onCloseMobileDrawer = vi.fn();

    render(
      <ProjectSidebar
        projects={sampleProjects}
        sessionsByProject={sampleSessions}
        standaloneSessions={[]}
        selectedProjectId="p1"
        openSessionIds={["s1"]}
        focusedSessionId="s1"
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
        onCloseMobileDrawer={onCloseMobileDrawer}
      />,
    );

    const closeBtn = screen.getByTestId("mobile-sidebar-close");
    await user.click(closeBtn);
    expect(onCloseMobileDrawer).toHaveBeenCalledTimes(1);

    // Switch to Recent view so session rows render immediately
    await user.click(screen.getByRole("button", { name: "Recent" }));
    const moreBtn = screen.getByTestId("sidebar-mobile-more-s1");
    await user.click(moreBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });
});
