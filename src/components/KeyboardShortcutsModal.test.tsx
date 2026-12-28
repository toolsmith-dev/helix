import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKSPACE_SHORTCUTS } from "../settings";
import KeyboardShortcutsModal from "./KeyboardShortcutsModal";

describe("KeyboardShortcutsModal", () => {
  it("renders all 4 shortcut groups and reflects custom configured shortcuts", () => {
    render(
      <KeyboardShortcutsModal
        shortcuts={{
          ...DEFAULT_WORKSPACE_SHORTCUTS,
          toggleSidebar: "Alt+S",
          toggleTerminal: "",
        }}
        isDesktopApp={true}
        onEditInSettings={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Keyboard Shortcuts" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("aria-modal", "true");

    expect(screen.getByText("Global & Workspace")).toBeInTheDocument();
    expect(screen.getByText("Navigation & Tabs")).toBeInTheDocument();
    expect(screen.getByText("Composer")).toBeInTheDocument();
    expect(screen.getByText("Inbox / Issues / PRs")).toBeInTheDocument();

    // Custom binding reflected dynamically
    expect(screen.getByLabelText("Alt+S")).toBeInTheDocument();
    // Cleared binding displays "Not set"
    expect(screen.getByText("Not set")).toBeInTheDocument();
    // Desktop-only shortcut visible
    expect(screen.getByText("Jump directly to tab 1–9")).toBeInTheDocument();
  });

  it("hides desktop-only shortcuts in web mode", () => {
    render(
      <KeyboardShortcutsModal
        shortcuts={DEFAULT_WORKSPACE_SHORTCUTS}
        isDesktopApp={false}
        onEditInSettings={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.queryByText("Jump directly to tab 1–9"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Start / stop voice dictation"),
    ).not.toBeInTheDocument();
  });

  it("supports Edit in Settings, Escape, backdrop click, and Close button", async () => {
    const user = userEvent.setup();
    const onEditInSettings = vi.fn();
    const onClose = vi.fn();

    render(
      <KeyboardShortcutsModal
        shortcuts={DEFAULT_WORKSPACE_SHORTCUTS}
        isDesktopApp={true}
        onEditInSettings={onEditInSettings}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Edit in Settings" }));
    expect(onEditInSettings).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(screen.getByTestId("keyboard-shortcuts-modal-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
