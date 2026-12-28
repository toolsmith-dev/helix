import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import TeamworkDrawer from "./teamwork/TeamworkDrawer";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import { baseSession, resetSessionViewMocks } from "./sessionViewTestHelpers";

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

vi.mock("./teamwork/TeamworkDrawer", () => ({
  default: vi.fn(() => null),
}));

describe("SessionView teamwork auto-scroll wiring", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
  });

  it("forwards activeSettings.autoScrollChat through TeamworkDrawer", async () => {
    vi.mocked(listen).mockImplementation(async () => () => {});
    const run = {
      id: "tw-run-wiring",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build app",
      status: "completed",
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    };
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([run]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run,
      tasks: [],
      notes: [],
      stats: {
        runId: run.id,
        totalTurns: 1,
        totalSteps: 1,
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: 0,
        totalTokens: 150,
        totalLlmMs: 500,
        totalToolMs: 0,
        plannerTokens: 150,
        byTask: {},
      },
    });
    const drawer = vi.mocked(TeamworkDrawer);
    drawer.mockClear();

    render(
      <SessionView
        session={baseSession}
        settings={{ ...DEFAULT_SETTINGS, autoScrollChat: false }}
        onBack={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Team Board" }));
    await waitFor(() => expect(drawer).toHaveBeenCalled());
    const props = drawer.mock.calls[drawer.mock.calls.length - 1]?.[0];
    expect(props).toMatchObject({ autoScrollChat: false });
  });
});
