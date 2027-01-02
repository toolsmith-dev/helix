import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatMacrosSettingsPanel from "./ChatMacrosSettingsPanel";
import * as api from "../api";

vi.mock("../api", () => ({
  listChatMacros: vi.fn(),
  createChatMacro: vi.fn(),
  updateChatMacro: vi.fn(),
  deleteChatMacro: vi.fn(),
}));

describe("ChatMacrosSettingsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists macros and opens a modal dialog to add and delete macros", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listChatMacros)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "m1",
          trigger: "mergerelease",
          description: "Release flow",
          template: "commit merge and tag for release",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ])
      .mockResolvedValueOnce([]);
    vi.mocked(api.createChatMacro).mockResolvedValue({
      id: "m1",
      trigger: "mergerelease",
      description: "Release flow",
      template: "commit merge and tag for release",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.deleteChatMacro).mockResolvedValue(undefined);

    render(<ChatMacrosSettingsPanel />);

    expect(
      await screen.findByText(/No global macros yet/i),
    ).toBeInTheDocument();
    // Form should not be rendered inline
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Add your first macro/i }),
    );
    expect(
      screen.getByRole("dialog", { name: /Add macro/i }),
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText(/Trigger/i), "mergerelease");
    await user.type(screen.getByLabelText(/Description/i), "Release flow");
    await user.type(
      screen.getByLabelText(/Prompt Template/i),
      "commit merge and tag for release",
    );
    await user.click(screen.getByRole("button", { name: /Save Macro/i }));

    await waitFor(() => {
      expect(api.createChatMacro).toHaveBeenCalledWith(
        "mergerelease",
        "Release flow",
        "commit merge and tag for release",
      );
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText("!mergerelease")).toBeInTheDocument();
    expect(
      screen.getByText("commit merge and tag for release"),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Delete !mergerelease/i }),
    );
    await waitFor(() => {
      expect(api.deleteChatMacro).toHaveBeenCalledWith("m1");
    });
  });

  it("offers the Add Macro CTA in the section header and opens the dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listChatMacros).mockResolvedValue([]);

    render(<ChatMacrosSettingsPanel />);

    expect(
      await screen.findByRole("button", { name: /Add your first macro/i }),
    ).toBeInTheDocument();
    const headerButton = screen.getByTestId("macros-add-header-btn");
    expect(headerButton).toHaveTextContent(/Add Macro/i);

    await user.click(headerButton);
    expect(screen.getByRole("dialog", { name: /Add macro/i })).toBeInTheDocument();
  });

  it("does not duplicate the Add Macro CTA when macros already exist", async () => {
    vi.mocked(api.listChatMacros).mockResolvedValue([
      {
        id: "m1",
        trigger: "ship",
        description: "",
        template: "ship it",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<ChatMacrosSettingsPanel />);

    expect(await screen.findByText("!ship")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /^Add Macro$/i }),
    ).toHaveLength(1);
  });
});
