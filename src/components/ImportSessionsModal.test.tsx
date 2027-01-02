import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import ImportSessionsModal from "./ImportSessionsModal";
import * as api from "../api";
import type { DiscoveredExternalSession, Project } from "../types";

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return {
    ...actual,
    discoverExternalSessions: vi.fn(),
    previewExternalSession: vi.fn(),
    importExternalSessions: vi.fn(),
  };
});

const MOCK_PROJECTS: Project[] = [
  {
    id: "proj-1",
    name: "Alpha Repo",
    description: "",
    working_dir: "C:/dev/alpha",
    instructions: "",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  },
];

const MOCK_SESSIONS: DiscoveredExternalSession[] = [
  {
    id: "claude_code:c1",
    source: "claude_code",
    sourceSessionId: "c1",
    sourcePath: "/home/user/.claude/projects/alpha/c1.jsonl",
    title: "Refactor auth middleware",
    projectPath: "C:/dev/alpha",
    messageCount: 4,
    startedAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-20T10:05:00Z",
    previewSnippet: "Please refactor the JWT middleware.",
  },
  {
    id: "codex:x1",
    source: "codex",
    sourceSessionId: "x1",
    sourcePath: "/home/user/.codex/sessions/2026/12/21/rollout-1.jsonl",
    title: "Add retry backoff",
    projectPath: "C:/dev/beta",
    messageCount: 2,
    startedAt: "2026-12-21T08:00:00Z",
    updatedAt: "2026-12-21T08:02:00Z",
    previewSnippet: "Add retry backoff to webhook client",
  },
];

describe("ImportSessionsModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.discoverExternalSessions).mockResolvedValue(MOCK_SESSIONS);
    vi.mocked(api.previewExternalSession).mockResolvedValue({
      session: MOCK_SESSIONS[0],
      messages: [
        { role: "user", content: "Please refactor the JWT middleware.", timestamp: "2026-12-20T10:00:00Z" },
        { role: "assistant", content: "Extracted token verification cleanly.", timestamp: "2026-12-20T10:01:00Z" },
      ],
    });
    vi.mocked(api.importExternalSessions).mockResolvedValue({
      imported: [
        {
          sessionId: "helix-sess-1",
          title: "Refactor auth middleware",
          source: "claude_code",
          sourcePath: MOCK_SESSIONS[0].sourcePath,
          projectId: "proj-1",
          messageCount: 2,
        },
      ],
      skipped: 0,
      errors: [],
    });
  });

  it("discovers, previews, filters, and imports selected external sessions without native select elements", async () => {
    const onClose = vi.fn();
    const onImported = vi.fn();

    render(
      <ImportSessionsModal
        projects={MOCK_PROJECTS}
        onClose={onClose}
        onImported={onImported}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "Import Sessions" });
    expect(dialog.querySelectorAll("select")).toHaveLength(0);

    // Discovered sessions + live preview of first session
    expect(await screen.findByText("Refactor auth middleware")).toBeInTheDocument();
    expect(screen.getByText("Add retry backoff")).toBeInTheDocument();
    expect(
      await screen.findByText("Extracted token verification cleanly."),
    ).toBeInTheDocument();

    // Filter by search
    fireEvent.change(screen.getByLabelText("Filter discovered sessions"), {
      target: { value: "JWT" },
    });
    expect(screen.getByText("Refactor auth middleware")).toBeInTheDocument();
    expect(screen.queryByText("Add retry backoff")).not.toBeInTheDocument();

    // Select session and import
    fireEvent.click(screen.getByRole("checkbox", { name: /Select Refactor auth middleware/i }));
    fireEvent.click(screen.getByRole("button", { name: /Import 1 Session/i }));

    await waitFor(() => {
      expect(api.importExternalSessions).toHaveBeenCalledWith({
        items: [
          {
            source: "claude_code",
            sourcePath: MOCK_SESSIONS[0].sourcePath,
          },
        ],
        projectId: null,
        matchProjectByPath: true,
      });
    });

    expect(onImported).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Imported 1 session\./i)).toBeInTheDocument();
  });

  it.each([
    ["null", null],
    ["a non-array object", { sessions: [] }],
  ])(
    "renders the modal with an empty session list when discover_external_sessions resolves to %s",
    async (_label, payload) => {
      vi.mocked(api.discoverExternalSessions).mockResolvedValueOnce(
        payload as never,
      );

      render(
        <ImportSessionsModal
          projects={MOCK_PROJECTS}
          onClose={vi.fn()}
          onImported={vi.fn()}
        />,
      );

      expect(
        await screen.findByRole("dialog", { name: "Import Sessions" }),
      ).toBeInTheDocument();
      expect(
        await screen.findByText("No local sessions found"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Close" }),
      ).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(
        /Cannot read properties of null/,
      );
    },
  );
});
