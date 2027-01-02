import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CaptainSwitcher from "./CaptainSwitcher";
import type { Project, Session } from "../types";

const projects: Project[] = [
  {
    id: "proj-1",
    name: "helix-acp",
    description: "",
    instructions: "",
    working_dir: "C:/dev/helix-acp",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  },
];

const captainSessions: Session[] = [
  {
    id: "cap-1",
    project_id: null,
    title: "Workspace Captain",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T13:45:00Z",
  },
  {
    id: "cap-2",
    project_id: "proj-1",
    title: "helix-acp Captain",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
  },
];

describe("CaptainSwitcher", () => {
  it("renders the top variant full-width trigger with unread indicator and portaled menu", async () => {
    const user = userEvent.setup();
    const onSelectCaptainSession = vi.fn();
    const onNewCaptainSession = vi.fn();

    render(
      <CaptainSwitcher
        variant="top"
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        runningSessionIds={new Set(["cap-2"])}
        unreadCaptainSessions={{ "cap-2": "milestone" }}
        onSelectCaptainSession={onSelectCaptainSession}
        onNewCaptainSession={onNewCaptainSession}
      />,
    );

    const trigger = screen.getByTestId("simple-captain-switcher");
    expect(trigger).toHaveAttribute("data-captain-variant", "top");
    expect(trigger).toHaveTextContent("Workspace Captain");
    expect(trigger.className).toContain("w-full");
    expect(trigger.parentElement?.className).toContain("w-full");
    const unreadDot = within(trigger).getByTestId(
      "simple-captain-switcher-unread-dot",
    );
    expect(unreadDot).toHaveAttribute("data-unread-kind", "milestone");
    expect(unreadDot.className).toContain("bg-emerald-500");

    await user.click(trigger);
    const menu = screen.getByTestId("simple-captain-switcher-menu");
    expect(menu.parentElement).toBe(document.body);
    expect(menu.className).toContain("z-[49]");
    expect(screen.getByText("Captain Threads")).toBeInTheDocument();
    expect(
      within(menu).queryByTestId("simple-captain-rename-btn"),
    ).not.toBeInTheDocument();

    const row = screen.getByRole("menuitem", { name: /helix-acp Captain/i });
    expect(within(row).getByLabelText("Running")).toBeInTheDocument();
    await user.click(row);
    expect(onSelectCaptainSession).toHaveBeenCalledWith(captainSessions[1]);
    expect(
      screen.queryByTestId("simple-captain-switcher-menu"),
    ).not.toBeInTheDocument();

    await user.click(trigger);
    expect(screen.getByTestId("simple-captain-switcher-menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByTestId("simple-captain-switcher-menu"),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens the new Captain scope picker from the top variant menu", async () => {
    const user = userEvent.setup();
    const onNewCaptainSession = vi.fn();

    render(
      <CaptainSwitcher
        variant="top"
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={onNewCaptainSession}
      />,
    );

    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-new-captain-btn"));
    expect(
      screen.getByTestId("simple-new-captain-scope-picker"),
    ).toBeInTheDocument();
    await user.click(screen.getByTestId("simple-new-captain-project-proj-1"));
    expect(onNewCaptainSession).toHaveBeenCalledWith("proj-1");
  });

  it("shows the unread status dot on the bar variant trigger for another unread Captain thread", () => {
    render(
      <CaptainSwitcher
        variant="bar"
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        unreadCaptainSessions={{ "cap-2": "milestone" }}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId("simple-captain-switcher");
    expect(trigger).toHaveAttribute("data-captain-variant", "bar");
    const dot = within(trigger).getByTestId(
      "simple-captain-switcher-unread-dot",
    );
    expect(dot).toHaveAttribute("data-unread-kind", "milestone");
    expect(dot.className).toContain("bg-emerald-500");
  });

  it("renames only the active Captain from the switcher menu", async () => {
    const user = userEvent.setup();
    const onRenameCaptainSession = vi.fn().mockResolvedValue(undefined);

    render(
      <CaptainSwitcher
        variant="bar"
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-2"
        projects={projects}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onRenameCaptainSession={onRenameCaptainSession}
      />,
    );

    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-captain-rename-btn"));
    const form = screen.getByTestId("simple-captain-rename-form");
    const input = within(form).getByTestId(
      "simple-captain-rename-input",
    ) as HTMLInputElement;
    expect(input.value).toBe("helix-acp Captain");

    const save = within(form).getByTestId("simple-captain-rename-save");
    await user.clear(input);
    await user.type(input, "   ");
    expect(save).toBeDisabled();

    await user.type(input, "Renamed project Captain");
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() => {
      expect(onRenameCaptainSession).toHaveBeenCalledWith(
        captainSessions[1],
        "Renamed project Captain",
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("simple-captain-switcher-menu"),
      ).not.toBeInTheDocument();
    });
  });

  it("returns from the rename form to the thread list when cancelled", async () => {
    const user = userEvent.setup();
    render(
      <CaptainSwitcher
        variant="top"
        captainSessions={captainSessions}
        activeCaptainSessionId="cap-1"
        projects={projects}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onRenameCaptainSession={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId("simple-captain-switcher"));
    await user.click(screen.getByTestId("simple-captain-rename-btn"));
    expect(screen.getByTestId("simple-captain-rename-form")).toBeInTheDocument();
    await user.click(screen.getByTestId("simple-captain-rename-cancel"));
    expect(
      screen.queryByTestId("simple-captain-rename-form"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Captain Threads")).toBeInTheDocument();
  });
});
