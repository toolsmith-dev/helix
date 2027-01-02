import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MemoryModal from "./MemoryModal";
import * as api from "../api";
import type { MemoryContext, MemoryItem, Project } from "../types";

vi.mock("../api", () => ({
  clearMemories: vi.fn(),
  forgetMemory: vi.fn(),
  getMemoryContext: vi.fn(),
  listMemories: vi.fn(),
  reflectMemories: vi.fn(),
  retainMemory: vi.fn(),
  setMemoryPinned: vi.fn(),
}));

const LOCAL_GLOBAL_CONTEXT: MemoryContext = {
  provider: "local",
  providerName: "local",
  enabled: true,
  scope: "global",
  projectId: null,
  bankId: null,
  tags: [],
  tagsMatch: null,
  scoping: "tagged",
  retrievalMode: "mcp",
  capabilities: {
    supportsReflect: true,
    supportsGraph: false,
    supportsList: true,
    supportsForget: true,
    supportsClear: true,
    supportsPin: true,
  },
};

const HINDSIGHT_PROJECT_CONTEXT: MemoryContext = {
  provider: "hindsight",
  providerName: "hindsight",
  enabled: true,
  scope: "project",
  projectId: "proj-1",
  bankId: "helix-global",
  tags: ["project:helix-acp"],
  tagsMatch: "any",
  scoping: "tagged",
  retrievalMode: "both",
  capabilities: {
    supportsReflect: true,
    supportsGraph: true,
    supportsList: true,
    supportsForget: true,
    supportsClear: false,
    supportsPin: false,
  },
};

const DISABLED_CONTEXT: MemoryContext = {
  provider: "none",
  providerName: "none",
  enabled: false,
  scope: "global",
  projectId: null,
  bankId: null,
  tags: [],
  tagsMatch: null,
  scoping: "tagged",
  retrievalMode: "mcp",
  capabilities: {
    supportsReflect: false,
    supportsGraph: false,
    supportsList: false,
    supportsForget: false,
    supportsClear: false,
    supportsPin: false,
  },
};

const SAMPLE_PROJECTS: Project[] = [
  {
    id: "proj-1",
    name: "Helix ACP",
    description: "",
    instructions: "",
    working_dir: "C:\\dev\\helix-acp",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    memory_provider: null,
    memory_bank_id: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  },
  {
    id: "proj-2",
    name: "Other Repo",
    description: "",
    instructions: "",
    working_dir: "C:\\dev\\other",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    memory_provider: null,
    memory_bank_id: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  },
];

describe("MemoryModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getMemoryContext).mockResolvedValue(LOCAL_GLOBAL_CONTEXT);
    vi.mocked(api.listMemories).mockResolvedValue([
      {
        id: "mem-1",
        scope: "global",
        projectId: null,
        content: "Always write Rust tests under tests/",
        tags: ["testing"],
        source: "manual",
        pinned: false,
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
      },
    ]);
  });

  it("lists, adds, pins with scope, reflects, forgets, and clears memories", async () => {
    const user = userEvent.setup();
    vi.mocked(api.retainMemory).mockResolvedValue({
      id: "mem-2",
      scope: "global",
      projectId: null,
      content: "Use Hindsight for graph memory",
      tags: ["memory"],
      source: "manual",
      pinned: true,
      createdAt: "2026-12-13T00:00:01Z",
      updatedAt: "2026-12-13T00:00:01Z",
    });
    vi.mocked(api.setMemoryPinned).mockResolvedValue({
      id: "mem-1",
      scope: "global",
      projectId: null,
      content: "Always write Rust tests under tests/",
      tags: ["testing"],
      source: "manual",
      pinned: true,
      createdAt: "2026-12-13T00:00:00Z",
      updatedAt: "2026-12-13T00:00:00Z",
    });
    vi.mocked(api.reflectMemories).mockResolvedValue({
      text: "Tests go under tests/.",
      basedOn: ["mem-1"],
    });
    vi.mocked(api.forgetMemory).mockResolvedValue(undefined);
    vi.mocked(api.clearMemories).mockResolvedValue(1);

    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Always write Rust tests under tests/"),
      ).toBeInTheDocument();
    });

    await user.type(
      screen.getByPlaceholderText(
        /Store a fact, preference, or architectural decision/i,
      ),
      "Use Hindsight for graph memory",
    );
    await user.click(screen.getByRole("button", { name: "Save memory" }));
    expect(api.retainMemory).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Pin memory" }));
    expect(api.setMemoryPinned).toHaveBeenCalledWith("mem-1", true, {
      scope: "global",
      projectId: null,
      bankId: null,
    });

    await user.type(
      screen.getByPlaceholderText(/Ask what Helix remembers/i),
      "Where do tests go?",
    );
    await user.click(screen.getByRole("button", { name: "Reflect" }));
    await waitFor(() => {
      expect(screen.getByText("Tests go under tests/.")).toBeInTheDocument();
    });

    expect(screen.getByText("Local SQLite")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Forget memory" }));
    expect(api.forgetMemory).toHaveBeenCalledWith(
      { scope: "global", projectId: null, bankId: null },
      "mem-1",
    );
  });

  it("requires two-step confirmation before clearing memories and reloads afterward", async () => {
    const user = userEvent.setup();
    vi.mocked(api.clearMemories).mockResolvedValue(1);

    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Always write Rust tests under tests/"),
      ).toBeInTheDocument();
    });

    const initialListCalls = vi.mocked(api.listMemories).mock.calls.length;

    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(api.clearMemories).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Confirm clear?" }));
    expect(api.clearMemories).toHaveBeenCalledWith({
      scope: "global",
      projectId: null,
      bankId: null,
    });
    await waitFor(() => {
      expect(vi.mocked(api.listMemories).mock.calls.length).toBeGreaterThan(
        initialListCalls,
      );
    });
  });

  it("hides unsupported Pin/Clear controls for Hindsight, renders bank/tag badges, and forgets via documentId", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getMemoryContext).mockResolvedValue(HINDSIGHT_PROJECT_CONTEXT);
    vi.mocked(api.listMemories).mockResolvedValue([
      {
        id: "fact-1",
        documentId: "helix-doc-123",
        scope: "project",
        projectId: "proj-1",
        content: "Helix-owned memory fact",
        tags: ["project:helix-acp"],
        source: "hindsight",
        pinned: false,
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
      },
      {
        id: "fact-2",
        documentId: "external-doc-999",
        scope: "project",
        projectId: "proj-1",
        content: "External non-Helix memory fact",
        tags: ["project:helix-acp"],
        source: "hindsight",
        pinned: false,
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
      },
    ]);
    vi.mocked(api.forgetMemory).mockResolvedValue(undefined);

    render(
      <MemoryModal
        projects={SAMPLE_PROJECTS}
        initialProjectId="proj-1"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Helix-owned memory fact")).toBeInTheDocument();
    });

    expect(screen.getByText("Hindsight")).toBeInTheDocument();
    expect(screen.getByText("bank: helix-global")).toBeInTheDocument();
    expect(screen.getByText("project:helix-acp")).toBeInTheDocument();

    // Unsupported Pin & Clear controls are hidden
    expect(
      screen.queryByRole("button", { name: "Clear all" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Pin memory" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();

    const forgetButtons = screen.getAllByRole("button", {
      name: "Forget memory",
    });
    expect(forgetButtons[0]).toBeEnabled();
    expect(forgetButtons[1]).toBeDisabled();

    await user.click(forgetButtons[0]);
    expect(api.forgetMemory).toHaveBeenCalledWith(
      { scope: "project", projectId: "proj-1", bankId: "helix-global" },
      "helix-doc-123",
    );
  });

  it("renders Disabled state when memory is disabled for the scope", async () => {
    vi.mocked(api.getMemoryContext).mockResolvedValue(DISABLED_CONTEXT);

    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Memory is disabled for this scope."),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Disabled")).toBeInTheDocument();
    expect(api.listMemories).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Save memory" }),
    ).not.toBeInTheDocument();
  });

  it("shows Global badge on inherited items in project scope and uses item scope for pin", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getMemoryContext).mockResolvedValue({
      ...LOCAL_GLOBAL_CONTEXT,
      scope: "project",
      projectId: "proj-1",
    });
    const inheritedGlobal: MemoryItem = {
      id: "mem-global-1",
      scope: "global",
      projectId: null,
      content: "Inherited global preference",
      tags: [],
      source: "manual",
      pinned: false,
      createdAt: "2026-12-13T00:00:00Z",
      updatedAt: "2026-12-13T00:00:00Z",
    };
    vi.mocked(api.listMemories).mockResolvedValue([inheritedGlobal]);
    vi.mocked(api.setMemoryPinned).mockResolvedValue({
      ...inheritedGlobal,
      pinned: true,
    });

    render(
      <MemoryModal
        projects={SAMPLE_PROJECTS}
        initialProjectId="proj-1"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("Inherited global preference"),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Global")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Pin memory" }));
    expect(api.setMemoryPinned).toHaveBeenCalledWith("mem-global-1", true, {
      scope: "global",
      projectId: null,
      bankId: null,
    });
  });

  it("ignores stale responses when switching scopes quickly", async () => {
    const user = userEvent.setup();
    let resolveFirstList!: (items: MemoryItem[]) => void;
    const firstListPromise = new Promise<MemoryItem[]>((resolve) => {
      resolveFirstList = resolve;
    });

    vi.mocked(api.listMemories)
      .mockReturnValueOnce(firstListPromise)
      .mockResolvedValueOnce([
        {
          id: "mem-proj-1",
          scope: "project",
          projectId: "proj-1",
          content: "Project 1 memory",
          tags: [],
          source: "manual",
          pinned: false,
          createdAt: "2026-12-13T00:00:00Z",
          updatedAt: "2026-12-13T00:00:00Z",
        },
      ]);

    render(<MemoryModal projects={SAMPLE_PROJECTS} onClose={vi.fn()} />);

    // Switch scope before first listMemories resolves
    await user.click(screen.getByLabelText("Memory scope"));
    await user.click(screen.getByRole("option", { name: "Project: Helix ACP" }));

    await waitFor(() => {
      expect(screen.getByText("Project 1 memory")).toBeInTheDocument();
    });

    // Now resolve the stale first request
    resolveFirstList([
      {
        id: "mem-stale",
        scope: "global",
        projectId: null,
        content: "Stale global memory",
        tags: [],
        source: "manual",
        pinned: false,
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
      },
    ]);

    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("Project 1 memory")).toBeInTheDocument();
    expect(screen.queryByText("Stale global memory")).not.toBeInTheDocument();
  });

  it("closes on Escape and backdrop click", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<MemoryModal projects={[]} onClose={onClose} />);

    const dialog = screen.getByRole("dialog", { name: "Memory Explorer" });

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("collapses and expands the reflect section", async () => {
    const user = userEvent.setup();
    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    const toggle = await screen.findByRole("button", {
      name: /Reflect over memories/i,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    await user.click(toggle);
    expect(
      screen.queryByPlaceholderText(/Ask what Helix remembers/i),
    ).not.toBeInTheDocument();

    await user.click(toggle);
    expect(
      screen.getByPlaceholderText(/Ask what Helix remembers/i),
    ).toBeInTheDocument();
  });

  it("shows a friendly unavailable status for null or rejected memory context and portals above the mobile nav layer", async () => {
    vi.mocked(api.getMemoryContext).mockResolvedValueOnce(
      null as unknown as MemoryContext,
    );
    const first = render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    expect(
      await screen.findByText("Memory Explorer is unavailable"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Memory context could not be loaded for this scope. Check your memory provider settings and try again.",
      ),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(
      /TypeError|Cannot read properties of null/,
    );

    const dialog = screen.getByRole("dialog", { name: "Memory Explorer" });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog).toHaveClass("z-[60]");
    expect(
      screen.getByRole("button", { name: "Close memory explorer" }),
    ).toBeInTheDocument();

    first.unmount();

    vi.mocked(api.getMemoryContext).mockRejectedValueOnce(
      new TypeError("Cannot read properties of null (reading 'enabled')"),
    );
    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    expect(
      await screen.findByText("Memory Explorer is unavailable"),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(
      /TypeError|Cannot read properties of null/,
    );
  });
});
