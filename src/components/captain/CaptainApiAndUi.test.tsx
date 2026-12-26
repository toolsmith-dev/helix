import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PermissionRequestCard from "../PermissionRequestCard";
import ProjectSidebar from "../ProjectSidebar";
import type {
  CaptainWakeup,
  PermissionRequestEvent,
  Project,
  Session,
} from "../../types";

const invokeMock = vi.fn();

vi.mock("../../backend", () => ({
  backendInvoke: (...args: unknown[]) => invokeMock(...args),
  backendListen: vi.fn(async () => () => {}),
  getActiveRemoteBackend: () => null,
  getDeviceId: () => "test-device",
  isLocalBackend: () => true,
  isTauriEnv: () => false,
  validateServerUrl: () => ({ ok: true, normalizedUrl: "", hostname: "" }),
}));

import {
  cancelCaptainWakeup,
  clearCompletedCaptainWorkstreams,
  createSession,
  dismissCaptainWorkstream,
  getCaptainLiveState,
  listAllWorkstreams,
  listCaptainWakeups,
  listCaptainWorkstreams,
  listMessagesForSession,
  restoreCaptainWorkstream,
  setCaptainWorkstreamStatus,
} from "../../api";

describe("Captain Mode API camelCase contracts", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({});
  });

  it("passes sessionKind in camelCase for project-scoped and workspace-wide Captain sessions", async () => {
    await createSession("proj-1", "Captain · Demo", "agent-1", undefined, "captain");
    expect(invokeMock).toHaveBeenCalledWith("create_session", {
      projectId: "proj-1",
      title: "Captain · Demo",
      agentConnectionId: "agent-1",
      sessionKind: "captain",
    });

    await createSession(null, "Workspace Captain", undefined, undefined, "captain");
    expect(invokeMock).toHaveBeenCalledWith("create_session", {
      projectId: null,
      title: "Workspace Captain",
      agentConnectionId: null,
      sessionKind: "captain",
    });
  });

  it("passes includeInternal to list_messages_for_session and exposes Captain live-state/workstreams RPCs", async () => {
    await listMessagesForSession("cap-1");
    expect(invokeMock).toHaveBeenCalledWith("list_messages_for_session", {
      sessionId: "cap-1",
    });

    await listMessagesForSession("cap-1", true);
    expect(invokeMock).toHaveBeenCalledWith("list_messages_for_session", {
      sessionId: "cap-1",
      includeInternal: true,
    });

    await getCaptainLiveState("cap-1");
    expect(invokeMock).toHaveBeenCalledWith("get_captain_live_state", {
      sessionId: "cap-1",
    });

    await listCaptainWorkstreams("cap-1");
    expect(invokeMock).toHaveBeenCalledWith("list_captain_workstreams", {
      sessionId: "cap-1",
    });

    await listAllWorkstreams();
    expect(invokeMock).toHaveBeenCalledWith("list_all_workstreams", {
      projectId: null,
      includeDismissed: true,
    });

    await listAllWorkstreams({ projectId: "proj-1", includeDismissed: false });
    expect(invokeMock).toHaveBeenCalledWith("list_all_workstreams", {
      projectId: "proj-1",
      includeDismissed: false,
    });

    await dismissCaptainWorkstream("ws-1");
    expect(invokeMock).toHaveBeenCalledWith("dismiss_captain_workstream", {
      sessionId: "ws-1",
    });

    await restoreCaptainWorkstream("ws-1");
    expect(invokeMock).toHaveBeenCalledWith("restore_captain_workstream", {
      sessionId: "ws-1",
    });

    await clearCompletedCaptainWorkstreams("cap-1");
    expect(invokeMock).toHaveBeenCalledWith(
      "clear_completed_captain_workstreams",
      {
        sessionId: "cap-1",
      },
    );

    await setCaptainWorkstreamStatus("ws-1", "merged");
    expect(invokeMock).toHaveBeenCalledWith("set_captain_workstream_status", {
      sessionId: "ws-1",
      status: "merged",
    });

    await listCaptainWakeups("cap-1");
    expect(invokeMock).toHaveBeenCalledWith("list_captain_wakeups", {
      sessionId: "cap-1",
    });

    const conditionalPayload: CaptainWakeup[] = [
      {
        id: "wk-cond-1",
        sessionId: "cap-1",
        dedupeKey: "pr-106-ci",
        reason: "Wake when PR #106 CI is green",
        fireAt: "2026-12-26T08:05:00.000Z",
        intervalSeconds: 60,
        maxFires: 1,
        fireCount: 0,
        status: "pending",
        createdAt: "2026-12-26T08:00:00.000Z",
        updatedAt: "2026-12-26T08:04:00.000Z",
        lastFiredAt: null,
        checkCommand: "gh pr checks 106 --watch=false",
        checkCwd: "C:\\dev\\helix-acp",
        wakeOn: "exit_0",
        lastCheckOutputHash: null,
        checkCount: 4,
        maxChecks: 60,
        checkTimeoutSeconds: 15,
      },
    ];
    invokeMock.mockResolvedValueOnce(conditionalPayload);
    const wakeups = await listCaptainWakeups("cap-1");
    expect(wakeups).toEqual(conditionalPayload);
    expect(wakeups[0].checkCommand).toBe("gh pr checks 106 --watch=false");
    expect(wakeups[0].wakeOn).toBe("exit_0");
    expect(wakeups[0].checkCount).toBe(4);
    expect(wakeups[0].maxChecks).toBe(60);
    expect(wakeups[0].checkTimeoutSeconds).toBe(15);

    await cancelCaptainWakeup("cap-1", "wk-42");
    expect(invokeMock).toHaveBeenCalledWith("cancel_captain_wakeup", {
      sessionId: "cap-1",
      wakeupId: "wk-42",
    });
  });
});

describe("PermissionRequestCard forwarded child workstream attribution", () => {
  it("displays workstream title, branch, project pill, and opens child session on click", () => {
    const onRespond = vi.fn();
    const onOpenSession = vi.fn();
    const perm: PermissionRequestEvent = {
      requestId: "req-1",
      sessionId: "child-ws-1",
      parentSessionId: "cap-1",
      childSessionTitle: "Backend API Worker",
      childWorktreeBranch: "feat/api-routes",
      childProjectName: "helix-core",
      title: "Run cargo test",
      toolName: "run_command",
      kind: "execute",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };

    render(
      <PermissionRequestCard
        perm={perm}
        hasProject={true}
        onRespond={onRespond}
        onOpenSession={onOpenSession}
      />,
    );

    expect(screen.getByTestId("permission-workstream-attribution")).toBeTruthy();
    expect(screen.getByText("Workstream: Backend API Worker")).toBeTruthy();
    expect(screen.getByText("feat/api-routes")).toBeTruthy();
    expect(screen.getByText("helix-core")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /Workstream: Backend API Worker/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("child-ws-1");

    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(onRespond).toHaveBeenCalledWith("req-1", "allow", "once");
  });
});

describe("ProjectSidebar Captain entry points & badging", () => {
  const project: Project = {
    id: "proj-1",
    name: "Helix App",
    description: "",
    instructions: "",
    working_dir: "C:/dev/helix-acp",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  };

  const captainSession: Session = {
    id: "cap-proj-1",
    project_id: "proj-1",
    title: "Captain · Helix App",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  };

  const childWorkstream: Session = {
    id: "ws-child-1",
    project_id: "proj-1",
    parent_session_id: "cap-proj-1",
    title: "Refactor auth",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "standard",
    created_at: "2026-12-25T00:01:00Z",
    updated_at: "2026-12-25T00:01:00Z",
  };

  it("triggers workspace-wide and project-scoped Captain creation and renders Captains in the CAPTAINS section", () => {
    const onCreateCaptainSession = vi.fn();

    render(
      <ProjectSidebar
        projects={[project]}
        sessionsByProject={{ "proj-1": [captainSession, childWorkstream] }}
        standaloneSessions={[]}
        selectedProjectId="proj-1"
        openSessionIds={["cap-proj-1"]}
        focusedSessionId="cap-proj-1"
        sessionActivity={{}}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onCreateSession={vi.fn()}
        onCreateStandaloneSession={vi.fn()}
        onCreateCaptainSession={onCreateCaptainSession}
        onDeleteSession={vi.fn()}
        onOpenSession={vi.fn()}
        onRenameSession={vi.fn()}
        onOpenBackends={vi.fn()}
        onOpenSettings={vi.fn()}
        activeBackendLabel="Local"
        darkMode={true}
        onToggleDarkMode={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "New Workspace Captain" }),
    );
    expect(onCreateCaptainSession).toHaveBeenCalledWith(null);

    fireEvent.click(
      screen.getByRole("button", { name: "New Captain in Helix App" }),
    );
    expect(onCreateCaptainSession).toHaveBeenCalledWith("proj-1");

    const captainsSection = screen.getByTestId("sidebar-captains-section");
    expect(within(captainsSection).getByText("Captain · Helix App")).toBeTruthy();
    expect(within(captainsSection).getByText("Helix App")).toBeTruthy();
    expect(
      within(captainsSection).queryByTestId("sidebar-captain-badge-cap-proj-1"),
    ).toBeNull();
    expect(
      within(captainsSection).getByRole("button", { name: "1 workstream" }),
    ).toBeTruthy();
  });
});
