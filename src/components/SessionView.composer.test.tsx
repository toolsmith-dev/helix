import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { getSessionDraft, setSessionDraftAttachments } from "../utils/sessionDrafts";
import { addPromptHistoryEntry } from "../utils/promptHistory";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import * as backend from "../backend";
import type { CaptainWorkstreamSummary, Project, Session, SessionConfigOption } from "../types";
import { FALLBACK_SKIP_REASONS } from "../types";
import { baseSession, resetSessionViewMocks, sampleOptions } from "./sessionViewTestHelpers";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
  };
});

vi.mock("../api", async () => {
  const { createSessionViewApiMock } = await import("./sessionViewTestHelpers");
  return createSessionViewApiMock();
});

describe("SessionView (composer)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
  });

  it("right-aligns the borderless model picker inside the toolbar right cluster ahead of voice and send", async () => {
    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await screen.findByPlaceholderText("Type a message...");
    const toolbar = screen.getByTestId("composer-bottom-toolbar");
    const rightCluster = within(toolbar).getByTestId(
      "composer-toolbar-right",
    );
    const modelCluster = within(rightCluster).getByTestId(
      "composer-model-cluster",
    );
    const pickerTrigger = within(modelCluster).getByTestId(
      "unified-model-picker-trigger",
    );
    expect(rightCluster.firstElementChild).toBe(modelCluster);
    expect(pickerTrigger.querySelector("svg.lucide-chevron-down")).toBeNull();

    const voiceBtn = within(rightCluster).getByRole("button", {
      name: "Voice input",
    });
    const sendBtn = within(rightCluster).getByRole("button", {
      name: "Send",
    });
    expect(
      pickerTrigger.compareDocumentPosition(voiceBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      voiceBtn.compareDocumentPosition(sendBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(rightCluster.lastElementChild).toContainElement(sendBtn);
  });

  it("supports keyboard navigation and search filtering in @file mention popup", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "src/App.tsx",
      "src/settings.ts",
      "README.md",
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "Check @");

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "src/App.tsx" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    await user.keyboard("{ArrowDown}{Enter}");
    expect(input).toHaveValue("Check @src/settings.ts ");
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Now test filtering via search box inside the popup
    await user.type(input, "and @");
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Filter workspace files" }),
      ).toBeInTheDocument();
    });

    const filterInput = screen.getByRole("textbox", {
      name: "Filter workspace files",
    });
    await user.type(filterInput, "readme");
    expect(
      screen.queryByRole("option", { name: "src/App.tsx" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "README.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.keyboard("{Enter}");
    expect(input).toHaveValue("Check @src/settings.ts and @README.md ");
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("supports keyboard navigation in / slash command popup without submitting form", async () => {
    const user = userEvent.setup();
    let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateHandler = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(promptUpdateHandler).toBeDefined();
    });

    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "availableCommands",
          commands: [
            { name: "plan", description: "Create a plan" },
            { name: "review", description: "Review code" },
          ],
        },
      });
    });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/");

    expect(screen.getByRole("option", { name: /\/plan/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.keyboard("{ArrowDown}{Enter}");
    expect(
      screen.getByRole("button", { name: "Remove command /review" }),
    ).toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("populates slash commands via listSessionAvailableCommands on connect", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "goal", description: "Run until finished" },
      { name: "compact", description: "Compact conversation" },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.listSessionAvailableCommands).toHaveBeenCalledWith("s1");
    });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/");

    expect(screen.getByRole("option", { name: /\/goal/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/compact/i })).toBeInTheDocument();
  });

  it("handles /btw locally without interrupting an in-flight prompt", async () => {
    const user = userEvent.setup();
    const onBtwQuestion = vi.fn().mockResolvedValue(undefined);
    let resolvePrompt!: () => void;
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-prior",
        session_id: "s1",
        role: "assistant",
        content: "Postgres defaults to port 5432.",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-busy",
      session_id: "s1",
      role: "user",
      content: "Long task",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        onBtwQuestion={onBtwQuestion}
      />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "Long task");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(
      /Working… type \/btw <question> for a side chat/i,
    );
    expect(busyInput).not.toBeDisabled();

    await user.type(busyInput, "/btw what port does postgres use?");
    await user.click(screen.getByRole("button", { name: "Ask side question" }));

    await waitFor(() => {
      expect(onBtwQuestion).toHaveBeenCalledWith({
        question: "what port does postgres use?",
        agentConnectionId: "a1",
        context: "Assistant: Postgres defaults to port 5432.",
      });
    });
    expect(api.cancelPrompt).not.toHaveBeenCalled();
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);

    resolvePrompt();
  });

  it("yields /btw to ACP agent when agent advertises btw, keeping /helix:btw local", async () => {
    const user = userEvent.setup();
    const onBtwQuestion = vi.fn().mockResolvedValue(undefined);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "btw", description: "Native agent side question" },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-native",
      session_id: "s1",
      role: "user",
      content: "/btw native question",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        onBtwQuestion={onBtwQuestion}
      />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await waitFor(() => {
      expect(api.listSessionAvailableCommands).toHaveBeenCalledWith("s1");
    });

    await user.type(input, "/");
    expect(
      screen.getByRole("option", { name: /\/helix:btw/i }),
    ).toBeInTheDocument();
    await user.keyboard("{Escape}");

    await user.clear(input);
    await user.type(input, "/btw native question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "/btw native question",
        undefined,
      );
    });
    expect(onBtwQuestion).not.toHaveBeenCalled();

    const readyInput = await screen.findByPlaceholderText("Type a message...");
    await user.type(readyInput, "/helix:btw local side question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(onBtwQuestion).toHaveBeenCalledWith({
        question: "local side question",
        agentConnectionId: "a1",
        context: undefined,
      });
    });
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("supports /model inline picker, direct /model <query>, /model with no args, and /effort <level>", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "OMP",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.connectAcpSession).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "lite/gpt-4o-mini",
        options: [
          { value: "lite/gpt-4o-mini", name: "GPT-4o mini" },
          { value: "lite/Kimi-K2.7", name: "Kimi K2.7" },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto" },
          { value: "high", name: "High" },
        ],
      },
    ]);
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "model", description: "Show current model selection" },
      { name: "switch", description: "Switch model for this session only" },
      { name: "effort", description: "Set reasoning effort" },
      { name: "compact", description: "Compact conversation" },
    ]);
    vi.mocked(api.setSessionConfigOption).mockImplementation(
      async (_sessionId, configId, value) => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: configId === "model" ? value : "lite/gpt-4o-mini",
          options: [
            { value: "lite/gpt-4o-mini", name: "GPT-4o mini" },
            { value: "lite/Kimi-K2.7", name: "Kimi K2.7" },
          ],
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: configId === "thinking" ? value : "auto",
          options: [
            { value: "auto", name: "Auto" },
            { value: "high", name: "High" },
          ],
        },
      ],
    );

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: "Model" });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/mo");

    const slashList = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    expect(slashList).toHaveTextContent("/model");
    expect(slashList).toHaveTextContent("Config");
    expect(slashList).not.toHaveTextContent("/switch");

    await user.click(screen.getByRole("option", { name: /\/model/ }));

    const modelOptionsList = await screen.findByRole("listbox", {
      name: "Model options",
    });
    expect(modelOptionsList).toHaveTextContent("Kimi K2.7");
    await user.click(screen.getByRole("option", { name: /Kimi K2\.7/ }));

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "model",
        "lite/Kimi-K2.7",
      );
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Direct /model <query>
    await user.type(input, "/model gpt-4o");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "model",
        "lite/gpt-4o-mini",
      );
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // /effort high -> thought_level config option
    await user.type(input, "/effort high");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "thinking",
        "high",
      );
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // /model with no args opens the Model dropdown menu
    await user.type(input, "/model");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Kimi K2.7")).toBeInTheDocument();
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("supports local /rename, /new, and /copy slash commands without calling sendPrompt", async () => {
    const user = userEvent.setup();
    const onNewSession = vi.fn();
    const onSessionUpdated = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: "s1",
        role: "assistant",
        content: "Last assistant answer",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.updateSessionTitle).mockResolvedValue({
      ...baseSession,
      title: "Custom Title",
    });

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        onSessionUpdated={onSessionUpdated}
        onNewSession={onNewSession}
      />,
    );

    await screen.findByText("Last assistant answer");
    const input = screen.getByPlaceholderText("Type a message...");

    await user.type(input, "/rename Custom Title");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(api.updateSessionTitle).toHaveBeenCalledWith("s1", "Custom Title");
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Custom Title" }),
      );
    });

    await user.type(input, "/copy");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Last assistant answer");
    });

    await user.type(input, "/new");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(onNewSession).toHaveBeenCalled();
    });

    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("supports /resume inline session picker and direct /resume <query>", async () => {
    const user = userEvent.setup();
    const onResumeSession = vi.fn();
    const prevSession = {
      ...baseSession,
      id: "s-prev",
      title: "Fix OAuth flow",
      updated_at: "2026-02-01T12:00:00Z",
    };
    const otherSession = {
      ...baseSession,
      id: "s-other",
      project_id: "p2",
      title: "Database schema",
      updated_at: "2026-01-15T12:00:00Z",
    };

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        resumableSessions={[baseSession, prevSession, otherSession]}
        onResumeSession={onResumeSession}
      />,
    );

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/res");

    const slashList = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    expect(slashList).toHaveTextContent("/resume");
    await user.click(screen.getByRole("option", { name: /\/resume/ }));

    const resumeList = await screen.findByRole("listbox", {
      name: "Resume sessions",
    });
    expect(resumeList).toHaveTextContent("Fix OAuth flow");
    expect(resumeList).toHaveTextContent("Current project");
    expect(resumeList).toHaveTextContent("Database schema");

    await user.click(screen.getByRole("option", { name: /Fix OAuth flow/ }));
    expect(onResumeSession).toHaveBeenCalledWith(prevSession);
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Direct /resume <query>
    await user.type(input, "/resume schema");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onResumeSession).toHaveBeenCalledWith(otherSession);
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("lists and imports external ACP sessions via /resume", async () => {
    const user = userEvent.setup();
    const onResumeSession = vi.fn();
    const importedSession = {
      ...baseSession,
      id: "s-imported",
      title: "CLI Session",
      acp_session_id: "acp-cli-1",
    };

    vi.mocked(api.listAgentAcpSessions).mockResolvedValue([
      {
        sessionId: "acp-cli-1",
        cwd: "C:\\dev\\helix-acp",
        title: "CLI Session",
        updatedAt: "2026-12-13T17:04:00Z",
      },
    ]);
    vi.mocked(api.importAcpSession).mockResolvedValue(importedSession);

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        resumableSessions={[baseSession]}
        onResumeSession={onResumeSession}
      />,
    );

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/resume ");

    const resumeList = await screen.findByRole("listbox", {
      name: "Resume sessions",
    });
    expect(resumeList).toHaveTextContent("CLI Session");
    expect(resumeList).toHaveTextContent("Antigravity");

    await user.click(screen.getByRole("option", { name: /CLI Session/ }));

    await waitFor(() => {
      expect(api.importAcpSession).toHaveBeenCalledWith({
        projectId: "p1",
        agentConnectionId: "a1",
        acpSessionId: "acp-cli-1",
        title: "CLI Session",
        cwd: "C:\\dev\\helix-acp",
      });
      expect(onResumeSession).toHaveBeenCalledWith(importedSession);
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("uploads arbitrary files via file input and sends them to createMessage and sendPrompt", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-file",
      session_id: "s1",
      role: "user",
      content: "[File: notes.txt] [File: report.pdf]",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    expect(fileInput.getAttribute("accept")).toBeNull();

    const txtFile = new File(["hello world"], "notes.txt", {
      type: "text/plain",
    });
    const pdfFile = new File(["%PDF-1.4"], "report.pdf", {
      type: "application/pdf",
    });

    await user.upload(fileInput, [txtFile, pdfFile]);

    await waitFor(() => {
      expect(screen.getByText("notes.txt")).toBeInTheDocument();
      expect(screen.getByText("report.pdf")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledWith(
        "s1",
        "user",
        "[File: notes.txt] [File: report.pdf]",
        [
          expect.objectContaining({
            kind: "file",
            mimeType: "text/plain",
            name: "notes.txt",
            size: 11,
          }),
          expect.objectContaining({
            kind: "file",
            mimeType: "application/pdf",
            name: "report.pdf",
            size: 8,
          }),
        ],
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "",
        [
          expect.objectContaining({
            kind: "file",
            mimeType: "text/plain",
            name: "notes.txt",
            size: 11,
          }),
          expect.objectContaining({
            kind: "file",
            mimeType: "application/pdf",
            name: "report.pdf",
            size: 8,
          }),
        ],
      );
    });
  });

  it("rejects files larger than 20 MB with an error message", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const hugeFile = new File(["x"], "huge.bin", {
      type: "application/octet-stream",
    });
    Object.defineProperty(hugeFile, "size", { value: 21 * 1024 * 1024 });

    await user.upload(fileInput, hugeFile);

    await waitFor(() => {
      expect(
        screen.getByText("File too large (max 20 MB): huge.bin"),
      ).toBeInTheDocument();
    });
  });

  it("attaches dropped files onto the composer", async () => {
    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const form = container.querySelector("form") as HTMLFormElement;
    const csvFile = new File(["a,b\n1,2\n"], "data.csv", {
      type: "text/csv",
    });

    fireEvent.dragOver(form, {
      dataTransfer: { types: ["Files"] },
    });
    fireEvent.drop(form, {
      dataTransfer: { files: [csvFile] },
    });

    await waitFor(() => {
      expect(screen.getByText("data.csv")).toBeInTheDocument();
    });
  });

  it("centers the composer on a new empty chat and docks it to the bottom after sending", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession)
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          id: "m-new",
          session_id: "s1",
          role: "user",
          content: "Hello",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-new",
      session_id: "s1",
      role: "user",
      content: "Hello",
      created_at: "2026-01-01T00:00:00Z",
    });

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        onBack={vi.fn()}
      />,
    );

    const composerWrapper = screen
      .getByTestId("composer-column")
      .closest("[data-centered]") as HTMLElement;
    await waitFor(() => {
      expect(composerWrapper).toHaveAttribute("data-centered", "true");
    });

    await user.type(screen.getByPlaceholderText("Type a message..."), "Hello");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(composerWrapper).toHaveAttribute("data-centered", "false");
    });
  });

  it("uses a multiline textarea composer where Shift+Enter inserts a newline and Enter submits", async () => {
    const user = userEvent.setup();
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.connectAcpSession).toHaveBeenCalled();
    });

    const composer = screen.getByPlaceholderText("Type a message...");
    expect(composer.tagName).toBe("TEXTAREA");

    await user.type(composer, "Line 1{Shift>}{Enter}{/Shift}Line 2");
    expect(composer).toHaveValue("Line 1\nLine 2");
    expect(api.sendPrompt).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "Line 1\nLine 2",
        undefined,
      );
    });
  });

  it("allows typing while ACP agent is connecting and keeps Send disabled until ready", async () => {
    const user = userEvent.setup();
    let resolveConnect!: (opts: SessionConfigOption[]) => void;
    vi.mocked(api.connectAcpSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composer = screen.getByPlaceholderText("Type a message...");
    expect(composer).not.toBeDisabled();

    await user.type(composer, "Draft while loading");
    expect(composer).toHaveValue("Draft while loading");

    const sendBtn = screen.getByRole("button", { name: "Send" });
    expect(sendBtn).toBeDisabled();

    await act(async () => {
      resolveConnect(sampleOptions);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Send" })).not.toBeDisabled();
    });
  });

  describe("mobile compact composer", () => {
    const originalMatchMedia = window.matchMedia;

    function mockMobileViewport(matches: boolean) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("767px") ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }

    beforeEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it("starts in compact mode on mobile viewports and expands on tap/focus", async () => {
      mockMobileViewport(true);
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "true");
        expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Collapse composer" })).not.toBeInTheDocument();

        const expandBtn = screen.getByRole("button", { name: "Expand composer" });
        fireEvent.click(expandBtn);

        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(document.activeElement).toBe(textarea);
        expect(screen.getByRole("button", { name: "Attach files" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Session MCP servers" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Collapse composer" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("stays expanded with draft content or open popover and collapses when empty", async () => {
      mockMobileViewport(true);
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "true");

        // Focusing textarea expands composer
        fireEvent.focus(textarea);
        expect(form).toHaveAttribute("data-composer-compact", "false");

        // Typing draft content keeps it expanded even after blur
        fireEvent.change(textarea, { target: { value: "Draft message" } });
        fireEvent.blur(textarea, { relatedTarget: document.body });
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(screen.getByRole("button", { name: "Collapse composer" })).toBeDisabled();

        // Clearing draft and opening MCP menu keeps composer expanded on blur
        fireEvent.change(textarea, { target: { value: "" } });
        fireEvent.click(screen.getByRole("button", { name: "Session MCP servers" }));
        expect(screen.getByText("Chat MCP Servers")).toBeInTheDocument();
        fireEvent.blur(textarea, { relatedTarget: document.body });
        expect(form).toHaveAttribute("data-composer-compact", "false");

        // Clicking explicit Collapse button closes menu and collapses back to compact
        fireEvent.click(screen.getByRole("button", { name: "Collapse composer" }));
        expect(form).toHaveAttribute("data-composer-compact", "true");
        expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();

        // Re-expanding and blurring while empty collapses cleanly
        fireEvent.focus(textarea);
        expect(form).toHaveAttribute("data-composer-compact", "false");
        fireEvent.blur(textarea, { relatedTarget: document.body });
        expect(form).toHaveAttribute("data-composer-compact", "true");
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("keeps only the disabled Send/Queue button inside compact mobile composer and puts Stop on the docked working status bar above it", async () => {
      mockMobileViewport(true);
      let resolveCancel!: () => void;
      vi.mocked(api.cancelPrompt).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveCancel = resolve;
          }),
      );
      try {
        render(
          <SessionView
            session={baseSession}
            initialIsLoading
            onBack={vi.fn()}
          />,
        );

        const textarea = await screen.findByPlaceholderText(/Working…/i);
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "true");

        const workingBar = screen.getByTestId("working-status-bar");
        expect(workingBar.nextElementSibling).toBe(form);

        // Stop lives on the docked working status bar above the composer — never inside <form>
        const stopBtn = within(workingBar).getByTestId("composer-stop-btn");
        expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
        expect(stopBtn).toBeEnabled();
        expect(stopBtn).toHaveAttribute("aria-label", "Stop generation");
        expect(stopBtn).toHaveTextContent("Stop");

        // Composer keeps only the muted disabled Send/Queue button
        const queueBtn = within(form).getByTestId("composer-queue-submit-btn");
        expect(queueBtn).toBeDisabled();
        expect(queueBtn).toHaveAttribute("aria-label", "Queue next message");

        // Expanding mobile composer while busy still keeps Stop out of <form>
        fireEvent.focus(textarea);
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
        expect(within(form).getByTestId("composer-queue-submit-btn")).toBeDisabled();

        // Typing in mobile expanded composer enables Queue without adding Stop to <form>
        fireEvent.change(textarea, { target: { value: "Queued mobile note" } });
        expect(within(form).getByTestId("composer-queue-submit-btn")).toBeEnabled();
        expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();

        // Clicking Stop on the working status bar enters Stopping… state and calls cancelPrompt
        fireEvent.click(stopBtn);
        expect(stopBtn).toBeDisabled();
        expect(stopBtn).toHaveAttribute("aria-label", "Stopping generation");
        expect(stopBtn).toHaveTextContent("Stopping…");
        await waitFor(() => {
          expect(api.cancelPrompt).toHaveBeenCalledWith(baseSession.id);
        });
        await act(async () => {
          resolveCancel();
        });
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("keeps full composer expanded on desktop and preserves inactive tile behavior", async () => {
      mockMobileViewport(false);
      try {
        const { unmount } = render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(screen.getByRole("button", { name: "Attach files" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Expand composer" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Collapse composer" })).not.toBeInTheDocument();

        unmount();

        // Split-pane inactive tile remains unaffected
        render(
          <SessionView
            session={baseSession}
            compact={true}
            isFocused={false}
            onBack={vi.fn()}
          />,
        );
        const tileTextarea = await screen.findByPlaceholderText("Reply to New chat...");
        const tileForm = tileTextarea.closest("form")!;
        expect(tileForm).toHaveAttribute("data-composer-compact", "false");
        expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Expand composer" })).not.toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });
  });

  describe("source control /link, /pr, and !macros", () => {
    it("autocompletes and links an issue via /link", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getProjectSourceControl).mockResolvedValue({
        projectId: "p1",
        provider: "github",
        host: "github.com",
        repoPath: "org/repo",
        issueScope: "org/repo",
        defaultBranch: "main",
        autoDetected: true,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00Z",
      });
      vi.mocked(api.listIssues).mockResolvedValue({
        items: [
          {
            provider: "github",
            key: "42",
            displayKey: "#42",
            title: "Fix sidebar timestamp",
            state: "open",
            stateCategory: "open",
            url: "https://github.com/org/repo/issues/42",
            author: { login: "alice" },
            assignees: [],
            labels: [],
            commentCount: 0,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
        hasMore: false,
        capabilities: {
          create: true,
          comment: true,
          setState: true,
          labels: true,
          workItemTypes: false,
          linkedPullRequests: true,
        },
      });
      vi.mocked(api.listPullRequests).mockResolvedValue({
        items: [],
        hasMore: false,
        capabilities: {
          create: true,
          comment: true,
          review: true,
          merge: true,
          diff: true,
          checks: true,
          draft: true,
        },
      });
      vi.mocked(api.linkSessionSourceControlItem).mockResolvedValue({
        id: "link-1",
        sessionId: "s1",
        linkType: "issue",
        provider: "github",
        host: "github.com",
        scope: "org/repo",
        itemKey: "42",
        title: "Fix sidebar timestamp",
        url: "https://github.com/org/repo/issues/42",
        state: "open",
        linkSource: "manual",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);

      await user.type(input, "/link side");
      const option = await screen.findByRole("option", {
        name: /#42.*Fix sidebar timestamp/i,
      });
      await user.click(option);

      await waitFor(() => {
        expect(api.linkSessionSourceControlItem).toHaveBeenCalledWith(
          "s1",
          "issue",
          "github",
          "github.com",
          "org/repo",
          "42",
          "Fix sidebar timestamp",
          "https://github.com/org/repo/issues/42",
          "open",
        );
      });
      expect(
        await screen.findByText(/Linked #42: Fix sidebar timestamp/i),
      ).toBeInTheDocument();
    });

    it("creates a pull request via /pr and includes linked issue Closes line", async () => {
      const user = userEvent.setup();
      vi.mocked(api.pushSessionGitBranch).mockResolvedValue("feat/my-branch");
      vi.mocked(api.getProjectSourceControl).mockResolvedValue({
        projectId: "p1",
        provider: "github",
        host: "github.com",
        repoPath: "org/repo",
        issueScope: "org/repo",
        defaultBranch: "main",
        autoDetected: true,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00Z",
      });
      vi.mocked(api.listSessionSourceControlLinks).mockResolvedValue([
        {
          id: "l1",
          sessionId: "s1",
          linkType: "issue",
          provider: "github",
          host: "github.com",
          scope: "org/repo",
          itemKey: "7",
          title: "Issue 7",
          url: "https://github.com/org/repo/issues/7",
          state: "open",
          linkSource: "manual",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ]);
      vi.mocked(api.createPullRequest).mockResolvedValue({
        provider: "github",
        number: 99,
        title: "Add slash PR command",
        state: "open",
        isDraft: false,
        headBranch: "feat/my-branch",
        baseBranch: "main",
        url: "https://github.com/org/repo/pull/99",
        author: { login: "alice" },
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);

      await user.type(input, "/pr Add slash PR command{Enter}");

      await waitFor(() => {
        expect(api.createPullRequest).toHaveBeenCalledWith(
          "p1",
          {
            title: "Add slash PR command",
            body: "Closes #7",
            headBranch: "feat/my-branch",
            baseBranch: "main",
            isDraft: false,
          },
          "s1",
        );
      });
      expect(
        await screen.findByText(/Created PR #99: Add slash PR command/i),
      ).toBeInTheDocument();
    });

    it("attaches !macro as a chip and expands it with appended text on send", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listChatMacros).mockResolvedValue([
        {
          id: "m1",
          trigger: "mergerelease",
          description: "Merge & tag",
          template: "commit merge and tag for release",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);

      await user.type(input, "!merge");
      expect(
        await screen.findByRole("option", { name: /!mergerelease/i }),
      ).toBeInTheDocument();

      // Selecting from autocomplete with Tab attaches a compact chip and keeps focus in composer
      await user.keyboard("{Tab}");
      expect(
        screen.getByRole("button", { name: /Remove macro !mergerelease/i }),
      ).toBeInTheDocument();
      expect(input).toHaveValue("");
      expect(input).toHaveFocus();

      // User can immediately continue typing without clicking back into the input
      await user.keyboard("for v0.1.46{Enter}");

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalledWith(
          "s1",
          "user",
          expect.stringContaining("<!--HELIX_CHAT_BADGES:"),
        );
      });
      const calls = vi.mocked(api.createMessage).mock.calls;
      const persistedArg = calls[calls.length - 1]?.[2];
      expect(persistedArg).toContain('"trigger":"mergerelease"');
      expect(persistedArg).toContain(
        '"expandedText":"commit merge and tag for release\\n\\nfor v0.1.46"',
      );
      expect(persistedArg?.endsWith("\nfor v0.1.46")).toBe(true);
    });

    it("keeps focus in the composer (not Attach files) after Tab-selecting a macro or slash command, even on repeated Tab", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listChatMacros).mockResolvedValue([
        {
          id: "m1",
          trigger: "mergerelease",
          description: "Merge & tag",
          template: "commit merge and tag for release",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);
      const attachBtn = screen.getByRole("button", { name: "Attach files" });

      await user.type(input, "!merge");
      expect(
        await screen.findByRole("option", { name: /!mergerelease/i }),
      ).toBeInTheDocument();

      // Accept macro with Tab, then immediately fire a repeat/double Tab
      await user.keyboard("{Tab}{Tab}");
      expect(
        screen.getByRole("button", { name: /Remove macro !mergerelease/i }),
      ).toBeInTheDocument();
      expect(input).toHaveFocus();
      expect(attachBtn).not.toHaveFocus();

      // Pressing Enter immediately sends the message rather than triggering Attach files
      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalled();
      });

      // Slash command Tab completion also keeps focus inside the composer
      await user.type(input, "/ren");
      expect(
        await screen.findByRole("option", { name: /\/rename/i }),
      ).toBeInTheDocument();
      await user.keyboard("{Tab}");
      expect(input).toHaveValue("/rename ");
      expect(input).toHaveFocus();
      expect(attachBtn).not.toHaveFocus();
    });

    it("groups consecutive persisted tool calls into a single expandable line", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-u1",
          session_id: "s1",
          role: "user",
          content: "commit changes and tag for release",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "m-t1",
          session_id: "s1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-1",
            name: "run_command",
            title: "git status",
            kind: "execute",
            status: "completed",
            command: "git status",
            output: "clean",
          }),
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: "m-t2",
          session_id: "s1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-2",
            name: "read_file",
            title: "package.json",
            kind: "read",
            status: "completed",
            command: "package.json",
            output: '{"version":"1.0.0"}',
          }),
          created_at: "2026-01-01T00:00:02Z",
        },
        {
          id: "m-t3",
          session_id: "s1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-3",
            name: "edit_file",
            title: "Cargo.toml",
            kind: "edit",
            status: "completed",
            command: "Cargo.toml",
            output: "updated",
          }),
          created_at: "2026-01-01T00:00:03Z",
        },
        {
          id: "m-a1",
          session_id: "s1",
          role: "assistant",
          content: "All changes committed and tagged.",
          created_at: "2026-01-01T00:00:04Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      // Collapsed by default: shows generic group count, hides individual calls
      const groupBtn = await screen.findByRole("button", {
        name: /Used 3 tools/i,
      });
      expect(screen.queryByText(/run_command: git status/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/read_file: package\.json/i)).not.toBeInTheDocument();

      // Expanding reveals individual tool calls
      await user.click(groupBtn);
      const firstToolBtn = screen.getByRole("button", {
        name: /run_command: git status/i,
      });
      expect(firstToolBtn).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /read_file: package\.json/i }),
      ).toBeInTheDocument();

      // Expanding an individual tool call shows its command & output
      await user.click(firstToolBtn);
      expect(screen.getByText("clean")).toBeInTheDocument();
    });
  });

  describe("Agent Skills $ picker and sent chat chips", () => {
    it("opens dedicated $ picker, attaches a skill chip, sends /skill args, and renders compact chips in feed", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listAgentSkills).mockResolvedValue([
        {
          skillKey: "project:agents:code-review",
          name: "code-review",
          description: "Review pull request diffs carefully",
          scope: "project",
          source: "agents",
          isWritable: true,
          enabled: true,
          shadowedBy: null,
          filePath: "/repo/.agents/skills/code-review/SKILL.md",
          baseDir: "/repo/.agents/skills/code-review",
          paths: [],
          metadata: {},
          disableModelInvocation: false,
          resources: { scripts: [], references: [], assets: [] },
          warnings: [],
        },
        {
          skillKey: "global:agents:disabled-one",
          name: "disabled-one",
          description: "Should not appear",
          scope: "global",
          source: "agents",
          isWritable: true,
          enabled: false,
          shadowedBy: null,
          filePath: "/home/.agents/skills/disabled-one/SKILL.md",
          baseDir: "/home/.agents/skills/disabled-one",
          paths: [],
          metadata: {},
          disableModelInvocation: false,
          resources: { scripts: [], references: [], assets: [] },
          warnings: [],
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = await screen.findByPlaceholderText(
        "Type a message...",
      );
      await user.type(textarea, "$code");

      const skillOption = await screen.findByRole("option", {
        name: /\$code-review/i,
      });
      expect(within(skillOption).getByText("Project")).toBeInTheDocument();
      expect(
        screen.queryByRole("option", { name: /\$disabled-one/i }),
      ).not.toBeInTheDocument();

      await user.click(skillOption);
      expect(
        screen.getByRole("button", { name: /Remove skill \$code-review/i }),
      ).toBeInTheDocument();
      expect(textarea).toHaveValue("");

      await user.type(textarea, "check auth.rs{Enter}");

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalledWith(
          "s1",
          "user",
          expect.stringContaining('"name":"code-review"'),
        );
      });
      const calls = vi.mocked(api.createMessage).mock.calls;
      const persisted = calls[calls.length - 1]?.[2];
      expect(persisted?.endsWith("\ncheck auth.rs")).toBe(true);
    });

    it("renders sent macro and skill chips cleanly and expands macro text on click", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-badges-1",
          session_id: "s1",
          role: "user",
          content:
            '<!--HELIX_CHAT_BADGES:{"skill":{"name":"code-review","description":"Review diffs"},"macros":[{"trigger":"tellmeajoke","description":"Tell a funny joke","expandedText":"Tell me a very long funny joke about south africa"}]}-->\nsouth africa',
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      expect(await screen.findByText("$code-review")).toBeInTheDocument();
      const macroBtn = screen.getByRole("button", { name: /!tellmeajoke/i });
      expect(macroBtn).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByText("south africa")).toBeInTheDocument();
      // Full expanded macro template is hidden until clicked
      expect(
        screen.queryByText(
          "Tell me a very long funny joke about south africa",
        ),
      ).not.toBeInTheDocument();

      await user.click(macroBtn);
      expect(macroBtn).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.getByText("Tell me a very long funny joke about south africa"),
      ).toBeInTheDocument();
    });

    it("opens / slash autocomplete when prepending to existing text, attaches a command pill, and renders it as a pill when sent", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
        { name: "swarm", description: "Launch parallel workers" },
        { name: "plan", description: "Create a plan first" },
      ]);
      const storedMessages: Array<{
        id: string;
        session_id: string;
        role: "user" | "assistant";
        content: string;
        created_at: string;
      }> = [];
      vi.mocked(api.listMessagesForSession).mockImplementation(
        async () => [...storedMessages],
      );
      vi.mocked(api.createMessage).mockImplementation(
        async (_sid, role, content) => {
          const msg = {
            id: `msg-${storedMessages.length + 1}`,
            session_id: "s1",
            role: role as "user" | "assistant",
            content,
            created_at: "2026-01-01T00:00:00Z",
          };
          storedMessages.push(msg);
          return msg;
        },
      );

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      // Wait for availableCommands to load
      await waitFor(() => {
        expect(api.listSessionAvailableCommands).toHaveBeenCalled();
      });

      // User already typed a prompt, then moves cursor to the beginning and types "/sw "
      await user.type(composer, "Audit this repository");
      composer.setSelectionRange(0, 0);
      fireEvent.click(composer);
      await user.type(composer, "/sw", { initialSelectionStart: 0, initialSelectionEnd: 0 });

      const swarmOption = await screen.findByRole("option", {
        name: /\/swarm/i,
      });
      await user.click(swarmOption);

      // /swarm is attached as a removable pill and the existing prompt text is preserved
      expect(
        screen.getByRole("button", { name: "Remove command /swarm" }),
      ).toBeInTheDocument();
      expect(composer.value).toBe("Audit this repository");

      // Send the message -> ACP receives "/swarm Audit this repository" and bubble renders /swarm pill
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s1",
          "/swarm Audit this repository",
          undefined,
        );
      });

      // Persisted user message renders the /swarm pill and clean prompt text
      expect(await screen.findByText("/swarm")).toBeInTheDocument();
      expect(screen.getByText("Audit this repository")).toBeInTheDocument();
    });

    it("opens the image preview lightbox when clicking a pasted image attachment in the composer before sending", async () => {
      const user = userEvent.setup();
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = await screen.findByPlaceholderText("Type a message...");
      const file = new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", {
        type: "image/png",
      });

      fireEvent.paste(composer, {
        clipboardData: {
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => file,
            },
          ],
        },
      });

      const previewBtn = await screen.findByRole("button", {
        name: "Preview pasted.png",
      });
      await user.click(previewBtn);

      const dialog = await screen.findByRole("dialog", {
        name: "pasted.png",
      });
      expect(dialog).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Close image preview" }),
      );
      expect(
        screen.queryByRole("dialog", { name: "pasted.png" }),
      ).not.toBeInTheDocument();
    });

    it("clears running liveSubagents and stops loading activity when sendPrompt rejects with no persisted error message", async () => {
      const user = userEvent.setup();
      let promptUpdateHandler: ((event: { payload: Record<string, unknown> }) => void) | null =
        null;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as unknown as (event: {
            payload: Record<string, unknown>;
          }) => void;
        }
        return () => {};
      });

      let rejectPrompt!: (err: Error) => void;
      vi.mocked(api.sendPrompt).mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectPrompt = reject;
          }),
      );
      vi.mocked(api.getSessionLiveState).mockResolvedValue({
        sessionId: "s1",
        isRunning: false,
        startedAtMs: 0,
        streamingText: "",
        streamingThought: "",
        toolCalls: [],
        subagents: [],
        plan: [],
        compactions: [],
      });
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "u1",
          session_id: "s1",
          role: "user",
          content: "Spawn helper",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

      const onActivityChange = vi.fn();
      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          onActivityChange={onActivityChange}
        />,
      );

      const composer = await screen.findByPlaceholderText("Type a message...");
      await user.type(composer, "Spawn helper");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalled();
      });

      // Emit a running subagent update during the turn
      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "subagentUpdate",
            subagent: {
              sessionId: "child-err-1",
              title: "Helper",
              status: "running",
            },
          },
        });
      });

      // Reject sendPrompt without an error/assistant message in DB
      await act(async () => {
        rejectPrompt(new Error("Transport closed"));
      });

      await waitFor(() => {
        const lastCall =
          onActivityChange.mock.calls[onActivityChange.mock.calls.length - 1]?.[0];
        expect(lastCall).toMatchObject({
          isLoading: false,
          isPromptLoading: false,
        });
      });
    });

    it("preserves completed tool call status when a partial tool_call_update arrives without status", async () => {
      let promptUpdateHandler: ((event: { payload: Record<string, unknown> }) => void) | null =
        null;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as unknown as (event: {
            payload: Record<string, unknown>;
          }) => void;
        }
        return () => {};
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await screen.findByPlaceholderText("Type a message...");

      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-partial-1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "completed",
            command: JSON.stringify({
              Role: "Audit Worker",
              TypeName: "research",
              Prompt: "Check files",
            }),
          },
        });
        // Out-of-order / partial update with empty status and pending status
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-partial-1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "",
          },
        });
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-partial-1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "pending",
          },
        });
      });

      // The subagent status indicator should NOT show any running count
      await waitFor(() => {
        expect(screen.queryByText(/1 running/i)).not.toBeInTheDocument();
      });
    });

    it("stops polling readSwarmMembers when idle and all swarm members are waiting or completed", async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(api.listMessagesForSession).mockResolvedValue([
          {
            id: "m-swarm",
            session_id: "s1",
            role: "tool",
            content: JSON.stringify({
              toolCallId: "tc-swarm-idle",
              name: "swarm",
              title: "swarm",
              status: "completed",
              command: JSON.stringify({
                action: "add",
                name: "backend",
                brief: "Audit",
              }),
            }),
            created_at: "2026-01-01T00:00:00Z",
          },
        ]);
        vi.mocked(api.readSwarmMembers).mockResolvedValue([
          {
            name: "backend",
            role: "worker",
            conversationId: "conv-backend-1",
            status: "waiting",
          },
        ]);

        render(
          <SessionView
            session={{ ...baseSession, acp_session_id: "acp-root-idle" }}
            onBack={vi.fn()}
          />,
        );

        // Flush initial effects & microtasks
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        const initialCalls = vi.mocked(api.readSwarmMembers).mock.calls.length;
        expect(initialCalls).toBeGreaterThanOrEqual(1);

        // Advance past the single 1500ms post-idle late-flush re-poll
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        const afterLateFlushCalls =
          vi.mocked(api.readSwarmMembers).mock.calls.length;

        // Advancing another 15s should NOT trigger any further polling
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15000);
        });
        expect(vi.mocked(api.readSwarmMembers).mock.calls.length).toBe(
          afterLateFlushCalls,
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("voice dictation visibility", () => {
    it("shows the voice input button in the desktop app and hides it in a web browser", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      expect(
        await screen.findByRole("button", { name: "Voice input" }),
      ).toBeInTheDocument();
      unmount();

      vi.mocked(backend.isTauriEnv).mockReturnValue(false);
      const origMediaDevices = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: undefined,
      });
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);
        await screen.findByRole("textbox");
        expect(
          screen.queryByRole("button", { name: "Voice input" }),
        ).not.toBeInTheDocument();

        // Without a voice button, the picker is the last interactive control before submit
        const rightCluster = screen.getByTestId("composer-toolbar-right");
        const modelCluster = within(rightCluster).getByTestId(
          "composer-model-cluster",
        );
        const pickerTrigger = within(modelCluster).getByTestId(
          "unified-model-picker-trigger",
        );
        expect(pickerTrigger.querySelector("svg.lucide-chevron-down")).toBeNull();
        expect(within(rightCluster).getAllByRole("button")).toEqual([
          pickerTrigger,
          within(rightCluster).getByRole("button", { name: "Send" }),
        ]);
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
        vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      }
    });

    it("unlocks voice on Mobile/Web PWA when getUserMedia is available and backend voice is enabled", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(false);
      const getUserMediaMock = vi.fn();
      const origMediaDevices = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: getUserMediaMock },
      });
      vi.mocked(api.getVoiceStatus).mockResolvedValueOnce({
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
        installed: true,
        loaded: false,
        downloading: false,
        downloadedBytes: 670_000_000,
        totalBytes: 670_000_000,
        sizeOnDiskBytes: 670_000_000,
        modelDir: "/tmp/models",
      });
      vi.mocked(api.voicePrewarm).mockClear();

      try {
        const { unmount } = render(
          <SessionView session={baseSession} onBack={vi.fn()} />,
        );
        expect(
          await screen.findByRole("button", { name: "Voice input" }),
        ).toBeInTheDocument();
        await act(async () => {
          await Promise.resolve();
        });
        // Unlocking voice must never prewarm, touch the microphone, or trigger downloads
        expect(api.voicePrewarm).not.toHaveBeenCalled();
        expect(getUserMediaMock).not.toHaveBeenCalled();
        expect(api.downloadVoiceModel).not.toHaveBeenCalled();
        unmount();

        // When backend voice is unavailable, stay hidden
        vi.mocked(api.getVoiceStatus).mockRejectedValueOnce(
          new Error("voice disabled"),
        );
        render(<SessionView session={baseSession} onBack={vi.fn()} />);
        await screen.findByRole("textbox");
        await waitFor(() => {
          expect(api.getVoiceStatus).toHaveBeenCalled();
        });
        expect(
          screen.queryByRole("button", { name: "Voice input" }),
        ).not.toBeInTheDocument();
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
        vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      }
    });

    it("does not prewarm voice on composer mount when voicePrewarmModel is off by default", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(api.voicePrewarm).mockClear();
      vi.mocked(api.downloadVoiceModel).mockClear();

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await screen.findByRole("button", { name: "Voice input" });
      await act(async () => {
        await Promise.resolve();
      });

      expect(api.voicePrewarm).not.toHaveBeenCalled();
      expect(api.downloadVoiceModel).not.toHaveBeenCalled();
      expect(api.voiceStreamStart).not.toHaveBeenCalled();
    });

    it("prewarms voice once on composer mount when voicePrewarmModel is enabled without touching the microphone or downloading", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(api.voicePrewarm).mockClear();
      vi.mocked(api.downloadVoiceModel).mockClear();
      const getUserMediaMock = vi.fn();
      const origMediaDevices = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: getUserMediaMock },
      });

      try {
        render(
          <SessionView
            session={baseSession}
            onBack={vi.fn()}
            settings={{ ...DEFAULT_SETTINGS, voicePrewarmModel: true }}
          />,
        );
        await screen.findByRole("button", { name: "Voice input" });

        await waitFor(() => {
          expect(api.voicePrewarm).toHaveBeenCalledTimes(1);
        });
        expect(api.downloadVoiceModel).not.toHaveBeenCalled();
        expect(getUserMediaMock).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
      }
    });

    it("prewarms voice when voicePrewarmModel is toggled on after mount and does not repeat", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(api.voicePrewarm).mockClear();
      const onBack = vi.fn();

      const { rerender } = render(
        <SessionView session={baseSession} onBack={onBack} />,
      );
      await screen.findByRole("button", { name: "Voice input" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(api.voicePrewarm).not.toHaveBeenCalled();

      rerender(
        <SessionView
          session={baseSession}
          onBack={onBack}
          settings={{ ...DEFAULT_SETTINGS, voicePrewarmModel: true }}
        />,
      );
      await waitFor(() => {
        expect(api.voicePrewarm).toHaveBeenCalledTimes(1);
      });

      rerender(
        <SessionView
          session={baseSession}
          onBack={onBack}
          settings={{ ...DEFAULT_SETTINGS, voicePrewarmModel: false }}
        />,
      );
      rerender(
        <SessionView
          session={baseSession}
          onBack={onBack}
          settings={{ ...DEFAULT_SETTINGS, voicePrewarmModel: true }}
        />,
      );
      expect(api.voicePrewarm).toHaveBeenCalledTimes(1);
    });

    it("renders non-destructive live transcript preview, cancels cleanly on Esc, and inserts final transcript at saved cursor on stop", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      const origMediaDevices = navigator.mediaDevices;
      const origAudioContext = window.AudioContext;

      const stopTrack = vi.fn();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: vi.fn().mockResolvedValue({
            getTracks: () => [{ stop: stopTrack }],
          }),
        },
      });

      class MockAudioContext {
        sampleRate = 16000;
        state = "running";
        destination = {};
        audioWorklet = undefined;
        resume = vi.fn().mockResolvedValue(undefined);
        close = vi.fn().mockResolvedValue(undefined);
        createMediaStreamSource = vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        }));
        createGain = vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }));
        createScriptProcessor = vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
          onaudioprocess: null,
        }));
      }
      vi.stubGlobal("AudioContext", MockAudioContext);

      let partialHandler:
        | ((event: {
            sessionId: string;
            streamId: string;
            revision: number;
            committed: string;
            tentative: string;
          }) => void)
        | null = null;
      vi.mocked(api.onVoiceTranscriptPartial).mockImplementation(async (cb) => {
        partialHandler = cb;
        return () => {
          partialHandler = null;
        };
      });
      vi.mocked(api.voiceStreamStart)
        .mockResolvedValueOnce({ streamId: "stream-esc" })
        .mockResolvedValueOnce({ streamId: "stream-insert" });
      vi.mocked(api.voiceStreamCancel).mockResolvedValue(undefined);
      vi.mocked(api.voiceStreamFinish).mockResolvedValue({
        text: "amazing",
        durationMs: 400,
      });

      try {
        render(
          <SessionView
            session={baseSession}
            onBack={vi.fn()}
            settings={{ ...DEFAULT_SETTINGS, voiceLiveStreaming: true }}
          />,
        );
        const textarea = (await screen.findByRole(
          "textbox",
        )) as HTMLTextAreaElement;

        expect(api.voicePrewarm).not.toHaveBeenCalled();

        // Seed existing draft and place cursor after "Hello" (index 5)
        fireEvent.change(textarea, { target: { value: "Hello world" } });
        textarea.setSelectionRange(5, 5);
        fireEvent.click(textarea);

        // Start recording (first session — test Esc cancel)
        fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
        await screen.findByRole("button", { name: "Stop recording" });
        await waitFor(() => {
          expect(api.getVoiceStatus).toHaveBeenCalled();
          expect(api.voiceStreamStart).toHaveBeenCalledWith(
            baseSession.id,
            16_000,
          );
        });
        expect(api.voicePrewarm).not.toHaveBeenCalled();

        // Emit live partial transcript
        await act(async () => {
          partialHandler?.({
            sessionId: baseSession.id,
            streamId: "stream-esc",
            revision: 1,
            committed: "dear",
            tentative: "friend",
          });
        });

        expect(
          screen.getByTestId("live-transcript-committed"),
        ).toHaveTextContent("dear");
        expect(
          screen.getByTestId("live-transcript-tentative"),
        ).toHaveTextContent("friend");
        // Textarea draft MUST NOT be mutated while recording
        expect(textarea.value).toBe("Hello world");

        // Press Escape to cancel cleanly
        fireEvent.keyDown(window, { key: "Escape" });
        await waitFor(() => {
          expect(api.voiceStreamCancel).toHaveBeenCalledWith("stream-esc");
          expect(
            screen.queryByTestId("live-transcript-preview"),
          ).not.toBeInTheDocument();
        });
        expect(textarea.value).toBe("Hello world");

        // Start recording again and stop to insert at saved cursor position (index 5)
        fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
        await screen.findByRole("button", { name: "Stop recording" });

        await act(async () => {
          partialHandler?.({
            sessionId: baseSession.id,
            streamId: "stream-insert",
            revision: 1,
            committed: "amazing",
            tentative: "",
          });
        });
        expect(textarea.value).toBe("Hello world");

        fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
        await waitFor(() => {
          expect(api.voiceStreamFinish).toHaveBeenCalledWith("stream-insert");
          expect(textarea.value).toBe("Hello amazing world");
        });
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
        vi.stubGlobal("AudioContext", origAudioContext);
      }
    });
  });

  describe("drag and drop file attachments", () => {
    it("shows drop overlay on file drag and attaches dropped files to the chat composer", async () => {
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = await screen.findByPlaceholderText("Type a message...");
      const file = new File(["hello world"], "readme.txt", {
        type: "text/plain",
      });

      const dragData = {
        types: ["Files"],
        files: [file],
        dropEffect: "none",
      };

      fireEvent.dragEnter(composer, { dataTransfer: dragData });
      fireEvent.dragOver(composer, { dataTransfer: dragData });

      expect(screen.getByTestId("chat-file-drop-overlay")).toBeInTheDocument();
      expect(dragData.dropEffect).toBe("copy");

      fireEvent.drop(composer, { dataTransfer: dragData });

      expect(
        screen.queryByTestId("chat-file-drop-overlay"),
      ).not.toBeInTheDocument();
      expect(await screen.findByText("readme.txt")).toBeInTheDocument();
    });

    it("ignores non-file drags and shows an error when a folder is dropped", async () => {
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = await screen.findByPlaceholderText("Type a message...");

      // Plain text drag should not show the file drop overlay
      fireEvent.dragEnter(composer, {
        dataTransfer: { types: ["text/plain"], files: [] },
      });
      expect(
        screen.queryByTestId("chat-file-drop-overlay"),
      ).not.toBeInTheDocument();

      // Dropping a directory should report a friendly error
      fireEvent.drop(composer, {
        dataTransfer: {
          types: ["Files"],
          items: [
            {
              kind: "file",
              webkitGetAsEntry: () => ({ isDirectory: true, name: "src" }),
              getAsFile: () => new File([], "src"),
            },
          ],
          files: [],
        },
      });

      expect(
        await screen.findByText(/Folders cannot be attached directly: src/i),
      ).toBeInTheDocument();
    });

    it("preserves draft attachments when switching to another chat tab and back", async () => {
      const sessionA: Session = {
        ...baseSession,
        id: "draft-att-s1",
        title: "Chat A",
      };
      const sessionB: Session = {
        ...baseSession,
        id: "draft-att-s2",
        title: "Chat B",
      };

      const { unmount } = render(<SessionView session={sessionA} />);
      const composerA = await screen.findByPlaceholderText("Type a message...");

      const file1 = new File(["one"], "spec.md", { type: "text/markdown" });
      const file2 = new File(["two"], "diagram.png", { type: "image/png" });
      fireEvent.drop(composerA, {
        dataTransfer: { types: ["Files"], files: [file1, file2] },
      });

      expect(await screen.findByText("spec.md")).toBeInTheDocument();
      expect(await screen.findByText("diagram.png")).toBeInTheDocument();

      // Switch away to Chat B (unmounting Chat A)
      unmount();
      const viewB = render(<SessionView session={sessionB} />);
      await screen.findByPlaceholderText("Type a message...");
      expect(screen.queryByText("spec.md")).not.toBeInTheDocument();
      expect(screen.queryByText("diagram.png")).not.toBeInTheDocument();

      // Switch back to Chat A — both attachments should still be there
      viewB.unmount();
      const restoredA = render(<SessionView session={sessionA} />);
      expect(await screen.findByText("spec.md")).toBeInTheDocument();
      expect(await screen.findByText("diagram.png")).toBeInTheDocument();

      // Removing one attachment updates the persisted draft across rerender switches
      fireEvent.click(screen.getByRole("button", { name: "Remove spec.md" }));
      expect(screen.queryByText("spec.md")).not.toBeInTheDocument();

      restoredA.rerender(<SessionView session={sessionB} />);
      expect(screen.queryByText("diagram.png")).not.toBeInTheDocument();

      restoredA.rerender(<SessionView session={sessionA} />);
      expect(screen.queryByText("spec.md")).not.toBeInTheDocument();
      expect(await screen.findByText("diagram.png")).toBeInTheDocument();
    });
  });

  describe("composer prompt history", () => {
    it("cycles through saved prompts with ArrowUp/ArrowDown and restores the unsent draft", async () => {
      addPromptHistoryEntry("older prompt");
      addPromptHistoryEntry("newest prompt");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "in-progress draft" } });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("newest prompt");

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("older prompt");

      // Clamps at oldest entry
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("older prompt");

      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("newest prompt");

      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("in-progress draft");
    });

    it("records sent prompts and suppresses slash popover while cycling recalled slash commands", async () => {
      addPromptHistoryEntry("before slash");
      addPromptHistoryEntry("/compact");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "freshly sent prompt" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      await waitFor(() => {
        expect(textarea.value).toBe("");
      });

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("freshly sent prompt");

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("/compact");

      // Pressing ArrowUp again should continue cycling history instead of getting trapped in slash menu
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("before slash");
    });

    it("respects multiline cursor boundaries for ArrowUp and ArrowDown", async () => {
      addPromptHistoryEntry("single prompt");
      addPromptHistoryEntry("line one\nline two");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      // Cursor on line 2 of a draft should NOT trigger history on ArrowUp
      fireEvent.change(textarea, { target: { value: "draft line 1\ndraft line 2" } });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("draft line 1\ndraft line 2");

      // Moving cursor to line 1 triggers history and places cursor on first line of recalled prompt
      textarea.setSelectionRange(0, 0);
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("line one\nline two");
      expect(textarea.selectionStart).toBe("line one".length);

      // Cursor is on first line of multiline recalled prompt, so ArrowDown should NOT exit prompt
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("line one\nline two");

      // Moving cursor to last line lets ArrowDown restore the draft
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("draft line 1\ndraft line 2");
    });

    it("does not hijack ArrowUp when slash autocomplete popover is open", async () => {
      addPromptHistoryEntry("previous prompt");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "/" } });
      textarea.setSelectionRange(1, 1);

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("/");
    });
  });

  describe("composer Clear message button", () => {
    const originalMatchMedia = window.matchMedia;

    function mockMobileViewport(matches: boolean) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("767px") ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }

    beforeEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it("is hidden when empty, reveals when typing, and clears text, draft, and refocuses on desktop", async () => {
      mockMobileViewport(false);
      try {
        const user = userEvent.setup();
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();

        await user.type(textarea, "Dictated voice draft to discard");
        expect(textarea).toHaveValue("Dictated voice draft to discard");
        expect(getSessionDraft(baseSession.id)).toBe(
          "Dictated voice draft to discard",
        );

        const clearBtn = screen.getByRole("button", { name: "Clear message" });
        expect(clearBtn).toBeInTheDocument();
        expect(clearBtn).toHaveAttribute("title", "Clear message");

        await user.click(clearBtn);

        expect(textarea).toHaveValue("");
        expect(getSessionDraft(baseSession.id)).toBe("");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();
        expect(document.activeElement).toBe(textarea);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("clears only text while keeping attached files intact", async () => {
      mockMobileViewport(false);
      try {
        const user = userEvent.setup();
        setSessionDraftAttachments(baseSession.id, [
          {
            kind: "image",
            name: "screenshot.png",
            mimeType: "image/png",
            data: "iVBORw0KGgo=",
            size: 1024,
          },
        ]);

        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        expect(await screen.findByText("screenshot.png")).toBeInTheDocument();

        await user.type(textarea, "Check this screenshot");
        const clearBtn = screen.getByRole("button", { name: "Clear message" });
        await user.click(clearBtn);

        expect(textarea).toHaveValue("");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();
        expect(screen.getByText("screenshot.png")).toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("clears text on mobile without collapsing the expanded composer or refocusing the textarea", async () => {
      mockMobileViewport(true);
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;

        fireEvent.change(textarea, {
          target: { value: "Mobile voice dictation text" },
        });
        expect(form).toHaveAttribute("data-composer-compact", "false");

        const clearBtn = screen.getByRole("button", { name: "Clear message" });
        fireEvent.click(clearBtn);

        expect(textarea).toHaveValue("");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(document.activeElement).not.toBe(textarea);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });
  });

  describe("Phase 1 composer & panel keyboard shortcuts", () => {
    it("cycles mode with Shift+Tab, steps thinking effort with Ctrl+Shift+,/., opens model picker with Mod+Alt+M, and toggles terminal/diff panels", async () => {
      let currentMode = "code";
      let currentThinking = "medium";
      const makeOptions = () => [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select" as const,
          currentValue: currentMode,
          options: [
            { value: "code", name: "Code" },
            { value: "plan", name: "Plan" },
            { value: "ask", name: "Ask" },
          ],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select" as const,
          currentValue: "claude-sonnet",
          options: [
            { value: "claude-sonnet", name: "Claude Sonnet" },
            { value: "gpt-5", name: "GPT-5" },
          ],
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select" as const,
          currentValue: currentThinking,
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ];

      vi.mocked(api.connectAcpSession).mockImplementation(async () =>
        makeOptions(),
      );
      vi.mocked(api.setSessionConfigOption).mockImplementation(
        async (_sid, configId, value) => {
          if (configId === "mode") currentMode = value;
          if (configId === "thinking") currentThinking = value;
          return makeOptions();
        },
      );

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      await waitFor(() => {
        expect(api.connectAcpSession).toHaveBeenCalled();
      });

      // Shift+Tab cycles mode when composer focused with collapsed selection
      textarea.focus();
      textarea.setSelectionRange(0, 0);
      fireEvent.keyDown(textarea, {
        key: "Tab",
        code: "Tab",
        shiftKey: true,
      });
      await waitFor(() => {
        expect(api.setSessionConfigOption).toHaveBeenCalledWith(
          baseSession.id,
          "mode",
          "plan",
        );
      });

      // Ctrl+Shift+. increases thinking effort (medium -> high)
      fireEvent.keyDown(window, {
        key: ">",
        code: "Period",
        ctrlKey: true,
        shiftKey: true,
      });
      await waitFor(() => {
        expect(api.setSessionConfigOption).toHaveBeenCalledWith(
          baseSession.id,
          "thinking",
          "high",
        );
      });

      // Ctrl+Shift+, decreases thinking effort (high -> medium)
      fireEvent.keyDown(window, {
        key: "<",
        code: "Comma",
        ctrlKey: true,
        shiftKey: true,
      });
      await waitFor(() => {
        expect(api.setSessionConfigOption).toHaveBeenCalledWith(
          baseSession.id,
          "thinking",
          "medium",
        );
      });

      // Mod+Alt+M opens UnifiedModelPicker and focuses search input; Esc closes and returns focus to composer
      fireEvent.keyDown(window, {
        key: "m",
        code: "KeyM",
        ctrlKey: true,
        altKey: true,
      });
      const pickerDialog = await screen.findByRole("dialog", {
        name: "Agent and model selector",
      });
      expect(pickerDialog).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "Agent and model selector" }),
        ).not.toBeInTheDocument();
      });

      // Mod+J toggles terminal panel, Mod+Alt+D toggles diff review panel
      fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: true });
      await waitFor(() => {
        expect(
          screen.getByRole("complementary", { name: "Side panel" }),
        ).toBeInTheDocument();
      });

      fireEvent.keyDown(window, {
        key: "d",
        code: "KeyD",
        ctrlKey: true,
        altKey: true,
      });
      expect(
        screen.getByRole("complementary", { name: "Side panel" }),
      ).toBeInTheDocument();
    });

    it("stops a running turn with single Escape when composer is empty, and requires double-Escape within 600ms when composer has a draft", async () => {
      const promptControl: { resolve: (() => void) | null } = { resolve: null };
      vi.mocked(api.sendPrompt).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            promptControl.resolve = resolve;
          }),
      );
      vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      // Start a running turn
      fireEvent.change(textarea, { target: { value: "Run analysis" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Stop generation" }),
        ).toBeInTheDocument();
      });

      // Type a draft while streaming -> first Esc warns instead of stopping
      textarea.focus();
      fireEvent.change(textarea, { target: { value: "Follow-up draft" } });
      fireEvent.keyDown(window, { key: "Escape" });
      expect(api.cancelPrompt).not.toHaveBeenCalled();
      expect(
        screen.getByText("Press Esc again to stop generation"),
      ).toBeInTheDocument();

      // Second Esc within 600ms stops the turn
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(api.cancelPrompt).toHaveBeenCalledWith(baseSession.id);
      });

      promptControl.resolve?.();
    });

    it("renders composer fallback indicator chip from session fallback_used state and shows toast on modelFallback event", async () => {
      let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as (event: { payload: unknown }) => void;
        }
        return () => {};
      });

      const fallbackSession = {
        ...baseSession,
        active_model: "claude-sonnet-4-6",
        fallback_used: true,
        fallback_reason: "credits",
        original_model: "claude-opus-4-6",
      };

      render(<SessionView session={fallbackSession} onBack={vi.fn()} />);

      const chip = await screen.findByTestId("session-fallback-indicator");
      expect(chip).toHaveTextContent("Fallback: claude-sonnet-4-6 · credits exhausted");

      await waitFor(() => {
        expect(promptUpdateHandler).toBeDefined();
      });
      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: fallbackSession.id,
            type: "modelFallback",
            originalModel: "claude-opus-4-6",
            activeModel: "claude-haiku-4-5",
            reason: "rate_limit",
            failureCategory: "rate_limit",
          },
        });
      });

      const toast = await screen.findByTestId("session-fallback-toast");
      expect(toast).toHaveTextContent(
        "Switched to claude-haiku-4-5 because rate limited (429)",
      );
      expect(screen.getByTestId("session-fallback-indicator")).toHaveTextContent(
        "Fallback: claude-haiku-4-5 · rate limited (429)",
      );
    });

    it("localizes model_error fallback reasons in the indicator chip", () => {
      render(
        <SessionView
          session={{
            ...baseSession,
            fallback_used: true,
            active_model: "homelab/auto",
            fallback_reason: "model_error",
          }}
          onBack={vi.fn()}
        />,
      );

      expect(screen.getByTestId("session-fallback-indicator")).toHaveTextContent(
        "Fallback: homelab/auto · model unavailable",
      );
    });

    it("renders the localized fallback-skipped chip with detail from session state and clears it when a new turn starts", async () => {
      const user = userEvent.setup();
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

      render(
        <SessionView
          session={{
            ...baseSession,
            fallback_skipped_reason: "no_chain_for_agent",
            fallback_skipped_detail: "a1",
          }}
          onBack={vi.fn()}
        />,
      );

      const skipped = screen.getByTestId("session-fallback-skipped");
      expect(skipped).toHaveTextContent(
        "Fallback skipped: no fallback chain configured for this agent (a1)",
      );
      expect(skipped).toHaveAttribute(
        "title",
        "Automatic fallback did not run: no fallback chain configured for this agent (a1)",
      );

      const composer = await screen.findByPlaceholderText("Type a message...");
      await user.type(composer, "Next turn");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s1",
          "Next turn",
          undefined,
        );
      });
      await waitFor(() => {
        expect(
          screen.queryByTestId("session-fallback-skipped"),
        ).not.toBeInTheDocument();
      });
    });

    it("shows modelFallbackSkipped event chips, clears them on modelFallback, and clears live state when session skipped fields reset", async () => {
      let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as (event: { payload: unknown }) => void;
        }
        return () => {};
      });

      const skippedSession = {
        ...baseSession,
        fallback_skipped_reason: "auto_fallback_disabled",
      };
      const { rerender } = render(
        <SessionView session={skippedSession} onBack={vi.fn()} />,
      );

      expect(screen.getByTestId("session-fallback-skipped")).toHaveTextContent(
        "Fallback skipped: automatic fallback is turned off",
      );

      await waitFor(() => {
        expect(promptUpdateHandler).toBeDefined();
      });
      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: baseSession.id,
            type: "modelFallbackSkipped",
            reason: "trigger_disabled",
            detail: "rate_limit",
          },
        });
      });
      const skippedWithDetail = screen.getByTestId(
        "session-fallback-skipped",
      );
      expect(skippedWithDetail).toHaveTextContent(
        "Fallback skipped: this failure type is not an enabled trigger (rate_limit)",
      );
      expect(skippedWithDetail).toHaveAttribute(
        "title",
        "Automatic fallback did not run: this failure type is not an enabled trigger (rate_limit)",
      );

      rerender(
        <SessionView
          session={{ ...baseSession, fallback_skipped_reason: null }}
          onBack={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("session-fallback-skipped"),
        ).not.toBeInTheDocument();
      });

      rerender(<SessionView session={skippedSession} onBack={vi.fn()} />);
      expect(screen.getByTestId("session-fallback-skipped")).toHaveTextContent(
        "Fallback skipped: automatic fallback is turned off",
      );

      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: baseSession.id,
            type: "modelFallbackSkipped",
            reason: "remote_worker_session",
          },
        });
      });
      expect(screen.getByTestId("session-fallback-skipped")).toHaveTextContent(
        "Fallback skipped: remote worker sessions do not support local fallback",
      );

      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: baseSession.id,
            type: "modelFallback",
            originalModel: "gemini-4-neon",
            activeModel: "homelab/auto",
            reason: "credits",
          },
        });
      });
      expect(
        screen.queryByTestId("session-fallback-skipped"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("session-fallback-indicator")).toHaveTextContent(
        "Fallback: homelab/auto · credits exhausted",
      );
    });

    it("maps every fallback skip reason code to localized copy", () => {
      const expectedReasons = [
        "automatic fallback is turned off",
        "fallback is disabled for this session",
        "no fallback chain configured for this agent",
        "this failure type is not an enabled trigger",
        "the failure could not be classified",
        "remote worker sessions do not support local fallback",
        "could not switch to the fallback agent",
        "all fallback candidates were tried",
        "the initial agent connection failed",
      ];
      expect(FALLBACK_SKIP_REASONS).toHaveLength(expectedReasons.length);

      const { rerender } = render(
        <SessionView
          session={{
            ...baseSession,
            fallback_skipped_reason: FALLBACK_SKIP_REASONS[0],
          }}
          onBack={vi.fn()}
        />,
      );
      FALLBACK_SKIP_REASONS.forEach((reason, index) => {
        rerender(
          <SessionView
            session={{
              ...baseSession,
              fallback_skipped_reason: reason,
            }}
            onBack={vi.fn()}
          />,
        );
        expect(screen.getByTestId("session-fallback-skipped")).toHaveTextContent(
          `Fallback skipped: ${expectedReasons[index]}`,
        );
      });
    });

    it("shows a localized disabled fallback indicator when the session opts out", () => {
      const { rerender } = render(
        <SessionView
          session={{ ...baseSession, fallback_disabled: true }}
          onBack={vi.fn()}
        />,
      );

      const disabled = screen.getByTestId("session-fallback-disabled");
      expect(disabled).toHaveTextContent(
        "Automatic fallback disabled for this session",
      );
      expect(disabled).toHaveAttribute(
        "title",
        "Automatic model fallback is disabled for this session.",
      );

      rerender(
        <SessionView
          session={{
            ...baseSession,
            fallback_disabled: true,
            fallback_skipped_reason: "session_fallback_disabled",
          }}
          onBack={vi.fn()}
        />,
      );
      expect(screen.getByTestId("session-fallback-skipped")).toHaveTextContent(
        "Fallback skipped: fallback is disabled for this session",
      );
      expect(
        screen.queryByTestId("session-fallback-disabled"),
      ).not.toBeInTheDocument();
    });

    it("keeps only Send/Queue inside the composer while busy, docks Stop on the working status bar above it, and hides both when idle", async () => {
      const user = userEvent.setup();
      let resolvePrompt!: () => void;
      let resolveCancel!: () => void;
      vi.mocked(api.sendPrompt).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolvePrompt = resolve;
          }),
      );
      vi.mocked(api.cancelPrompt).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveCancel = resolve;
          }),
      );

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      // Idle: no docked working status bar or Stop button
      expect(screen.queryByTestId("working-status-bar")).not.toBeInTheDocument();
      expect(screen.queryByTestId("composer-stop-btn")).not.toBeInTheDocument();

      const textarea = await screen.findByPlaceholderText("Type a message...");
      const form = textarea.closest("form")!;
      await user.type(textarea, "Start long build");
      await user.click(screen.getByRole("button", { name: "Send" }));

      // While busy & empty: Stop lives in the docked working status bar directly above <form>,
      // while <form> contains only the muted disabled Send/Queue button
      const workingBar = await screen.findByTestId("working-status-bar");
      expect(workingBar.nextElementSibling).toBe(form);
      const stopBtn = within(workingBar).getByTestId("composer-stop-btn");
      expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
      expect(stopBtn).toBeEnabled();
      expect(stopBtn).toHaveAttribute("aria-label", "Stop generation");
      expect(stopBtn).toHaveTextContent("Stop");
      expect(
        within(workingBar).getByRole("status", { name: "Agent is working" }),
      ).toBeInTheDocument();

      const queueBtnEmpty = within(form).getByTestId("composer-queue-submit-btn");
      expect(queueBtnEmpty).toBeDisabled();
      expect(queueBtnEmpty).toHaveAttribute("aria-label", "Queue next message");

      // Typing text enables the Send/Queue button inside <form> while Stop stays on the working status bar
      const busyInput = screen.getByPlaceholderText(/Working…/i);
      await user.type(busyInput, "Run lint right after");

      const queueBtnReady = within(form).getByTestId("composer-queue-submit-btn");
      expect(queueBtnReady).toBeEnabled();
      expect(queueBtnReady).toHaveAttribute("aria-label", "Queue message");
      expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();

      // Clicking Queue enqueues without cancelling the active turn
      await user.click(queueBtnReady);
      expect(api.cancelPrompt).not.toHaveBeenCalled();
      expect(
        within(screen.getByTestId("pending-messages-bar")).getByText(
          "Run lint right after",
        ),
      ).toBeInTheDocument();

      // After queuing, composer is empty again -> Send/Queue disabled and Stop remains clickable on the working status bar
      expect(within(form).getByTestId("composer-queue-submit-btn")).toBeDisabled();
      await user.click(stopBtn);
      expect(stopBtn).toBeDisabled();
      expect(stopBtn).toHaveAttribute("aria-label", "Stopping generation");
      expect(stopBtn).toHaveTextContent("Stopping…");
      await waitFor(() => {
        expect(api.cancelPrompt).toHaveBeenCalledWith(baseSession.id);
      });

      await act(async () => {
        resolveCancel();
        resolvePrompt();
      });

      // When idle again: docked working status bar and Stop button disappear cleanly
      await waitFor(() => {
        expect(screen.queryByTestId("working-status-bar")).not.toBeInTheDocument();
        expect(screen.queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
      });
    });

    it("does not render an interactive Stop button or docked working status bar for read-only child sessions", async () => {
      render(
        <SessionView
          session={{ ...baseSession, parent_session_id: "parent-1" }}
          readOnly
          initialIsLoading
          onBack={vi.fn()}
        />,
      );

      expect(
        await screen.findByTestId("readonly-child-session-footer"),
      ).toBeInTheDocument();
      expect(screen.queryByTestId("working-status-bar")).not.toBeInTheDocument();
      expect(screen.queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
      // Passive read-only working status pill remains visible in the message list
      expect(
        screen.getByRole("status", { name: "Agent is working" }),
      ).toBeInTheDocument();
    });

    it("suppresses internal /login bubbles in read-only workflow child sessions", async () => {
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-login",
          session_id: baseSession.id,
          role: "user",
          content: "/login",
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: "m-run",
          session_id: baseSession.id,
          role: "assistant",
          content: "Workflow run started.",
          created_at: "2026-01-01T00:00:02Z",
        },
      ]);

      render(
        <SessionView
          session={{ ...baseSession, parent_session_id: "parent-1" }}
          readOnly
          onBack={vi.fn()}
        />,
      );

      await screen.findByTestId("readonly-child-session-footer");
      expect(await screen.findByText("Workflow run started.")).toBeInTheDocument();
      expect(screen.queryByText("/login")).not.toBeInTheDocument();
    });
  });

  describe("Workspace Captain /p & /project keyboard autocomplete (#385)", () => {
    const wsCaptainSession: Session = {
      ...baseSession,
      id: "cap-ws-p-1",
      project_id: null,
      title: "Workspace Captain",
      session_kind: "captain",
    };

    const projectCaptainSession: Session = {
      ...baseSession,
      id: "cap-proj-p-1",
      project_id: "proj-helix",
      title: "Helix Captain",
      session_kind: "captain",
    };

    const workspaceProjects: Project[] = [
      {
        id: "proj-helix",
        name: "Helix",
        description: "",
        instructions: "",
        working_dir: "C:/dev/helix-acp",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#f59e0b",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "proj-skyward",
        name: "Skyward Salvage",
        description: "",
        instructions: "",
        working_dir: "/repos/skyward-salvage",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#10b981",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    const sampleWorkstreams: CaptainWorkstreamSummary[] = [
      {
        sessionId: "ws-1",
        title: "Fix OAuth",
        projectId: "proj-helix",
        projectName: "Helix",
        agentConnectionId: "a1",
        worktreePath: "/tmp/wt-1",
        worktreeBranch: "fix/oauth",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        lastMessagePreview: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
      {
        sessionId: "ws-2",
        title: "Add tests",
        projectId: "proj-helix",
        projectName: "Helix",
        agentConnectionId: "a1",
        worktreePath: "/tmp/wt-2",
        worktreeBranch: "test/ci",
        isRunning: false,
        hasPendingPermission: true,
        hasPendingQuestion: false,
        state: "needs_you",
        lastMessagePreview: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T01:00:00Z",
      },
      {
        sessionId: "ws-merged",
        title: "Old merged task",
        projectId: "proj-skyward",
        projectName: "Skyward Salvage",
        agentConnectionId: "a1",
        worktreePath: "/tmp/wt-3",
        worktreeBranch: "feat/old",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "merged",
        lastMessagePreview: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T12:00:00Z",
      },
    ];

    it("supports /p and /project autocomplete with accent dots, working_dir, active counts, text preservation, persistence toggle, and deterministic projectId send", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listCaptainWorkstreams).mockResolvedValue(sampleWorkstreams);
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

      render(
        <SessionView
          session={wsCaptainSession}
          projects={workspaceProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      // Workspace Captain surfaces both /p and # in the composer hint
      expect(
        await screen.findByTestId("captain-composer-workstream-hint"),
      ).toHaveTextContent("/p for projects · # for workstreams");

      const textarea = screen.getByRole("textbox");

      // Typing /p mid-message opens the project picker with accent dots, paths, and active workstream count
      await user.type(textarea, "Investigate CI /p");

      const picker = await screen.findByTestId("slash-project-picker");
      const helixOption = within(picker).getByTestId(
        "slash-project-option-proj-helix",
      );
      const skywardOption = within(picker).getByTestId(
        "slash-project-option-proj-skyward",
      );
      expect(helixOption).toHaveAttribute("aria-selected", "true");
      expect(
        within(helixOption).getByTestId("slash-project-accent-proj-helix"),
      ).toHaveStyle({ backgroundColor: "#f59e0b" });
      expect(helixOption).toHaveTextContent("C:/dev/helix-acp");
      expect(
        within(helixOption).getByTestId("slash-project-active-count-proj-helix"),
      ).toHaveTextContent("2 active");
      expect(
        within(skywardOption).queryByTestId(
          "slash-project-active-count-proj-skyward",
        ),
      ).not.toBeInTheDocument();

      // Keyboard ArrowDown + Enter selects Skyward Salvage and strips ONLY `/p` while keeping surrounding text
      await user.keyboard("{ArrowDown}{Enter}");
      expect(textarea).toHaveValue("Investigate CI ");
      expect(api.sendPrompt).not.toHaveBeenCalled();

      const projectChip = screen.getByTestId("captain-project-target-chip");
      expect(projectChip).toHaveTextContent("Skyward Salvage · Next only");
      expect(projectChip).toHaveAttribute("data-persistence", "once");
      expect(textarea).toHaveAttribute(
        "placeholder",
        "Ask Captain about Skyward Salvage…",
      );

      // Send deterministically passes projectId and auto-clears in Next message only mode
      fireEvent.submit(textarea.closest("form")!);
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledTimes(1);
      });
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "cap-ws-p-1",
        "Investigate CI",
        undefined,
        expect.objectContaining({
          dispatchTargetOverride: expect.objectContaining({
            projectId: "proj-skyward",
            projectName: "Skyward Salvage",
          }),
        }),
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("captain-project-target-chip"),
        ).not.toBeInTheDocument();
      });

      // Use /project alias + Tab, toggle Pin until cleared, and verify chip persists across send
      await user.type(textarea, "/project hel");
      expect(
        await screen.findByTestId("slash-project-option-proj-helix"),
      ).toHaveAttribute("aria-selected", "true");
      await user.keyboard("{Tab}");
      expect(textarea).toHaveValue("");

      const scopeBtn = screen.getByTestId("captain-project-target-scope-toggle");
      fireEvent.click(scopeBtn);
      expect(screen.getByTestId("captain-project-target-chip")).toHaveTextContent(
        "Helix · Pinned",
      );
      expect(scopeBtn).toHaveAttribute("aria-pressed", "true");

      await user.type(textarea, "Check release notes");
      fireEvent.submit(textarea.closest("form")!);
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledTimes(2);
      });
      expect(api.sendPrompt).toHaveBeenLastCalledWith(
        "cap-ws-p-1",
        "Check release notes",
        undefined,
        expect.objectContaining({
          dispatchTargetOverride: expect.objectContaining({
            projectId: "proj-helix",
            projectName: "Helix",
          }),
        }),
      );
      // Pinned chip remains active after send until cleared
      expect(screen.getByTestId("captain-project-target-chip")).toHaveTextContent(
        "Helix · Pinned",
      );
      fireEvent.click(screen.getByTestId("captain-project-target-clear"));
      expect(
        screen.queryByTestId("captain-project-target-chip"),
      ).not.toBeInTheDocument();

      // Zero collision with @ file mentions and # workstreams still works
      await user.type(textarea, "Check @src/pages/app.tsx ");
      expect(
        screen.queryByTestId("slash-project-picker"),
      ).not.toBeInTheDocument();
      await user.type(textarea, "#oauth");
      expect(
        await screen.findByTestId("workstream-picker-option-ws-1"),
      ).toBeInTheDocument();
    });

    it("does not enable /p project autocomplete in Project-Scoped Captain and keeps # workstream hint", async () => {
      const user = userEvent.setup();
      render(
        <SessionView
          session={projectCaptainSession}
          projects={workspaceProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      expect(
        await screen.findByTestId("captain-composer-workstream-hint"),
      ).toHaveTextContent("# for workstreams");
      expect(
        screen.getByTestId("captain-composer-workstream-hint"),
      ).not.toHaveTextContent("/p");

      const textarea = screen.getByRole("textbox");
      await user.type(textarea, "/p ");
      expect(
        screen.queryByTestId("slash-project-picker"),
      ).not.toBeInTheDocument();
    });
  });
});
