import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MemoryModal from "./MemoryModal";
import * as api from "../api";
import type { MemoryConfig, MemoryContext, Project } from "../types";

vi.mock("../api", () => ({
  clearMemories: vi.fn(),
  forgetMemory: vi.fn(),
  getMemoryConfig: vi.fn(),
  getMemoryContext: vi.fn(),
  listMemories: vi.fn(),
  reflectMemories: vi.fn(),
  retainMemory: vi.fn(),
  setMemoryPinned: vi.fn(),
}));

const BASE_MEM_CONFIG: MemoryConfig = {
  provider: "local",
  retrievalMode: "mcp",
  autoRetain: false,
  autoRetainEveryNTurns: 10,
  maxRecallItems: 5,
  hindsightBaseUrl: "http://localhost:8888",
  hindsightApiKeyRef: "",
  hindsightDefaultBank: "helix-global",
  hindsightScoping: "tagged",
  hindsightRecallBudget: "low",
  hindsightRecallMaxTokens: 1024,
  hindsightTimeouts: {
    requestSecs: 15,
    recallSecs: 60,
    retainSecs: 60,
    reflectSecs: 120,
  },
  hasHindsightApiKey: false,
};

const LOCAL_CONTEXT: MemoryContext = {
  provider: "local",
  providerName: "Local SQLite",
  enabled: true,
  capabilities: {
    supportsReflect: true,
    supportsGraph: false,
    supportsList: true,
    supportsForget: true,
    supportsClear: true,
    supportsPin: true,
  },
  bank: null,
  projectTag: null,
  sharedBank: false,
  retrievalMode: "mcp",
};

const SAMPLE_PROJECT: Project = {
  id: "proj-1",
  name: "Helix",
  description: "",
  instructions: "",
  working_dir: "C:/dev/Helix",
  default_agent_connection_id: null,
  default_config_options: "{}",
  permission_policy: "ask",
  enabled_mcp_server_ids: "[]",
  memory_provider: null,
  memory_bank_id: null,
  created_at: "2026-12-13T00:00:00Z",
  updated_at: "2026-12-13T00:00:00Z",
};

describe("MemoryModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getMemoryConfig).mockResolvedValue(BASE_MEM_CONFIG);
    vi.mocked(api.getMemoryContext).mockResolvedValue(LOCAL_CONTEXT);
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

  it("lists, adds, pins, reflects, forgets, and clears memories", async () => {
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
    expect(api.setMemoryPinned).toHaveBeenCalledWith(
      { scope: "global", projectId: null, bankId: null },
      "mem-1",
      true,
    );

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

  it("hides Pin and Clear controls on Hindsight (shared bank) and shows bank/tag badges", async () => {
    vi.mocked(api.getMemoryContext).mockResolvedValue({
      provider: "hindsight",
      providerName: "Hindsight",
      enabled: true,
      capabilities: {
        supportsReflect: true,
        supportsGraph: true,
        supportsList: true,
        supportsForget: true,
        supportsClear: false,
        supportsPin: false,
      },
      bank: "omp",
      projectTag: "project:helix",
      sharedBank: true,
      retrievalMode: "mcp",
    });

    render(
      <MemoryModal
        projects={[SAMPLE_PROJECT]}
        initialProjectId="proj-1"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Hindsight")).toBeInTheDocument();
    });
    expect(screen.getByText("bank: omp")).toBeInTheDocument();
    expect(screen.getByText("#project:helix")).toBeInTheDocument();
    expect(screen.getByText(/Shared bank/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Pin memory/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Clear/i })).not.toBeInTheDocument();
  });

  it("shows Disabled badge when provider is none", async () => {
    vi.mocked(api.getMemoryContext).mockResolvedValue({
      provider: "none",
      providerName: "Disabled",
      enabled: false,
      capabilities: {
        supportsReflect: false,
        supportsGraph: false,
        supportsList: false,
        supportsForget: false,
        supportsClear: false,
        supportsPin: false,
      },
      bank: null,
      projectTag: null,
      sharedBank: false,
      retrievalMode: "manual",
    });

    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Disabled")).toBeInTheDocument();
    });
    expect(
      screen.getByText("Memory is disabled for this scope."),
    ).toBeInTheDocument();
  });

  it("badges inherited global items in project view and passes item's own scope to forget", async () => {
    const user = userEvent.setup();
    vi.mocked(api.forgetMemory).mockResolvedValue(undefined);
    vi.mocked(api.listMemories).mockResolvedValue([
      {
        id: "global-1",
        scope: "global",
        projectId: null,
        content: "Inherited global preference",
        tags: [],
        source: "manual",
        pinned: false,
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
      },
    ]);

    render(
      <MemoryModal
        projects={[SAMPLE_PROJECT]}
        initialProjectId="proj-1"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Inherited global preference")).toBeInTheDocument();
    });
    expect(screen.getByText("Global")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Forget memory" }));
    expect(api.forgetMemory).toHaveBeenCalledWith(
      { scope: "global", projectId: null, bankId: null },
      "global-1",
    );
  });

  it("requires two-step confirmation before clearing memories and reloads after clear", async () => {
    const user = userEvent.setup();
    vi.mocked(api.clearMemories).mockResolvedValue(1);

    render(<MemoryModal projects={[]} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Always write Rust tests under tests/"),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(api.clearMemories).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Confirm clear?" }));
    expect(api.clearMemories).toHaveBeenCalledWith({
      scope: "global",
      projectId: null,
      bankId: null,
    });
    await waitFor(() => {
      expect(api.listMemories).toHaveBeenCalledTimes(2);
    });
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

    const toggle = screen.getByRole("button", {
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
});
