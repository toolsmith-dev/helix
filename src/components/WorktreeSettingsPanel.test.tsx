import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import WorktreeSettingsPanel from "./WorktreeSettingsPanel";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";

vi.mock("../api", () => ({
  listProjects: vi.fn(),
  getWorktreeConfig: vi.fn(),
  setWorktreeRepoTrust: vi.fn(),
}));

describe("WorktreeSettingsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Helix App",
        description: "",
        instructions: "",
        working_dir: "/repos/helix",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.getWorktreeConfig).mockResolvedValue({
      repoRoot: "/repos/helix",
      worktreePath: null,
      hasWorktreeinclude: true,
      yamlSource: ".helix.yaml",
      includePatterns: [".env.local"],
      setupCommands: ["npm ci"],
      teardownCommands: [],
      hooksHash: "hash123",
      trustStatus: "trusted",
      trusted: true,
    });
    vi.mocked(api.setWorktreeRepoTrust).mockResolvedValue({
      repoRoot: "/repos/helix",
      trusted: true,
      configHash: "hash123",
      approvedAt: "2026-12-23T12:00:00Z",
      updatedAt: "2026-12-23T12:00:00Z",
    });
  });

  it("toggles automatic per-turn checkpoints and renders trusted repos list", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();

    render(
      <WorktreeSettingsPanel
        settings={DEFAULT_SETTINGS}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Automatic per-turn worktree checkpoints",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await user.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      worktreeCheckpointsEnabled: false,
    });

    const row = await screen.findByTestId("trusted-repo-row");
    expect(within(row).getByText("Helix App")).toBeInTheDocument();
    expect(within(row).getByText("Trusted")).toBeInTheDocument();
    expect(within(row).getByText(".helix.yaml")).toBeInTheDocument();
    expect(within(row).getByText(".worktreeinclude")).toBeInTheDocument();
  });

  it("opens portaled Add Repo modal using SearchableConfigSelect (zero native select) and saves trust", async () => {
    const user = userEvent.setup();

    const { container } = render(
      <WorktreeSettingsPanel
        settings={DEFAULT_SETTINGS}
        onUpdateSettings={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("trusted-repo-row")).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("add-trusted-repo-btn"));

    const modal = await screen.findByTestId("manage-worktree-trust-modal");
    expect(modal).toBeInTheDocument();
    expect(modal.className).toContain("z-[60]");
    // Verify AGENTS.md rule: zero native <select> elements
    expect(container.querySelectorAll("select").length).toBe(0);
    expect(document.body.querySelectorAll("select").length).toBe(0);

    await user.click(screen.getByTestId("modal-save-trust-btn"));
    await waitFor(() => {
      expect(api.setWorktreeRepoTrust).toHaveBeenCalledWith({
        repoRoot: "/repos/helix",
        trusted: true,
        configHash: "hash123",
      });
    });
  });

  it("revokes repository trust with inline confirmation", async () => {
    const user = userEvent.setup();

    render(
      <WorktreeSettingsPanel
        settings={DEFAULT_SETTINGS}
        onUpdateSettings={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("trusted-repo-row")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Revoke/i }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(api.setWorktreeRepoTrust).toHaveBeenCalledWith({
        repoRoot: "/repos/helix",
        trusted: false,
        configHash: "hash123",
      });
    });
  });

  it("skips null or malformed WorktreeConfigStatus entries and shows a friendly empty state", async () => {
    vi.mocked(api.listProjects).mockResolvedValueOnce([
      {
        id: "p1",
        name: "Helix App",
        description: "",
        instructions: "",
        working_dir: "/repos/one",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "p2",
        name: "Other App",
        description: "",
        instructions: "",
        working_dir: "/repos/two",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.getWorktreeConfig)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({} as never);

    render(
      <WorktreeSettingsPanel
        settings={DEFAULT_SETTINGS}
        onUpdateSettings={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("No Git repositories found yet"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", {
        name: "Automatic per-turn worktree checkpoints",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Cannot read properties of null/),
    ).not.toBeInTheDocument();
  });
});
