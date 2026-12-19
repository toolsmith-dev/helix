import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SessionTabBar from "./SessionTabBar";
import type { AgentConnection, Project, Session } from "../types";

const projects: Project[] = [
  {
    id: "p1",
    name: "Helix Core",
    description: "",
    instructions: "",
    working_dir: "C:\\dev\\helix-acp",
    default_agent_connection_id: "a1",
    default_config_options: JSON.stringify({ model: "project-fallback-model" }),
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const agents: AgentConnection[] = [
  {
    id: "a1",
    name: "Devin Desktop",
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: JSON.stringify({ model: "agent-fallback-model" }),
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "a2",
    name: "Hermes (Remote HTTP Gateway)",
    transport: "hermes-gateway",
    config: "{}",
    is_default: true,
    default_config_options: JSON.stringify({ model: "DeepSeek-V4-Flash" }),
    created_at: "2026-01-01T00:00:00Z",
  },
];

const projectSession: Session = {
  id: "s1",
  project_id: "p1",
  title: "Very long refactor session title for tab hover test",
  agent_connection_id: null,
  acp_session_id: null,
  worktree_branch: "feat/tab-tooltips",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const quickChatSession: Session = {
  id: "s2",
  project_id: null,
  title: "Quick server check",
  agent_connection_id: null,
  acp_session_id: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

describe("SessionTabBar", () => {
  it("shows project, agent, live model, mode, and worktree branch on hover for a project tab", () => {
    render(
      <SessionTabBar
        openSessions={[projectSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{
          s1: {
            isLoading: false,
            hasPendingPermission: false,
            model: "SWE-2 Flash Medium",
            mode: "Code",
          },
        }}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    const tabButton = screen.getByRole("button", {
      name: projectSession.title,
    });
    fireEvent.mouseEnter(tabButton.parentElement!);

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent(projectSession.title);
    expect(tooltip).toHaveTextContent("Idle");
    expect(tooltip).toHaveTextContent("Helix Core");
    expect(tooltip).toHaveTextContent("feat/tab-tooltips");
    expect(tooltip).toHaveTextContent("Devin Desktop");
    expect(tooltip).toHaveTextContent("SWE-2 Flash Medium");
    expect(tooltip).toHaveTextContent("Code");
    expect(tabButton).toHaveAttribute("aria-describedby", tooltip.id);

    fireEvent.mouseLeave(tabButton.parentElement!);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("hides the horizontal scrollbar on the tab strip", () => {
    render(
      <SessionTabBar
        openSessions={[projectSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    const strip = screen.getByTestId("session-tab-strip");
    expect(strip.className).toContain("overflow-x-auto");
    expect(strip.className).toContain("no-scrollbar");
  });

  it("shows Quick chat, fallback model, and live status for a standalone tab", () => {
    const { rerender } = render(
      <SessionTabBar
        openSessions={[quickChatSession]}
        focusedSessionId={null}
        projects={projects}
        agentConnections={agents}
        sessionActivity={{
          s2: {
            isLoading: true,
            hasPendingPermission: false,
          },
        }}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    const tabButton = screen.getByRole("button", {
      name: quickChatSession.title,
    });
    fireEvent.mouseEnter(tabButton.parentElement!);

    let tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Quick chat");
    expect(tooltip).toHaveTextContent("Hermes (Remote HTTP Gateway)");
    expect(tooltip).toHaveTextContent("DeepSeek-V4-Flash");
    expect(tooltip).toHaveTextContent("Working…");

    rerender(
      <SessionTabBar
        openSessions={[quickChatSession]}
        focusedSessionId={null}
        projects={projects}
        agentConnections={agents}
        sessionActivity={{
          s2: {
            isLoading: true,
            hasPendingPermission: true,
          },
        }}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Needs approval");
  });

  it("invokes onSelectSession and onCloseSession when clicking tab and close button", async () => {
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const onCloseSession = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={onSelectSession}
        onCloseSession={onCloseSession}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: quickChatSession.title }),
    );
    expect(onSelectSession).toHaveBeenCalledWith(quickChatSession);

    await user.click(
      screen.getByRole("button", {
        name: `Close tab ${projectSession.title}`,
      }),
    );
    expect(onCloseSession).toHaveBeenCalledWith("s1");
  });

  it("closes a tab on middle-click and supports right-click context menu actions", async () => {
    const user = userEvent.setup();
    const onCloseSession = vi.fn();
    const onCloseManySessions = vi.fn();
    const thirdSession: Session = {
      ...quickChatSession,
      id: "s3",
      title: "Third tab",
    };

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession, thirdSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={onCloseSession}
        onCloseManySessions={onCloseManySessions}
      />,
    );

    const midTab = screen.getByRole("button", { name: quickChatSession.title });
    fireEvent(
      midTab.parentElement!,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(onCloseSession).toHaveBeenCalledWith("s2");

    // Right-click first tab -> Close tabs to the right
    const firstTab = screen.getByRole("button", { name: projectSession.title });
    fireEvent.contextMenu(firstTab.parentElement!, { clientX: 50, clientY: 20 });
    expect(screen.getByRole("menu", { name: "Tab actions" })).toBeInTheDocument();

    await user.click(
      screen.getByRole("menuitem", { name: "Close tabs to the right" }),
    );
    expect(onCloseManySessions).toHaveBeenCalledWith(["s2", "s3"]);

    // Right-click last tab -> Close tabs to the right is disabled; Close other tabs works
    const lastTab = screen.getByRole("button", { name: thirdSession.title });
    fireEvent.contextMenu(lastTab.parentElement!, { clientX: 200, clientY: 20 });
    expect(
      screen.getByRole("menuitem", { name: "Close tabs to the right" }),
    ).toBeDisabled();
    await user.click(
      screen.getByRole("menuitem", { name: "Close other tabs" }),
    );
    expect(onCloseManySessions).toHaveBeenCalledWith(["s1", "s2"]);

    // Right-click middle tab -> Close all tabs
    fireEvent.contextMenu(midTab.parentElement!, { clientX: 120, clientY: 20 });
    await user.click(screen.getByRole("menuitem", { name: "Close all tabs" }));
    expect(onCloseManySessions).toHaveBeenCalledWith(["s1", "s2", "s3"]);
  });

  it("omits status dots on idle tabs, shows them on active tabs, and triggers onNewTab", async () => {
    const user = userEvent.setup();
    const onNewTab = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{
          s1: { isLoading: false, hasPendingPermission: false },
          s2: { isLoading: true, hasPendingPermission: false },
        }}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
        onNewTab={onNewTab}
      />,
    );

    expect(screen.queryByTestId("tab-status-dot-s1")).not.toBeInTheDocument();
    expect(screen.getByTestId("tab-status-dot-s2")).toBeInTheDocument();

    const focusedTabEl = screen.getByRole("button", {
      name: projectSession.title,
    }).parentElement!;
    const unfocusedTabEl = screen.getByRole("button", {
      name: quickChatSession.title,
    }).parentElement!;
    expect(focusedTabEl.className).toContain("border-t-primary");
    expect(focusedTabEl.className).toContain("border-b-transparent");
    expect(focusedTabEl.className).toContain("bg-background");
    expect(unfocusedTabEl.className).toContain("border-b-border");

    await user.click(screen.getByRole("button", { name: "New chat tab" }));
    expect(onNewTab).toHaveBeenCalledTimes(1);
  });

  it("supports pointer drag-to-reorder tabs without firing onSelectSession", () => {
    const onSelectSession = vi.fn();
    const onReorderSessions = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={onSelectSession}
        onCloseSession={vi.fn()}
        onReorderSessions={onReorderSessions}
      />,
    );

    const firstTab = screen.getByRole("button", {
      name: projectSession.title,
    }).parentElement!;
    const secondTab = screen.getByRole("button", {
      name: quickChatSession.title,
    }).parentElement!;

    vi.spyOn(firstTab, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 140,
      top: 0,
      bottom: 36,
      width: 140,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    vi.spyOn(secondTab, "getBoundingClientRect").mockReturnValue({
      left: 140,
      right: 280,
      top: 0,
      bottom: 36,
      width: 140,
      height: 36,
      x: 140,
      y: 0,
      toJSON: () => {},
    });

    fireEvent.pointerDown(firstTab, { button: 0, clientX: 50, clientY: 18 });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 18 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 18 });

    expect(onReorderSessions).toHaveBeenCalledWith(0, 1);
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it("ignores touch pointer drag-reorder so touch swiping scrolls tabs and keeps close buttons touch-accessible", () => {
    const onReorderSessions = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
        onReorderSessions={onReorderSessions}
      />,
    );

    const firstTab = screen.getByRole("button", {
      name: projectSession.title,
    }).parentElement!;

    fireEvent.pointerDown(firstTab, {
      button: 0,
      clientX: 50,
      clientY: 18,
      pointerType: "touch",
    });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 18 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 18 });

    expect(onReorderSessions).not.toHaveBeenCalled();

    const closeBtn = screen.getByRole("button", {
      name: `Close tab ${quickChatSession.title}`,
    });
    expect(closeBtn.className).toContain("h-7");
    expect(closeBtn.className).toContain("w-7");
    expect(closeBtn.className).toContain("opacity-70");
    expect(closeBtn.className).toContain("md:opacity-0");
  });

  it("gives desktop tabs a uniform flex basis so they shrink evenly down to 50px", () => {
    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    const focusedTab = screen.getByRole("button", {
      name: projectSession.title,
    }).parentElement!;
    const inactiveTab = screen.getByRole("button", {
      name: quickChatSession.title,
    }).parentElement!;

    expect(focusedTab.className).toContain("md:flex-[0_1_200px]");
    expect(focusedTab.className).toContain("md:min-w-[50px]");
    expect(inactiveTab.className).toContain("md:flex-[0_1_200px]");
    expect(inactiveTab.className).toContain("md:min-w-[50px]");
  });

  it("auto-scrolls the focused tab into view when it is outside the visible strip", () => {
    const thirdSession: Session = {
      ...quickChatSession,
      id: "s3",
      title: "Offscreen active tab",
    };

    const { rerender } = render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession, thirdSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    const strip = screen.getByTestId("session-tab-strip");
    Object.defineProperty(strip, "clientWidth", {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(strip, "scrollWidth", {
      configurable: true,
      value: 700,
    });
    strip.scrollLeft = 0;

    const firstTab = screen.getByRole("button", {
      name: projectSession.title,
    }).parentElement!;
    const thirdTab = screen.getByRole("button", {
      name: thirdSession.title,
    }).parentElement!;
    Object.defineProperty(firstTab, "offsetLeft", {
      configurable: true,
      value: 0,
    });
    Object.defineProperty(firstTab, "offsetWidth", {
      configurable: true,
      value: 150,
    });
    Object.defineProperty(thirdTab, "offsetLeft", {
      configurable: true,
      value: 520,
    });
    Object.defineProperty(thirdTab, "offsetWidth", {
      configurable: true,
      value: 150,
    });

    // Focus off-screen tab to the right -> scrolls right
    rerender(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession, thirdSession]}
        focusedSessionId="s3"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );
    expect(strip.scrollLeft).toBe(378);

    // Focus off-screen tab to the left -> scrolls back left
    rerender(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession, thirdSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );
    expect(strip.scrollLeft).toBe(0);
  });

  it("shows scroll buttons and all-tabs dropdown only when overflowing, and supports wheel and chevron scrolling", async () => {
    const user = userEvent.setup();
    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    // Not overflowing initially
    expect(
      screen.queryByRole("button", { name: "Show all open tabs" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Scroll tabs left" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Scroll tabs right" }),
    ).not.toBeInTheDocument();

    const strip = screen.getByTestId("session-tab-strip");
    Object.defineProperty(strip, "clientWidth", {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(strip, "scrollWidth", {
      configurable: true,
      value: 900,
    });
    strip.scrollLeft = 0;

    fireEvent(window, new Event("resize"));

    expect(
      screen.getByRole("button", { name: "Show all open tabs" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Scroll tabs left" }),
    ).not.toBeInTheDocument();
    const scrollRightBtn = screen.getByRole("button", {
      name: "Scroll tabs right",
    });

    await user.click(scrollRightBtn);
    expect(strip.scrollLeft).toBe(225);
    expect(
      screen.getByRole("button", { name: "Scroll tabs left" }),
    ).toBeInTheDocument();

    // Vertical mouse wheel scrolls horizontally
    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    expect(strip.scrollLeft).toBe(345);

    await user.click(screen.getByRole("button", { name: "Scroll tabs left" }));
    expect(strip.scrollLeft).toBe(120);
  });

  it("opens the searchable all-open-tabs popover with status dot, filtering, switching, and closing", async () => {
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const onCloseSession = vi.fn();
    const onCloseManySessions = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{
          s2: { isLoading: true, hasPendingPermission: true },
        }}
        onSelectSession={onSelectSession}
        onCloseSession={onCloseSession}
        onCloseManySessions={onCloseManySessions}
      />,
    );

    const strip = screen.getByTestId("session-tab-strip");
    Object.defineProperty(strip, "clientWidth", {
      configurable: true,
      value: 200,
    });
    Object.defineProperty(strip, "scrollWidth", {
      configurable: true,
      value: 600,
    });
    fireEvent(window, new Event("resize"));

    // Status dot appears on the overflow trigger when a tab needs attention
    expect(screen.getByTestId("overflow-tabs-status-dot")).toBeInTheDocument();

    const trigger = screen.getByRole("button", { name: "Show all open tabs" });
    expect(trigger).toHaveTextContent("2");
    await user.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "All open tabs" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent(projectSession.title);
    expect(dialog).toHaveTextContent("Helix Core");
    expect(dialog).toHaveTextContent(quickChatSession.title);
    expect(dialog).toHaveTextContent("Quick chat");

    // Filter by project/title
    const filterInput = screen.getByLabelText("Filter open tabs");
    await user.type(filterInput, "Quick server");
    expect(dialog).not.toHaveTextContent(projectSession.title);
    expect(dialog).toHaveTextContent(quickChatSession.title);

    // Close a tab directly from the popover list
    await user.click(
      screen.getByRole("button", {
        name: `Close tab ${quickChatSession.title} from list`,
      }),
    );
    expect(onCloseSession).toHaveBeenCalledWith("s2");

    // Clear filter and select a tab
    await user.clear(filterInput);
    await user.click(
      within(dialog).getByRole("button", { name: /^Quick server check/i }),
    );
    expect(onSelectSession).toHaveBeenCalledWith(quickChatSession);
    expect(
      screen.queryByRole("dialog", { name: "All open tabs" }),
    ).not.toBeInTheDocument();
  });

  it("switches tabs when clicking anywhere on the tab container without firing on close button clicks", async () => {
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const onCloseSession = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{
          s2: { isLoading: true, hasPendingPermission: false },
        }}
        onSelectSession={onSelectSession}
        onCloseSession={onCloseSession}
      />,
    );

    const tabButton = screen.getByRole("button", {
      name: quickChatSession.title,
    });
    const tabContainer = tabButton.parentElement!;

    // Clicking the outer tab container (e.g. padding / empty space) switches tabs
    await user.click(tabContainer);
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenLastCalledWith(quickChatSession);

    // Clicking the status dot inside the tab also switches tabs
    await user.click(screen.getByTestId("tab-status-dot-s2"));
    expect(onSelectSession).toHaveBeenCalledTimes(2);

    // Clicking the title button itself switches tabs once (no double fire)
    await user.click(tabButton);
    expect(onSelectSession).toHaveBeenCalledTimes(3);

    // Clicking the close button closes without selecting the tab
    await user.click(
      screen.getByRole("button", { name: `Close tab ${quickChatSession.title}` }),
    );
    expect(onCloseSession).toHaveBeenCalledWith("s2");
    expect(onSelectSession).toHaveBeenCalledTimes(3);
  });

  it("marks secondary tabs mounted in a split/grid layout with a visible-pane indicator", () => {
    const thirdSession: Session = {
      id: "s3",
      project_id: null,
      title: "Background Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession, thirdSession]}
        focusedSessionId="s1"
        visibleSessionIds={["s1", "s2"]}
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
      />,
    );

    const focusedTab = document.querySelector('[data-session-id="s1"]')!;
    const visiblePaneTab = document.querySelector('[data-session-id="s2"]')!;
    const backgroundTab = document.querySelector('[data-session-id="s3"]')!;

    // Focused tab gets primary focus styling, not secondary pane indicator
    expect(focusedTab).not.toHaveAttribute("data-pane-visible");
    expect(screen.queryByTestId("tab-visible-dot-s1")).not.toBeInTheDocument();

    // Secondary visible pane gets dimmed indicator & dot
    expect(visiblePaneTab).toHaveAttribute("data-pane-visible", "true");
    expect(screen.getByTestId("tab-visible-dot-s2")).toBeInTheDocument();

    // Unmounted background tab has neither
    expect(backgroundTab).not.toHaveAttribute("data-pane-visible");
    expect(screen.queryByTestId("tab-visible-dot-s3")).not.toBeInTheDocument();
  });

  it("exposes Move to new window in the tab right-click menu", async () => {
    const user = userEvent.setup();
    const onDetachSession = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
        onDetachSession={onDetachSession}
      />,
    );

    const tabButton = screen.getByRole("button", {
      name: quickChatSession.title,
    });
    fireEvent.contextMenu(tabButton.parentElement!, {
      clientX: 120,
      clientY: 20,
    });

    await user.click(
      screen.getByRole("menuitem", { name: "Pop out to window" }),
    );
    expect(onDetachSession).toHaveBeenCalledWith(quickChatSession);
  });

  it("releases tab drag if primary mouse button is no longer pressed on pointermove", () => {
    const onReorderSessions = vi.fn();

    render(
      <SessionTabBar
        openSessions={[projectSession, quickChatSession]}
        focusedSessionId="s1"
        projects={projects}
        agentConnections={agents}
        sessionActivity={{}}
        onSelectSession={vi.fn()}
        onCloseSession={vi.fn()}
        onReorderSessions={onReorderSessions}
      />,
    );

    const firstTab = screen.getByRole("button", {
      name: projectSession.title,
    }).parentElement!;

    fireEvent.pointerDown(firstTab, {
      button: 0,
      buttons: 1,
      clientX: 50,
      clientY: 18,
    });
    // Simulate missed pointerup: pointermove arrives with buttons: 0
    fireEvent.pointerMove(window, { clientX: 200, clientY: 18, buttons: 0 });

    expect(onReorderSessions).not.toHaveBeenCalled();
    expect(document.body.style.cursor).not.toBe("grabbing");
  });
});
