import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CommandPalette from "./CommandPalette";
import type { Project, Session, SessionSearchHit } from "../types";
import { clonePresetToCustomTheme, DEFAULT_APPEARANCE } from "../themes";
import * as api from "../api";

vi.mock("../api", () => ({
  searchSessions: vi.fn().mockResolvedValue([]),
}));

const project: Project = {
  id: "p1",
  name: "Helix Core",
  description: "",
  instructions: "",
  working_dir: "C:\\dev\\helix-acp",
  default_agent_connection_id: null,
  default_config_options: "{}",
  permission_policy: "ask",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const quickSession: Session = {
  id: "qs1",
  project_id: null,
  title: "Quick Debug",
  agent_connection_id: null,
  acp_session_id: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

describe("CommandPalette", () => {
  it("filters and selects actions, projects, and chats", async () => {
    const user = userEvent.setup();
    const onSelectProject = vi.fn();
    const onSelectSession = vi.fn();
    const onNewQuickChat = vi.fn();
    const onOpenMemory = vi.fn();
    const onOpenMcpServers = vi.fn();
    const onOpenSettings = vi.fn();
    const onClose = vi.fn();

    render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={onSelectProject}
        onSelectSession={onSelectSession}
        onNewQuickChat={onNewQuickChat}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenMemory={onOpenMemory}
        onOpenMcpServers={onOpenMcpServers}
        onOpenSettings={onOpenSettings}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "Quick Debug");
    await user.click(screen.getByText("Quick Debug"));
    expect(onSelectSession).toHaveBeenCalledWith(quickSession);
    expect(onClose).toHaveBeenCalled();

    await user.clear(search);
    await user.type(search, "Helix Core");
    await user.click(screen.getByText("Helix Core"));
    expect(onSelectProject).toHaveBeenCalledWith("p1");

    await user.clear(search);
    await user.type(search, "Open Memory Explorer");
    await user.click(screen.getByText("Open Memory Explorer"));
    expect(onOpenMemory).toHaveBeenCalled();

    await user.clear(search);
    await user.type(search, "Configure MCP Servers");
    await user.click(screen.getByText("Configure MCP Servers"));
    expect(onOpenMcpServers).toHaveBeenCalled();

    await user.clear(search);
    await user.type(search, "Open Settings");
    await user.click(screen.getByText("Open Settings"));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("renders mobile close button and dvh-safe sizing", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Command palette" });
    expect(dialog.className).toContain("max-h-[90dvh]");

    const closeBtn = screen.getByRole("button", {
      name: "Close command palette",
    });
    expect(closeBtn.className).toContain("h-9");
    expect(closeBtn.className).toContain("w-9");
    await user.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the empty palette calm and reveals theme commands on search", async () => {
    const user = userEvent.setup();
    const onUpdateAppearance = vi.fn();
    const onOpenAppearanceSettings = vi.fn();
    const onClose = vi.fn();

    render(
      <CommandPalette
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        appearance={DEFAULT_APPEARANCE}
        systemPrefersDark={true}
        onUpdateAppearance={onUpdateAppearance}
        onOpenAppearanceSettings={onOpenAppearanceSettings}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");

    // Empty state: appearance entry point only, no theme flood
    expect(screen.getByText("Open Appearance Settings")).toBeInTheDocument();
    expect(screen.queryByText("Theme: Nord")).not.toBeInTheDocument();
    expect(screen.queryByText("Color Mode: System")).not.toBeInTheDocument();

    // Preset name search switches theme + polarity in one patch
    await user.type(search, "nord");
    await user.click(screen.getByText("Theme: Nord"));
    expect(onUpdateAppearance).toHaveBeenCalledWith({
      colorMode: "dark",
      darkPreset: "nord",
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Mode search marks the current mode "Active"
    await user.clear(search);
    await user.type(search, "mode");
    expect(screen.getByText("Active")).toBeInTheDocument();
    await user.click(screen.getByText("Color Mode: Light"));
    expect(onUpdateAppearance).toHaveBeenCalledWith({ colorMode: "light" });

    // Generic "theme" search reveals the full set
    await user.clear(search);
    await user.type(search, "theme");
    expect(screen.getByText("Theme: Tokyo Night")).toBeInTheDocument();
    expect(screen.getByText("Color Mode: System")).toBeInTheDocument();

    // Entry point opens Settings on the appearance tab
    await user.clear(search);
    await user.click(screen.getByText("Open Appearance Settings"));
    expect(onOpenAppearanceSettings).toHaveBeenCalled();
  });

  it("activates a theme command with the keyboard", async () => {
    const user = userEvent.setup();
    const onUpdateAppearance = vi.fn();
    const onClose = vi.fn();

    render(
      <CommandPalette
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        appearance={DEFAULT_APPEARANCE}
        systemPrefersDark={true}
        onUpdateAppearance={onUpdateAppearance}
        onOpenAppearanceSettings={vi.fn()}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "tokyo");
    await user.keyboard("{Enter}");
    expect(onUpdateAppearance).toHaveBeenCalledWith({
      colorMode: "dark",
      darkPreset: "tokyo-night",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides theme commands when appearance wiring is absent", async () => {
    const user = userEvent.setup();

    render(
      <CommandPalette
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "theme");
    expect(screen.queryByText("Theme: Nord")).not.toBeInTheDocument();
    expect(screen.queryByText("Color Mode: System")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Open Appearance Settings"),
    ).not.toBeInTheDocument();
  });

  it("reveals and activates saved custom themes on search", async () => {
    const user = userEvent.setup();
    const onUpdateAppearance = vi.fn();
    const onClose = vi.fn();
    const customTheme = clonePresetToCustomTheme("helix-oled", "Matrix Grid");

    render(
      <CommandPalette
        projects={[]}
        sessionsByProject={{}}
        standaloneSessions={[]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        appearance={DEFAULT_APPEARANCE}
        customThemes={[customTheme]}
        systemPrefersDark={true}
        onUpdateAppearance={onUpdateAppearance}
        onOpenAppearanceSettings={vi.fn()}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "matrix");
    expect(screen.getByText("Theme: Matrix Grid")).toBeInTheDocument();
    expect(screen.getByText("Custom · Dark")).toBeInTheDocument();

    await user.click(screen.getByText("Theme: Matrix Grid"));
    expect(onUpdateAppearance).toHaveBeenCalledWith({
      colorMode: "dark",
      darkPreset: customTheme.id,
      accentColor: "preset",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves the active chat to another project or Quick Chats via command palette", async () => {
    const user = userEvent.setup();
    const onMoveSessionToProject = vi.fn();
    const onClose = vi.fn();
    const secondProject: Project = {
      ...project,
      id: "p2",
      name: "Mobile App",
      working_dir: "C:\\dev\\mobile",
    };
    const activeProjectSession: Session = {
      id: "s1",
      project_id: "p1",
      title: "Fix login bug",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    render(
      <CommandPalette
        projects={[project, secondProject]}
        sessionsByProject={{ p1: [activeProjectSession], p2: [] }}
        standaloneSessions={[quickSession]}
        activeSession={activeProjectSession}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onMoveSessionToProject={onMoveSessionToProject}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "move");
    await user.click(screen.getByText("Move current chat to project..."));

    // Now in move-session picker mode: current project (Helix Core) is excluded
    const destSearch = screen.getByLabelText("Search destination project");
    expect(destSearch).toBeInTheDocument();
    expect(screen.queryByText("Helix Core")).not.toBeInTheDocument();
    expect(screen.getByText("Quick Chats")).toBeInTheDocument();
    expect(screen.getByText("Mobile App")).toBeInTheDocument();

    // Pressing Escape returns to main command palette instead of closing
    await user.keyboard("{Escape}");
    expect(
      screen.getByLabelText("Search commands, projects, and chats"),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Re-enter move mode and select Mobile App
    await user.click(screen.getByText("Move current chat to project..."));
    await user.click(screen.getByText("Mobile App"));
    expect(onMoveSessionToProject).toHaveBeenCalledWith(
      activeProjectSession,
      "p2",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("exposes Jump to next tab needing attention action with count and shortcut label", async () => {
    const user = userEvent.setup();
    const onJumpToNextAttentionTab = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    // Omitted when handler is not provided
    expect(
      screen.queryByText("Jump to next tab needing attention"),
    ).not.toBeInTheDocument();

    rerender(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onJumpToNextAttentionTab={onJumpToNextAttentionTab}
        attentionTabCount={2}
        attentionShortcutLabel="Ctrl+Shift+A"
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "attention");

    expect(
      screen.getByText("Jump to next tab needing attention"),
    ).toBeInTheDocument();
    expect(screen.getByText("2 tabs · Ctrl+Shift+A")).toBeInTheDocument();

    await user.click(screen.getByText("Jump to next tab needing attention"));
    expect(onJumpToNextAttentionTab).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("searches full message contents via FTS5, highlights snippets, and jumps to the matched message", async () => {
    const user = userEvent.setup();
    const onSelectSearchHit = vi.fn();
    const onClose = vi.fn();

    const hit: SessionSearchHit = {
      sessionId: "s-fts-1",
      sessionTitle: "TLS Migration",
      projectId: "p1",
      projectName: "Helix Core",
      messageId: "msg-42",
      messageRole: "assistant",
      snippet: "Use <<HL>>cert-manager<</HL>> with ClusterIssuer",
      matchKind: "message",
      rank: -1.5,
      createdAt: "2026-12-22T00:00:00Z",
    };
    vi.mocked(api.searchSessions).mockResolvedValueOnce([hit]);

    render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onSelectSearchHit={onSelectSearchHit}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(search, "cert-manager");

    await waitFor(() => {
      expect(api.searchSessions).toHaveBeenCalledWith("cert-manager", 20);
    });

    expect(await screen.findByText("Message Matches")).toBeInTheDocument();
    expect(screen.getByText("TLS Migration")).toBeInTheDocument();
    const mark = screen.getByText("cert-manager");
    expect(mark.tagName).toBe("MARK");

    await user.click(screen.getByText("TLS Migration"));
    expect(onSelectSearchHit).toHaveBeenCalledWith(hit);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("exposes New Project action, matches search keywords, and triggers callback + close", async () => {
    const user = userEvent.setup();
    const onNewProject = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    // Omitted when handler is not provided
    expect(screen.queryByText("New Project")).not.toBeInTheDocument();

    rerender(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewProject={onNewProject}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    // Visible in default ACTIONS list with subtitle
    expect(screen.getByText("New Project")).toBeInTheDocument();
    expect(
      screen.getByText("Create or open a workspace project"),
    ).toBeInTheDocument();

    const search = screen.getByLabelText("Search commands, projects, and chats");

    for (const keyword of ["new project", "create project", "add project"]) {
      await user.clear(search);
      await user.type(search, keyword);
      expect(screen.getByText("New Project")).toBeInTheDocument();
    }

    // Trigger via click
    await user.click(screen.getByText("New Project"));
    expect(onNewProject).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Trigger via Enter key
    await user.clear(search);
    await user.type(search, "create project");
    await user.keyboard("{Enter}");
    expect(onNewProject).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("exposes dynamic Simple / Advanced workspace mode action searchable by keywords", async () => {
    const user = userEvent.setup();
    const onChangeUiMode = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onClose={onClose}
      />,
    );

    // Omitted when handler is not provided
    expect(screen.queryByText("Switch to Simple Mode")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Switch to Advanced Mode"),
    ).not.toBeInTheDocument();

    // Advanced mode -> offers Switch to Simple Mode
    rerender(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        uiMode="advanced"
        onChangeUiMode={onChangeUiMode}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    for (const kw of [
      "simple mode",
      "advanced mode",
      "workspace mode",
      "switch mode",
    ]) {
      await user.clear(search);
      await user.type(search, kw);
      expect(screen.getByText("Switch to Simple Mode")).toBeInTheDocument();
    }

    await user.click(screen.getByText("Switch to Simple Mode"));
    expect(onChangeUiMode).toHaveBeenCalledWith("simple");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Simple mode -> offers Switch to Advanced Mode
    rerender(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        uiMode="simple"
        onChangeUiMode={onChangeUiMode}
        onClose={onClose}
      />,
    );

    for (const kw of [
      "simple mode",
      "advanced mode",
      "workspace mode",
      "switch mode",
    ]) {
      await user.clear(search);
      await user.type(search, kw);
      expect(screen.getByText("Switch to Advanced Mode")).toBeInTheDocument();
    }

    await user.click(screen.getByText("Switch to Advanced Mode"));
    expect(onChangeUiMode).toHaveBeenCalledWith("advanced");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("matches Import External Sessions by import/claude/codex/gemini/transcripts keywords and triggers onOpenImportSessions", async () => {
    const user = userEvent.setup();
    const onOpenImportSessions = vi.fn();
    const onClose = vi.fn();

    render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenImportSessions={onOpenImportSessions}
        onClose={onClose}
      />,
    );

    const search = screen.getByLabelText("Search commands, projects, and chats");
    for (const kw of ["import", "claude", "codex", "gemini", "transcripts", "history"]) {
      await user.clear(search);
      await user.type(search, kw);
      expect(screen.getByText("Import External Sessions")).toBeInTheDocument();
    }

    await user.click(screen.getByText("Import External Sessions"));
    expect(onOpenImportSessions).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("pads the desktop list, keeps primary labels untruncated, and exposes full subtitle tooltips", () => {
    render(
      <CommandPalette
        projects={[project]}
        sessionsByProject={{ p1: [] }}
        standaloneSessions={[quickSession]}
        onSelectProject={vi.fn()}
        onSelectSession={vi.fn()}
        onNewQuickChat={vi.fn()}
        onOpenAgents={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenIssues={vi.fn()}
        onOpenSettings={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const list = screen.getByTestId("command-palette-list");
    expect(list.className).toContain("overflow-auto");
    expect(list.className).toContain("pb-3");

    const issuesLabel = screen.getByText("Open Issues & Work Items");
    expect(issuesLabel.className).not.toContain("truncate");
    expect(issuesLabel.className).toContain("break-words");
    const rowHeader = issuesLabel.closest("button")?.firstElementChild;
    expect(rowHeader?.className).toContain("sm:flex-row");
    expect(rowHeader?.className).toContain("sm:justify-between");

    const subtitle = screen.getByText(
      "Browse and triage issues across all projects",
    );
    expect(subtitle).toHaveAttribute(
      "title",
      "Browse and triage issues across all projects",
    );
    expect(subtitle.className).toContain("truncate");
    expect(subtitle.className).toContain("sm:max-w-[180px]");
    expect(subtitle.className).not.toContain("max-w-[180px] shrink-0");

    // Simulated overflow shows the bottom fade + scroll cue and hides it again
    // once the list is scrolled to the end.
    Object.defineProperty(list, "scrollHeight", {
      configurable: true,
      value: 900,
    });
    Object.defineProperty(list, "clientHeight", {
      configurable: true,
      value: 320,
    });
    fireEvent.scroll(list);
    const fade = screen.getByTestId("command-palette-scroll-fade");
    expect(fade.className).toContain("helix-scroll-fade-bottom");
    expect(screen.getByTestId("command-palette-scroll-cue")).toHaveTextContent(
      "More results below",
    );
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      value: 580,
    });
    fireEvent.scroll(list);
    expect(
      screen.queryByTestId("command-palette-scroll-fade"),
    ).not.toBeInTheDocument();
  });

  it("uses short mobile copy, hides shortcut hints, stacks row metadata, and keeps full-width subtitles on narrow viewports", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("max-width: 639px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      render(
        <CommandPalette
          projects={[project]}
          sessionsByProject={{ p1: [] }}
          standaloneSessions={[quickSession]}
          onSelectProject={vi.fn()}
          onSelectSession={vi.fn()}
          onNewQuickChat={vi.fn()}
          onOpenAgents={vi.fn()}
          onOpenBackends={vi.fn()}
          onOpenIssues={vi.fn()}
          onJumpToNextAttentionTab={vi.fn()}
          attentionTabCount={4}
          attentionShortcutLabel="Ctrl+Shift+A"
          onClose={vi.fn()}
        />,
      );

      const search = screen.getByLabelText(
        "Search commands, projects, and chats",
      );
      expect(search).toHaveAttribute(
        "placeholder",
        "Search commands or chats...",
      );

      expect(screen.getByText("4 tabs")).toBeInTheDocument();
      expect(
        screen.queryByText("4 tabs · Ctrl+Shift+A"),
      ).not.toBeInTheDocument();
      const escHint = screen.getByText("Esc");
      expect(escHint.className).toContain("hidden");
      expect(escHint.className).toContain("sm:inline-block");

      const list = screen.getByTestId("command-palette-list");
      expect(list.className).toContain("pb-3");

      const issuesLabel = screen.getByText("Open Issues & Work Items");
      expect(issuesLabel.className).not.toContain("truncate");
      const rowHeader = issuesLabel.closest("button")?.firstElementChild;
      expect(rowHeader?.className).toContain("flex-col");
      expect(rowHeader?.className).toContain("sm:flex-row");

      const subtitle = screen.getByText(
        "Browse and triage issues across all projects",
      );
      expect(subtitle).toHaveAttribute(
        "title",
        "Browse and triage issues across all projects",
      );
      expect(subtitle.className.split(" ")).not.toContain("max-w-[180px]");
      expect(subtitle.className).toContain("sm:max-w-[180px]");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });
});
