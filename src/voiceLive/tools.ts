import type { AppModalName, AppShellControlContext, SidePanelTab } from "../appControl";
import type { SettingsTab } from "../components/SettingsModal";
import type { VoiceLiveUiAction } from "../types";
import type { VoiceLiveToolDeclaration } from "./types";

export const GUARDRAILED_VOICE_LIVE_TOOLS = new Set<string>([
  "delete_session",
  "cancel_session",
  "respond_permission",
]);

export const VOICE_LIVE_TOOL_DECLARATIONS: VoiceLiveToolDeclaration[] = [
  {
    name: "list_projects",
    description:
      "List all projects in Helix with their IDs, names, descriptions, and working directories.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_sessions",
    description:
      "List chat sessions across Helix or for a specific project, including whether each session is currently running or awaiting permission.",
    parameters: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Optional project ID to filter sessions.",
        },
      },
    },
  },
  {
    name: "get_session_status",
    description:
      "Get detailed live status, pending permission requests, streaming preview, and recent messages for a session.",
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "ID of the session to inspect.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "create_session",
    description:
      "Create a new chat session (optionally inside a project) and focus it in the UI.",
    parameters: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Optional project ID to create the session under.",
        },
        title: {
          type: "string",
          description: "Short title for the new session.",
        },
        agentConnectionId: {
          type: "string",
          description: "Optional agent connection ID to assign to the session.",
        },
      },
    },
  },
  {
    name: "switch_session",
    description: "Switch the active Helix UI view to focus an existing session.",
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "ID of the session to switch to.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "delete_session",
    description:
      "Delete a session permanently. Requires explicit user confirmation (confirmed: true).",
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "ID of the session to delete.",
        },
        confirmed: {
          type: "boolean",
          description:
            "Must be true only after the user explicitly confirms deletion.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "send_prompt",
    description:
      "Send a prompt message to a session's coding agent asynchronously.",
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "ID of the target session.",
        },
        content: {
          type: "string",
          description: "Prompt text to send to the agent.",
        },
      },
      required: ["sessionId", "content"],
    },
  },
  {
    name: "cancel_session",
    description:
      "Cancel the currently running agent turn in a session. Requires explicit user confirmation (confirmed: true).",
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "ID of the running session to cancel.",
        },
        confirmed: {
          type: "boolean",
          description:
            "Must be true only after the user explicitly confirms cancellation.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "respond_permission",
    description:
      "Approve or deny a pending tool permission request. Requires explicit user confirmation (confirmed: true).",
    parameters: {
      type: "object",
      properties: {
        requestId: {
          type: "string",
          description: "Pending permission request ID.",
        },
        sessionId: {
          type: "string",
          description: "Session ID if there is a single pending request.",
        },
        decision: {
          type: "string",
          enum: ["allow", "deny"],
          description: "Whether to allow or deny the permission request.",
        },
        optionId: {
          type: "string",
          description: "Optional explicit permission option ID.",
        },
        scope: {
          type: "string",
          description: "Optional permission scope (e.g. once, session_tool).",
        },
        confirmed: {
          type: "boolean",
          description:
            "Must be true only after the user explicitly confirms the decision.",
        },
      },
    },
  },
  {
    name: "answer_question",
    description: "Answer an agent's ask_question prompt in a session.",
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "ID of the session waiting for an answer.",
        },
        answer: {
          type: "string",
          description: "The user's answer to send to the agent.",
        },
      },
      required: ["sessionId", "answer"],
    },
  },
  {
    name: "navigate_ui",
    description:
      "Navigate the Helix UI (e.g., open settings, select a project, open memory or MCP modal, or switch side panels).",
    parameters: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "Target view or modal (e.g., settings, memory, mcp_servers, usage_report, command_palette, create_project, backends, project, side_panel, sidebar, none).",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID when navigating to a session or side panel.",
        },
        projectId: {
          type: "string",
          description: "Optional project ID when selecting a project.",
        },
        settingsTab: {
          type: "string",
          description:
            "Optional settings tab when target is 'settings' (chat, agents, secrets, memory, browser, appearance, shortcuts, about, voice).",
        },
        panel: {
          type: "string",
          description:
            "Optional side panel tab when target is 'side_panel' (files, changes, browser, console, log, subagents, launcher).",
        },
      },
      required: ["target"],
    },
  },
];

export function buildVoiceLiveSystemInstruction(options?: {
  focusedSessionId?: string | null;
  focusedSessionTitle?: string | null;
  selectedProjectName?: string | null;
}): string {
  const contextLines: string[] = [];
  if (options?.selectedProjectName) {
    contextLines.push(`Active project: ${options.selectedProjectName}`);
  }
  if (options?.focusedSessionId) {
    const titlePart = options.focusedSessionTitle
      ? ` ("${options.focusedSessionTitle}")`
      : "";
    contextLines.push(`Focused session: ${options.focusedSessionId}${titlePart}`);
  }

  const contextSection =
    contextLines.length > 0
      ? `\n\nCurrent Workspace Context:\n${contextLines.map((l) => `- ${l}`).join("\n")}`
      : "";

  return [
    "You are Helix Live Voice, a fast, natural, hands-free voice controller for the Helix AI coding workspace.",
    "Speak concisely and conversationally (1-3 short sentences unless the user asks for detail). Avoid reading raw IDs, stack traces, or long code blocks aloud.",
    "",
    "Capabilities & Tools:",
    "- You can inspect projects and sessions (list_projects, list_sessions, get_session_status).",
    "- You can create, switch, and navigate sessions or UI panels (create_session, switch_session, navigate_ui).",
    "- You can send prompts and answer agent questions (send_prompt, answer_question).",
    "- You can cancel running turns, delete sessions, and approve/deny permission requests (cancel_session, delete_session, respond_permission).",
    "",
    "Safety & Tiered Confirmation Guardrails:",
    "- Low-risk actions (listing, checking status, creating/switching sessions, navigating UI, sending prompts, answering questions) can be executed immediately.",
    "- High-risk actions (delete_session, cancel_session, respond_permission) ALWAYS require explicit verbal confirmation from the user first.",
    "- Never pass confirmed: true unless the user has explicitly confirmed that exact action in speech. If a tool returns confirmationRequired: true, state the action summary clearly and ask the user to confirm before retrying with confirmed: true.",
    "",
    "Proactive Workspace Events:",
    "- You may receive [Helix Event] system updates while agents work in the background.",
    "- For permission requests or agent questions: alert the user promptly and concisely.",
    "- For session completions or errors: give a brief, helpful one-sentence update.",
  ].join("\n") + contextSection;
}

const KNOWN_MODALS = new Set<string>([
  "settings",
  "command_palette",
  "memory",
  "usage_report",
  "mcp_servers",
  "create_project",
  "backends",
  "none",
]);

const KNOWN_SIDE_PANEL_TABS = new Set<string>([
  "launcher",
  "files",
  "changes",
  "browser",
  "console",
  "log",
  "subagents",
]);

/**
 * Apply a `VoiceLiveUiAction` emitted by `execute_voice_live_tool` or the
 * `voice-live-ui-action` Helix event onto the shell's `AppShellControlContext`.
 */
export function applyVoiceLiveUiAction(
  uiAction: VoiceLiveUiAction,
  ctx: AppShellControlContext,
): boolean {
  if (!uiAction || typeof uiAction.action !== "string") return false;

  if (uiAction.action === "switch_session") {
    const sid = typeof uiAction.sessionId === "string" ? uiAction.sessionId.trim() : "";
    if (!sid) return false;
    const session =
      ctx.getOpenSessions().find((s) => s.id === sid) ??
      ctx.getAllSessions().find((s) => s.id === sid);
    if (session) {
      ctx.focusSession(session);
      return true;
    }
    if (typeof uiAction.projectId === "string" && uiAction.projectId.trim()) {
      ctx.selectProject(uiAction.projectId.trim());
    }
    return false;
  }

  if (uiAction.action === "session_deleted") {
    const sid = typeof uiAction.sessionId === "string" ? uiAction.sessionId.trim() : "";
    if (!sid) return false;
    ctx.closeSession(sid);
    return true;
  }

  if (uiAction.action === "navigate_ui") {
    const target = typeof uiAction.target === "string" ? uiAction.target.trim().toLowerCase() : "";
    if (!target) return false;

    if (KNOWN_MODALS.has(target)) {
      const settingsTab =
        target === "settings" && typeof uiAction.settingsTab === "string" && uiAction.settingsTab.trim()
          ? (uiAction.settingsTab.trim() as SettingsTab)
          : undefined;
      ctx.openModal(target as AppModalName, settingsTab);
      return true;
    }

    if (target === "project" && typeof uiAction.projectId === "string" && uiAction.projectId.trim()) {
      ctx.selectProject(uiAction.projectId.trim());
      return true;
    }

    if (target === "sidebar") {
      ctx.setSidebarOpen(!ctx.getSidebarOpen());
      return true;
    }

    if (target === "side_panel" || KNOWN_SIDE_PANEL_TABS.has(target)) {
      const targetSessionId =
        (typeof uiAction.sessionId === "string" && uiAction.sessionId.trim()) ||
        ctx.getFocusedSessionId();
      if (!targetSessionId) return false;
      const handle = ctx.getSessionHandle(targetSessionId);
      if (!handle) return false;
      const panelTab =
        typeof uiAction.panel === "string" && KNOWN_SIDE_PANEL_TABS.has(uiAction.panel.trim())
          ? (uiAction.panel.trim() as SidePanelTab)
          : KNOWN_SIDE_PANEL_TABS.has(target)
            ? (target as SidePanelTab)
            : undefined;
      handle.setSidePanel({ open: true, tab: panelTab });
      return true;
    }

    if (target === "session" && typeof uiAction.sessionId === "string" && uiAction.sessionId.trim()) {
      const sid = uiAction.sessionId.trim();
      const session =
        ctx.getOpenSessions().find((s) => s.id === sid) ??
        ctx.getAllSessions().find((s) => s.id === sid);
      if (session) {
        ctx.focusSession(session);
        return true;
      }
    }
  }

  return false;
}
