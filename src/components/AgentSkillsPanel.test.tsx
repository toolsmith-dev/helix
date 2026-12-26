import { render, screen, waitFor, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AgentSkillsPanel, {
  AGENT_SKILLS_CHANGED_EVENT,
} from "./AgentSkillsPanel";
import * as api from "../api";
import type { AgentSkill } from "../types";

vi.mock("../api", () => ({
  listAgentSkills: vi.fn(),
  getAgentSkill: vi.fn(),
  saveAgentSkill: vi.fn(),
  deleteAgentSkill: vi.fn(),
  importGitSkills: vi.fn(),
  setAgentSkillEnabled: vi.fn(),
  getAgentSkillsCatalogInjectionEnabled: vi.fn(),
  setAgentSkillsCatalogInjectionEnabled: vi.fn(),
}));

const writableGlobalSkill: AgentSkill = {
  skillKey: "global:agents:code-review",
  name: "code-review",
  description: "Review diffs for correctness and security",
  scope: "global",
  source: "agents",
  isWritable: true,
  enabled: true,
  shadowedBy: null,
  filePath: "/home/user/.agents/skills/code-review/SKILL.md",
  baseDir: "/home/user/.agents/skills/code-review",
  license: "MIT",
  compatibility: "Requires git",
  allowedTools: "Bash(git:*)",
  paths: ["*.rs", "*.ts"],
  metadata: { author: "helix" },
  disableModelInvocation: false,
  resources: {
    scripts: ["scripts/lint.py"],
    references: ["references/checklist.md"],
    assets: [],
  },
  warnings: [],
  body: "# Code Review\n1. Inspect diff.",
};

const readOnlyVendorSkill: AgentSkill = {
  skillKey: "global:claude:refactor",
  name: "refactor",
  description: "Safely refactor modules",
  scope: "global",
  source: "claude",
  isWritable: false,
  enabled: true,
  shadowedBy: "project:agents:refactor",
  filePath: "/home/user/.claude/skills/refactor/SKILL.md",
  baseDir: "/home/user/.claude/skills/refactor",
  paths: [],
  metadata: {},
  disableModelInvocation: false,
  resources: {
    scripts: ["scripts/ast.py"],
    references: [],
    assets: ["assets/template.txt"],
  },
  warnings: ["Missing 'license' field"],
  body: "# Refactor\nKeep tests passing.",
};

describe("AgentSkillsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getAgentSkillsCatalogInjectionEnabled).mockResolvedValue(
      false,
    );
    vi.mocked(api.setAgentSkillsCatalogInjectionEnabled).mockResolvedValue(
      undefined,
    );
  });

  it("renders discovered skills with badges and never renders an inline create form", async () => {
    vi.mocked(api.listAgentSkills).mockResolvedValue([
      writableGlobalSkill,
      readOnlyVendorSkill,
    ]);

    render(<AgentSkillsPanel mode="global" />);

    expect(await screen.findByText("/code-review")).toBeInTheDocument();
    expect(screen.getByText("/refactor")).toBeInTheDocument();
    expect(screen.getByText(".agents")).toBeInTheDocument();
    expect(screen.getByText(".claude")).toBeInTheDocument();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.getByText("Shadowed")).toBeInTheDocument();
    expect(screen.getByText("1 reference")).toBeInTheDocument();
    expect(screen.getByText("1 asset")).toBeInTheDocument();
    expect(screen.getByText("1 warning")).toBeInTheDocument();

    // No inline form or dialog rendered initially
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Skill Name/i)).not.toBeInTheDocument();
  });

  it("creates a new skill via portal modal and dispatches changed event", async () => {
    const user = userEvent.setup();
    const changedSpy = vi.fn();
    window.addEventListener(AGENT_SKILLS_CHANGED_EVENT, changedSpy);

    vi.mocked(api.listAgentSkills)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([writableGlobalSkill]);
    vi.mocked(api.saveAgentSkill).mockResolvedValue(writableGlobalSkill);

    try {
      render(<AgentSkillsPanel mode="global" />);

      expect(
        await screen.findByText(/No Agent Skills discovered yet/i),
      ).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: /Add your first skill/i }),
      );

      const dialog = screen.getByRole("dialog", { name: /Add Agent Skill/i });
      expect(dialog).toBeInTheDocument();

      await user.type(
        within(dialog).getByLabelText(/Skill Name/i),
        "Code Review",
      );
      expect(within(dialog).getByLabelText(/Skill Name/i)).toHaveValue(
        "code-review",
      );

      await user.type(
        within(dialog).getByLabelText(/Description/i),
        "Review diffs for correctness and security",
      );
      await user.type(
        within(dialog).getByLabelText(/Instructions/i),
        "# Code Review",
      );

      await user.click(
        within(dialog).getByRole("button", { name: /Save Skill/i }),
      );

      await waitFor(() => {
        expect(api.saveAgentSkill).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: "global",
            projectId: null,
            name: "code-review",
            description: "Review diffs for correctness and security",
            body: "# Code Review",
            originalName: null,
          }),
        );
      });

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await screen.findByText("/code-review")).toBeInTheDocument();
      expect(changedSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(AGENT_SKILLS_CHANGED_EVENT, changedSpy);
    }
  });

  it("edits, toggles, and deletes writable skills", async () => {
    const user = userEvent.setup();
    const changedSpy = vi.fn();
    window.addEventListener(AGENT_SKILLS_CHANGED_EVENT, changedSpy);

    vi.mocked(api.listAgentSkills)
      .mockResolvedValueOnce([writableGlobalSkill])
      .mockResolvedValueOnce([writableGlobalSkill])
      .mockResolvedValueOnce([{ ...writableGlobalSkill, enabled: false }])
      .mockResolvedValueOnce([]);
    vi.mocked(api.getAgentSkill).mockResolvedValue(writableGlobalSkill);
    vi.mocked(api.saveAgentSkill).mockResolvedValue(writableGlobalSkill);
    vi.mocked(api.setAgentSkillEnabled).mockResolvedValue(undefined);
    vi.mocked(api.deleteAgentSkill).mockResolvedValue(undefined);

    try {
      render(<AgentSkillsPanel mode="global" />);
      expect(await screen.findByText("/code-review")).toBeInTheDocument();

      // Edit skill
      await user.click(
        screen.getByRole("button", { name: "Edit /code-review" }),
      );
      const dialog = await screen.findByRole("dialog", {
        name: "Edit /code-review",
      });
      await waitFor(() => {
        expect(api.getAgentSkill).toHaveBeenCalledWith(
          "global:agents:code-review",
          null,
        );
      });
      await user.click(
        within(dialog).getByRole("button", { name: /Save Skill/i }),
      );
      await waitFor(() => {
        expect(api.saveAgentSkill).toHaveBeenCalledWith(
          expect.objectContaining({
            originalName: "code-review",
          }),
        );
      });

      // Toggle enabled
      const toggle = screen.getByRole("switch", {
        name: "Toggle /code-review",
      });
      await user.click(toggle);
      await waitFor(() => {
        expect(api.setAgentSkillEnabled).toHaveBeenCalledWith(
          "global:agents:code-review",
          false,
          null,
        );
      });

      // Delete with confirmation
      await user.click(
        screen.getByRole("button", { name: "Delete /code-review" }),
      );
      expect(
        screen.getByText(/and its directory from disk/i),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /Confirm Delete/i }));

      await waitFor(() => {
        expect(api.deleteAgentSkill).toHaveBeenCalledWith(
          "global",
          "code-review",
          null,
        );
      });
      expect(changedSpy).toHaveBeenCalledTimes(3);
    } finally {
      window.removeEventListener(AGENT_SKILLS_CHANGED_EVENT, changedSpy);
    }
  });

  it("opens read-only vendor skills in View mode and supports duplicating to .agents/skills", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentSkills).mockResolvedValue([readOnlyVendorSkill]);
    vi.mocked(api.getAgentSkill).mockResolvedValue(readOnlyVendorSkill);

    render(<AgentSkillsPanel mode="global" />);
    expect(await screen.findByText("/refactor")).toBeInTheDocument();

    // No Edit or Delete buttons for read-only vendor skill
    expect(
      screen.queryByRole("button", { name: "Edit /refactor" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete /refactor" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "View /refactor" }));
    const dialog = await screen.findByRole("dialog", {
      name: "View /refactor",
    });

    expect(
      within(dialog).getByText("/home/user/.claude/skills/refactor/SKILL.md"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("scripts/ast.py")).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: /Save Skill/i }),
    ).not.toBeInTheDocument();

    // Duplicate switches modal to Create mode with prefilled values
    await user.click(
      within(dialog).getByRole("button", {
        name: /Duplicate to \.agents\/skills/i,
      }),
    );
    expect(
      screen.getByRole("dialog", { name: /Add Agent Skill/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Skill Name/i)).toHaveValue("refactor");
    expect(
      screen.getByRole("button", { name: /Save Skill/i }),
    ).toBeInTheDocument();
  });

  it("disables Add Skill in project mode when workingDir is empty", async () => {
    vi.mocked(api.listAgentSkills).mockResolvedValue([]);

    render(<AgentSkillsPanel mode="project" projectId="p1" workingDir="" />);

    expect(
      await screen.findByText(/Set a project working directory/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add Skill/i })).toBeDisabled();
    expect(
      screen.queryByRole("switch", {
        name: /Include skills catalog in new sessions/i,
      }),
    ).not.toBeInTheDocument();
  });

  it("renders catalog injection toggle disabled by default in global mode and persists changes", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentSkills).mockResolvedValue([]);
    vi.mocked(api.getAgentSkillsCatalogInjectionEnabled).mockResolvedValue(
      false,
    );

    render(<AgentSkillsPanel mode="global" />);

    const toggle = await screen.findByRole("switch", {
      name: /Include skills catalog in new sessions/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await user.click(toggle);

    await waitFor(() => {
      expect(api.setAgentSkillsCatalogInjectionEnabled).toHaveBeenCalledWith(
        true,
      );
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("renders Import from Git button only in global mode", async () => {
    vi.mocked(api.listAgentSkills).mockResolvedValue([]);

    render(<AgentSkillsPanel mode="global" />);
    expect(
      screen.getByRole("button", { name: /Import from Git/i }),
    ).toBeInTheDocument();
    cleanup();

    render(<AgentSkillsPanel mode="project" projectId="p1" workingDir="/repo" />);
    expect(
      screen.queryByRole("button", { name: /Import from Git/i }),
    ).not.toBeInTheDocument();
  });

  it("imports skills from a git repo and dispatches changed event", async () => {
    const user = userEvent.setup();
    const changedSpy = vi.fn();
    window.addEventListener(AGENT_SKILLS_CHANGED_EVENT, changedSpy);

    const importedSkills: AgentSkill[] = [
      {
        skillKey: "global:agents:code-review",
        name: "code-review",
        description: "Review code",
        scope: "global",
        source: "agents",
        isWritable: true,
        enabled: true,
        shadowedBy: null,
        filePath: "",
        baseDir: "",
        paths: [],
        resources: { scripts: [], references: [], assets: [] },
        warnings: [],
        metadata: {},
        disableModelInvocation: false,
      },
      {
        skillKey: "global:agents:release-notes",
        name: "release-notes",
        description: "Generate release notes",
        scope: "global",
        source: "agents",
        isWritable: true,
        enabled: true,
        shadowedBy: null,
        filePath: "",
        baseDir: "",
        paths: [],
        resources: { scripts: [], references: [], assets: [] },
        warnings: [],
        metadata: {},
        disableModelInvocation: false,
      },
    ];

    vi.mocked(api.listAgentSkills).mockResolvedValue(importedSkills);
    vi.mocked(api.importGitSkills).mockResolvedValue(importedSkills);

    render(<AgentSkillsPanel mode="global" />);

    const input = screen.getByLabelText(/git repository url/i);
    await user.clear(input);
    await user.type(input, "https://github.com/obra/superpowers");
    await user.click(screen.getByRole("button", { name: /^Import$/ }));

    await waitFor(() => {
      expect(api.importGitSkills).toHaveBeenCalledWith(
        "https://github.com/obra/superpowers",
      );
    });
    await waitFor(() => {
      expect(screen.getByText("/code-review")).toBeInTheDocument();
    });
    expect(screen.getByText("/release-notes")).toBeInTheDocument();
    expect(changedSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/error/i)).not.toBeInTheDocument();

    window.removeEventListener(AGENT_SKILLS_CHANGED_EVENT, changedSpy);
  });

  it("shows import error when git import fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentSkills).mockResolvedValue([]);
    vi.mocked(api.importGitSkills).mockRejectedValue(
      new Error("No valid SKILL.md skill packages found"),
    );

    render(<AgentSkillsPanel mode="global" />);

    const input = screen.getByLabelText(/git repository url/i);
    await user.clear(input);
    await user.type(input, "https://github.com/obra/superpowers");
    await user.click(screen.getByRole("button", { name: /^Import$/ }));

    await waitFor(() => {
      expect(screen.getByText(/No valid SKILL.md skill packages found/i)).toBeInTheDocument();
    });
    expect(api.importGitSkills).toHaveBeenCalledWith(
      "https://github.com/obra/superpowers",
    );
  });
});
