import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { __resetWsStateForTest } from "./backend";
import { DEFAULT_WORKSPACE_SHORTCUTS } from "./settings";
import * as api from "./api";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedListen = vi.mocked(listen);

describe("api Tauri invoke wrappers", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    mockedInvoke.mockResolvedValue(undefined);
  });

  it("uses camelCase keys for project commands", async () => {
    await api.createProject("Helix", "Desc", "Inst", "C:\\dev", "a1", '{"model":"m1"}', "allow_all");
    expect(mockedInvoke).toHaveBeenCalledWith("create_project", {
      name: "Helix",
      description: "Desc",
      instructions: "Inst",
      workingDir: "C:\\dev",
      defaultAgentConnectionId: "a1",
      defaultConfigOptions: '{"model":"m1"}',
      permissionPolicy: "allow_all",
    });

    await api.updateProject("p1", "Helix2", "D2", "I2", "C:\\temp", "a2", '{"mode":"plan"}', "ask");
    expect(mockedInvoke).toHaveBeenCalledWith("update_project", {
      id: "p1",
      name: "Helix2",
      description: "D2",
      instructions: "I2",
      workingDir: "C:\\temp",
      defaultAgentConnectionId: "a2",
      defaultConfigOptions: '{"mode":"plan"}',
      permissionPolicy: "ask",
    });

    await api.listProjects();
    expect(mockedInvoke).toHaveBeenCalledWith("list_projects");

    await api.getProject("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_project", { id: "p1" });

    await api.deleteProject("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_project", { id: "p1" });
  });

  it("uses camelCase keys for skill commands", async () => {
    await api.createSkill("p1", "Rust", "Use cargo");
    expect(mockedInvoke).toHaveBeenCalledWith("create_skill", {
      projectId: "p1",
      name: "Rust",
      content: "Use cargo",
    });

    await api.listSkillsForProject("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_skills_for_project", {
      projectId: "p1",
    });

    await api.updateSkill("sk1", "Rust2", "Content2");
    expect(mockedInvoke).toHaveBeenCalledWith("update_skill", {
      id: "sk1",
      name: "Rust2",
      content: "Content2",
    });

    await api.deleteSkill("sk1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_skill", { id: "sk1" });
  });

  it("uses camelCase keys for agent skills commands", async () => {
    await api.listAgentSkills();
    expect(mockedInvoke).toHaveBeenCalledWith("list_agent_skills", {
      projectId: null,
    });

    await api.listAgentSkills("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_agent_skills", {
      projectId: "p1",
    });

    await api.getAgentSkill("project:agents:code-review", "p1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_agent_skill", {
      skillKey: "project:agents:code-review",
      projectId: "p1",
    });

    const input = {
      scope: "project" as const,
      projectId: "p1",
      name: "code-review",
      description: "Review diffs carefully",
      body: "# Steps\n1. Read diff",
      license: "MIT",
      compatibility: "Requires git",
      allowedTools: "Bash(git:*)",
      paths: ["*.rs"],
      metadata: { author: "helix" },
      disableModelInvocation: false,
      originalName: null,
    };
    await api.saveAgentSkill(input);
    expect(mockedInvoke).toHaveBeenCalledWith("save_agent_skill", { input });

    await api.deleteAgentSkill("project", "code-review", "p1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_agent_skill", {
      scope: "project",
      name: "code-review",
      projectId: "p1",
    });

    await api.setAgentSkillEnabled("global:claude:refactor", false, "p1");
    expect(mockedInvoke).toHaveBeenCalledWith("set_agent_skill_enabled", {
      skillKey: "global:claude:refactor",
      enabled: false,
      projectId: "p1",
    });

    await api.getAgentSkillsCatalogInjectionEnabled();
    expect(mockedInvoke).toHaveBeenCalledWith(
      "get_agent_skills_catalog_injection_enabled",
    );

    await api.setAgentSkillsCatalogInjectionEnabled(true);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "set_agent_skills_catalog_injection_enabled",
      { enabled: true },
    );
  });

  it("uses camelCase keys for session, message, and ACP commands", async () => {
    await api.createSession("p1", "New chat", "a1");
    expect(mockedInvoke).toHaveBeenCalledWith("create_session", {
      projectId: "p1",
      title: "New chat",
      agentConnectionId: "a1",
    });

    await api.createSession("p1", "New chat");
    expect(mockedInvoke).toHaveBeenCalledWith("create_session", {
      projectId: "p1",
      title: "New chat",
      agentConnectionId: null,
    });

    await api.createSession(null, "Quick chat");
    expect(mockedInvoke).toHaveBeenCalledWith("create_session", {
      projectId: null,
      title: "Quick chat",
      agentConnectionId: null,
    });

    await api.listSessionsForProject("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_sessions_for_project", {
      projectId: "p1",
    });

    await api.listStandaloneSessions();
    expect(mockedInvoke).toHaveBeenCalledWith("list_standalone_sessions");

    await api.updateSessionAgent("s1", "a2");
    expect(mockedInvoke).toHaveBeenCalledWith("update_session_agent", {
      id: "s1",
      agentConnectionId: "a2",
    });

    await api.createMessage("s1", "user", "hi");
    expect(mockedInvoke).toHaveBeenCalledWith("create_message", {
      sessionId: "s1",
      role: "user",
      content: "hi",
    });

    await api.listMessagesForSession("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_messages_for_session", {
      sessionId: "s1",
    });

    await api.connectAcpSession("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("connect_acp_session", {
      sessionId: "s1",
    });

    await api.probeAgentConfigOptions("a1", "C:\\temp");
    expect(mockedInvoke).toHaveBeenCalledWith("probe_agent_config_options", {
      agentConnectionId: "a1",
      workingDir: "C:\\temp",
    });

    await api.setSessionConfigOption("s1", "model", "gemini-4-neon");
    expect(mockedInvoke).toHaveBeenCalledWith("set_session_config_option", {
      sessionId: "s1",
      configId: "model",
      value: "gemini-4-neon",
    });

    await api.respondPermission("req-1", "allow", "project_tool");
    expect(mockedInvoke).toHaveBeenCalledWith("respond_permission", {
      requestId: "req-1",
      optionId: "allow",
      scope: "project_tool",
    });

    await api.listPermissionRules("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_permission_rules", {
      projectId: "p1",
    });

    await api.deletePermissionRule("r1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_permission_rule", {
      id: "r1",
    });

    await api.openFileLink("C:/temp/a.txt");
    expect(mockedInvoke).toHaveBeenCalledWith("open_file_link", {
      path: "C:/temp/a.txt",
    });

    await api.sendPrompt("s1", "hello");
    expect(mockedInvoke).toHaveBeenCalledWith("send_prompt", {
      sessionId: "s1",
      content: "hello",
    });

    await api.sendPrompt("s1", "team", undefined, {
      requestTeamwork: true,
      teamPresetId: null,
      teamPresetName: null,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("send_prompt", {
      sessionId: "s1",
      content: "team",
      executionPreference: {
        requestTeamwork: true,
        teamPresetId: null,
        teamPresetName: null,
      },
    });

    await api.sendPrompt("s1", "standard", undefined, {
      requestTeamwork: false,
      delegationPreference: "standard",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("send_prompt", {
      sessionId: "s1",
      content: "standard",
      executionPreference: {
        requestTeamwork: false,
        delegationPreference: "standard",
      },
    });

    await api.sendPrompt("s1", "auto", undefined, {
      requestTeamwork: false,
      delegationPreference: "auto",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("send_prompt", {
      sessionId: "s1",
      content: "auto",
    });

    await api.setDefaultAgentConnection("a2");
    expect(mockedInvoke).toHaveBeenCalledWith("set_default_agent_connection", {
      id: "a2",
    });

    await api.detectAgentExecutable("deepseek-harness");
    expect(mockedInvoke).toHaveBeenCalledWith("detect_agent_executable", {
      presetId: "deepseek-harness",
    });

    await api.pickExecutableFile();
    expect(mockedInvoke).toHaveBeenCalledWith("pick_executable_file");

    await api.cancelPrompt("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("cancel_prompt", {
      sessionId: "s1",
    });

    await api.listSessionWorkspaceFiles("s1", "App");
    expect(mockedInvoke).toHaveBeenCalledWith("list_session_workspace_files", {
      sessionId: "s1",
      query: "App",
    });

    await api.listSessionWorkspaceDirectory("s1", "src");
    expect(mockedInvoke).toHaveBeenCalledWith("list_session_workspace_directory", {
      sessionId: "s1",
      path: "src",
    });

    await api.listSessionRemoteDirectory("s1", "/home/justim");
    expect(mockedInvoke).toHaveBeenCalledWith("list_session_remote_directory", {
      sessionId: "s1",
      path: "/home/justim",
    });

    await api.sendPrompt("s1", "look", [
      { kind: "image", data: "AQID", mimeType: "image/png", name: "a.png" },
      { kind: "file", data: "SGVsbG8=", mimeType: "text/plain", name: "notes.txt", size: 5 },
    ]);
    expect(mockedInvoke).toHaveBeenCalledWith("send_prompt", {
      sessionId: "s1",
      content: "look",
      attachments: [
        { kind: "image", data: "AQID", mimeType: "image/png", name: "a.png" },
        { kind: "file", data: "SGVsbG8=", mimeType: "text/plain", name: "notes.txt", size: 5 },
      ],
    });

    await api.testAgentConnection("a1");
    expect(mockedInvoke).toHaveBeenCalledWith("test_agent_connection", {
      agentConnectionId: "a1",
    });

    await api.checkSessionAgentAuth("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("check_session_agent_auth", {
      sessionId: "s1",
    });

    await api.createMessage("s1", "user", "look", [
      { kind: "image", data: "AQID", mimeType: "image/png", name: "shot.png" },
      { kind: "file", data: "SGVsbG8=", mimeType: "text/plain", name: "notes.txt", size: 5 },
    ]);
    expect(mockedInvoke).toHaveBeenCalledWith("create_message", {
      sessionId: "s1",
      role: "user",
      content: "look",
      attachments: [
        { kind: "image", data: "AQID", mimeType: "image/png", name: "shot.png" },
        { kind: "file", data: "SGVsbG8=", mimeType: "text/plain", name: "notes.txt", size: 5 },
      ],
    });

    await api.sessionSupportsImages("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("session_supports_images", {
      sessionId: "s1",
    });

    await api.listSessionAvailableCommands("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_session_available_commands", {
      sessionId: "s1",
    });

    await api.readSubagentActivity("conv-123");
    expect(mockedInvoke).toHaveBeenCalledWith("read_subagent_activity", {
      conversationId: "conv-123",
    });

    await api.createSessionWorktree("s1", "feat/x");
    expect(mockedInvoke).toHaveBeenCalledWith("create_session_worktree", {
      sessionId: "s1",
      branchName: "feat/x",
    });

    await api.commitSessionChanges("s1", "Fix bug");
    expect(mockedInvoke).toHaveBeenCalledWith("commit_session_changes", {
      sessionId: "s1",
      message: "Fix bug",
    });

    await api.getMemoryConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_memory_config");

    await api.retainMemory({ scope: "project", projectId: "p1" }, "Fact", ["tag"], "manual", true);
    expect(mockedInvoke).toHaveBeenCalledWith("retain_memory", {
      scope: { scope: "project", projectId: "p1" },
      content: "Fact",
      tags: ["tag"],
      source: "manual",
      pinned: true,
    });

    await api.pickDirectory("C:\\dev");
    expect(mockedInvoke).toHaveBeenCalledWith("pick_directory", {
      initialDir: "C:\\dev",
    });

    await api.pickDirectory();
    expect(mockedInvoke).toHaveBeenCalledWith("pick_directory", {
      initialDir: null,
    });

    await api.listFilesystemEntries("/home/user", {
      includeFiles: true,
      showHidden: true,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("list_filesystem_entries", {
      path: "/home/user",
      includeFiles: true,
      showHidden: true,
    });

    await api.listFilesystemEntries();
    expect(mockedInvoke).toHaveBeenCalledWith("list_filesystem_entries", {
      path: null,
      includeFiles: false,
      showHidden: false,
    });

    await api.createDirectory("/home/user", "new-proj");
    expect(mockedInvoke).toHaveBeenCalledWith("create_directory", {
      parentPath: "/home/user",
      name: "new-proj",
    });

    await api.createMcpServer("fs", "stdio", '{"command":"npx"}', true);
    expect(mockedInvoke).toHaveBeenCalledWith("create_mcp_server", {
      name: "fs",
      transport: "stdio",
      config: '{"command":"npx"}',
      enabledByDefault: true,
    });

    await api.listMcpServers();
    expect(mockedInvoke).toHaveBeenCalledWith("list_mcp_servers");

    await api.updateMcpServer("m1", "fs", "http", '{"url":"http://localhost"}', false);
    expect(mockedInvoke).toHaveBeenCalledWith("update_mcp_server", {
      id: "m1",
      name: "fs",
      transport: "http",
      config: '{"url":"http://localhost"}',
      enabledByDefault: false,
    });

    await api.deleteMcpServer("m1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_mcp_server", { id: "m1" });

    await api.updateProjectMcpServers("p1", ["m1"]);
    expect(mockedInvoke).toHaveBeenCalledWith("update_project_mcp_servers", {
      projectId: "p1",
      serverIds: ["m1"],
    });

    await api.updateSessionMcpServers("s1", null);
    expect(mockedInvoke).toHaveBeenCalledWith("update_session_mcp_servers", {
      sessionId: "s1",
      serverIds: null,
    });

    await api.updateProjectMemory("p1", "hindsight", "bank-1");
    expect(mockedInvoke).toHaveBeenCalledWith("update_project_memory", {
      projectId: "p1",
      memoryProvider: "hindsight",
      memoryBankId: "bank-1",
    });

    await api.getBrowserConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_browser_config");

    await api.getQuickChatPermissionPolicy();
    expect(mockedInvoke).toHaveBeenCalledWith(
      "get_quick_chat_permission_policy",
    );

    await api.updateQuickChatPermissionPolicy("allow_all");
    expect(mockedInvoke).toHaveBeenCalledWith(
      "update_quick_chat_permission_policy",
      { policy: "allow_all" },
    );

    await api.getTerminalConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_terminal_config");

    await api.updateTerminalConfig({ preferredShell: "cmd" });
    expect(mockedInvoke).toHaveBeenCalledWith("update_terminal_config", {
      config: { preferredShell: "cmd" },
    });

    await api.listAvailableShells();
    expect(mockedInvoke).toHaveBeenCalledWith("list_available_shells");

    await api.browserOpen("https://example.com");
    expect(mockedInvoke).toHaveBeenCalledWith("browser_open", {
      url: "https://example.com",
      sessionId: null,
    });

    await api.browserPopoutWindow("https://example.com");
    expect(mockedInvoke).toHaveBeenCalledWith("browser_popout_window", {
      url: "https://example.com",
    });

    await api.browserScroll("down", 300);
    expect(mockedInvoke).toHaveBeenCalledWith("browser_scroll", {
      direction: "down",
      amount: 300,
      sessionId: null,
    });

    await api.browserClickAt(0.25, 0.75);
    expect(mockedInvoke).toHaveBeenCalledWith("browser_click_at", {
      xRatio: 0.25,
      yRatio: 0.75,
      sessionId: null,
    });

    await api.browserSendKey("Enter");
    expect(mockedInvoke).toHaveBeenCalledWith("browser_send_key", {
      key: "Enter",
      text: null,
      sessionId: null,
    });

    await api.browserManualLogin("https://github.com/login");
    expect(mockedInvoke).toHaveBeenCalledWith("browser_manual_login", {
      url: "https://github.com/login",
      sessionId: null,
    });

    await api.getSessionStats("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_session_stats", {
      sessionId: "s1",
    });

    await api.getAutostartEnabled();
    expect(mockedInvoke).toHaveBeenCalledWith("get_autostart_enabled");

    await api.setAutostartEnabled(true);
    expect(mockedInvoke).toHaveBeenCalledWith("set_autostart_enabled", {
      enabled: true,
    });

    await api.getEmbeddedServerStatus();
    expect(mockedInvoke).toHaveBeenCalledWith("get_embedded_server_status");

    await api.setEmbeddedServerConfig(true, "0.0.0.0", 7878);
    expect(mockedInvoke).toHaveBeenCalledWith("set_embedded_server_config", {
      enabled: true,
      host: "0.0.0.0",
      port: 7878,
    });

    await api.generateEmbeddedPairingCode();
    expect(mockedInvoke).toHaveBeenCalledWith("generate_embedded_pairing_code");

    await api.listEmbeddedPairedDevices();
    expect(mockedInvoke).toHaveBeenCalledWith("list_embedded_paired_devices");

    await api.revokeEmbeddedPairedDevice("dev-1");
    expect(mockedInvoke).toHaveBeenCalledWith("revoke_embedded_paired_device", {
      id: "dev-1",
    });

    await api.listTeamPresets("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_team_presets", {
      projectId: "p1",
    });

    await api.startTeamworkRun({
      sessionId: "s1",
      goalPrompt: "Build teamwork",
      autoRunPlan: false,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("start_teamwork_run", {
      input: {
        sessionId: "s1",
        goalPrompt: "Build teamwork",
        autoRunPlan: false,
      },
    });

    await api.approveTeamworkRun("run-1");
    expect(mockedInvoke).toHaveBeenCalledWith("approve_teamwork_run", {
      runId: "run-1",
    });

    await api.resumeTeamworkRun("run-1");
    expect(mockedInvoke).toHaveBeenCalledWith("resume_teamwork_run", {
      runId: "run-1",
    });

    await api.retryTeamworkTask("t1", "implementer", "a1");
    expect(mockedInvoke).toHaveBeenCalledWith("retry_teamwork_task", {
      taskId: "t1",
      assignedRole: "implementer",
      agentConnectionId: "a1",
      configOptions: null,
      roleOverrides: null,
    });

    await api.mergeTeamworkTaskWorktree("t1");
    expect(mockedInvoke).toHaveBeenCalledWith("merge_teamwork_task_worktree", {
      taskId: "t1",
    });

    await api.generateTeamPreset({
      description: "Build a 2D game",
      projectId: "p1",
      agentConnectionId: "a1",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("generate_team_preset", {
      input: {
        description: "Build a 2D game",
        projectId: "p1",
        agentConnectionId: "a1",
      },
    });

    await api.checkAgentSupportsMcpHttp("a1", "C:\\dev");
    expect(mockedInvoke).toHaveBeenCalledWith("check_agent_supports_mcp_http", {
      agentConnectionId: "a1",
      workingDir: "C:\\dev",
    });

    await api.refineTeamworkPlan("run-1", "Split T2 into smaller tasks");
    expect(mockedInvoke).toHaveBeenCalledWith("refine_teamwork_plan", {
      runId: "run-1",
      feedback: "Split T2 into smaller tasks",
    });

    await api.readSessionWorkspaceFile("s1", "src/main.ts");
    expect(mockedInvoke).toHaveBeenCalledWith("read_session_workspace_file", {
      sessionId: "s1",
      path: "src/main.ts",
    });

    await api.listSecrets();
    expect(mockedInvoke).toHaveBeenCalledWith("list_secrets");

    await api.createSecret("gh-pat", "val-1", "GitHub");
    expect(mockedInvoke).toHaveBeenCalledWith("create_secret", {
      name: "gh-pat",
      value: "val-1",
      description: "GitHub",
    });

    await api.upsertSecret("gh-pat", "val-2");
    expect(mockedInvoke).toHaveBeenCalledWith("upsert_secret", {
      name: "gh-pat",
      value: "val-2",
      description: null,
    });

    await api.updateSecret("sec-1", { value: "val-3" });
    expect(mockedInvoke).toHaveBeenCalledWith("update_secret", {
      id: "sec-1",
      name: null,
      value: "val-3",
      description: null,
    });

    await api.deleteSecret("sec-1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_secret", { id: "sec-1" });

    await api.getSecretStoreInfo();
    expect(mockedInvoke).toHaveBeenCalledWith("get_secret_store_info");

    await api.getSecretsAccessConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_secrets_access_config");

    await api.saveSecretsAccessConfig({ enabled: true });
    expect(mockedInvoke).toHaveBeenCalledWith("save_secrets_access_config", {
      config: { enabled: true },
    });

    await api.updateProjectSecretsAccess("p1", "enabled");
    expect(mockedInvoke).toHaveBeenCalledWith("update_project_secrets_access", {
      projectId: "p1",
      secretsAccessMode: "enabled",
    });

    await api.updateProjectSecretsAccess("p1", null);
    expect(mockedInvoke).toHaveBeenCalledWith("update_project_secrets_access", {
      projectId: "p1",
      secretsAccessMode: null,
    });

    await api.updateProjectDefaultWorktree("p1", true);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "update_project_default_worktree",
      {
        projectId: "p1",
        defaultUseWorktree: true,
      },
    );

    await api.updateProjectDefaultWorktree("p1", false);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "update_project_default_worktree",
      {
        projectId: "p1",
        defaultUseWorktree: false,
      },
    );

    await api.updateProjectDefaultWorktree("p1", null);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "update_project_default_worktree",
      {
        projectId: "p1",
        defaultUseWorktree: null,
      },
    );

    await api.listSecretPermissionRules();
    expect(mockedInvoke).toHaveBeenCalledWith("list_secret_permission_rules");
  });

  it("uses camelCase keys for app control config and response commands", async () => {
    await api.getAppControlConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_app_control_config");

    await api.updateAppControlConfig({ enabled: true });
    expect(mockedInvoke).toHaveBeenCalledWith("update_app_control_config", {
      config: { enabled: true },
    });

    await api.respondAppControl("req-1", true, { theme: "light" });
    expect(mockedInvoke).toHaveBeenCalledWith("respond_app_control", {
      requestId: "req-1",
      ok: true,
      result: { theme: "light" },
      errorCode: null,
      errorMessage: null,
    });

    await api.respondAppControl("req-2", false, null, "INVALID_PARAMS", "Bad theme");
    expect(mockedInvoke).toHaveBeenCalledWith("respond_app_control", {
      requestId: "req-2",
      ok: false,
      result: null,
      errorCode: "INVALID_PARAMS",
      errorMessage: "Bad theme",
    });
  });

  it("uses exact command names and camelCase args for custom theme persistence", async () => {
    await api.getCustomThemes();
    expect(mockedInvoke).toHaveBeenCalledWith("get_custom_themes");

    const sampleThemes = [
      {
        id: "custom-matrix01" as const,
        name: "Matrix Terminal",
        polarity: "dark" as const,
        basePresetId: "helix-oled" as const,
        overrides: { primary: "135 100% 50%" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    await api.saveCustomThemes(sampleThemes);
    expect(mockedInvoke).toHaveBeenCalledWith("save_custom_themes", {
      themes: sampleThemes,
    });
  });

  it("uses camelCase keys for attachment data, stats, and cleanup commands", async () => {
    await api.getAttachmentData("att-1", "thumb");
    expect(mockedInvoke).toHaveBeenCalledWith("get_attachment_data", {
      attachmentId: "att-1",
      variant: "thumb",
    });

    await api.getAttachmentStorageStats();
    expect(mockedInvoke).toHaveBeenCalledWith("get_attachment_storage_stats");

    await api.cleanupAttachments(30);
    expect(mockedInvoke).toHaveBeenCalledWith("cleanup_attachments", {
      maxAgeDays: 30,
    });

    await api.cleanupAttachments();
    expect(mockedInvoke).toHaveBeenCalledWith("cleanup_attachments", {
      maxAgeDays: null,
    });
  });

  it("handles getAttachmentRemoteUrl, fetchRemoteAttachmentBlob, and uploadAttachmentFile across local and remote backends", async () => {
    const origFetch = globalThis.fetch;
    const origTauri = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    try {
      // Local Tauri mode
      localStorage.clear();
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      localStorage.setItem("helix_active_backend", "local");

      expect(api.getAttachmentRemoteUrl("att-1", "thumb")).toBeNull();
      expect(await api.fetchRemoteAttachmentBlob("att-1", "full")).toBeNull();

      const localFile = new File([new Uint8Array([1, 2, 3])], "pic.png", {
        type: "image/png",
      });
      mockedInvoke.mockResolvedValueOnce({
        id: "att-local-1",
        kind: "image",
        mimeType: "image/png",
        name: "pic.png",
        size: 3,
        hasThumbnail: true,
      });
      const localRes = await api.uploadAttachmentFile(localFile, "s1");
      expect(localRes.id).toBe("att-local-1");
      expect(mockedInvoke).toHaveBeenCalledWith("upload_attachment_bytes", {
        sessionId: "s1",
        bytes: [1, 2, 3],
        mimeType: "image/png",
        name: "pic.png",
        kind: "image",
      });

      // Remote backend mode
      localStorage.setItem("helix_device_id", "dev-test-1");
      localStorage.setItem(
        "helix_remote_backends",
        JSON.stringify([
          {
            id: "remote-1",
            name: "Remote",
            url: "https://helix.example.com/",
            token: "tok-secret",
          },
        ]),
      );
      localStorage.setItem("helix_active_backend", "remote-1");

      const remoteUrl = api.getAttachmentRemoteUrl("att/1", "thumb");
      expect(remoteUrl).toBe(
        "https://helix.example.com/api/attachments/att%2F1?variant=thumb&token=tok-secret&device_id=dev-test-1",
      );

      const mockFetch = vi.fn();
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      // Remote multipart upload
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "att-remote-1",
            kind: "file",
            mimeType: "text/plain",
            name: "notes.txt",
            size: 5,
            hasThumbnail: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const remoteFile = new File(["hello"], "notes.txt", { type: "text/plain" });
      const remoteRes = await api.uploadAttachmentFile(remoteFile, "s2");
      expect(remoteRes.id).toBe("att-remote-1");
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [uploadUrl, uploadInit] = mockFetch.mock.calls[0];
      expect(uploadUrl).toBe("https://helix.example.com/api/attachments");
      expect(uploadInit.method).toBe("POST");
      expect(uploadInit.headers).toEqual({
        Authorization: "Bearer tok-secret",
        "X-Helix-Device-Id": "dev-test-1",
      });
      expect(uploadInit.body).toBeInstanceOf(FormData);

      // Remote blob download uses auth headers, not query-string token
      mockFetch.mockResolvedValueOnce(
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );
      const blob = await api.fetchRemoteAttachmentBlob("att-remote-1", "full");
      expect(blob).not.toBeNull();
      expect(blob?.size).toBe(3);
      expect(blob?.type).toBe("application/octet-stream");
      expect(Array.from(new Uint8Array(await blob!.arrayBuffer()))).toEqual([9, 8, 7]);
      const [dlUrl, dlInit] = mockFetch.mock.calls[1];
      expect(dlUrl).toBe(
        "https://helix.example.com/api/attachments/att-remote-1?variant=full",
      );
      expect(dlInit.headers).toEqual({
        Authorization: "Bearer tok-secret",
        "X-Helix-Device-Id": "dev-test-1",
      });
    } finally {
      globalThis.fetch = origFetch;
      if (origTauri === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = origTauri;
      }
      localStorage.clear();
    }
  });

  it("openExternalBrowserUrl calls local Tauri invoke directly even when connected to a remote backend", async () => {
    const origFetch = globalThis.fetch;
    const origTauri = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    const mockFetch = vi.fn();
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      // Non-Tauri environment should no-op without calling Tauri invoke or fetch
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      await api.openExternalBrowserUrl("https://example.com");
      expect(mockedInvoke).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();

      // Tauri desktop app connected to a remote helix-server should still invoke locally
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      localStorage.setItem(
        "helix_remote_backends",
        JSON.stringify([
          {
            id: "rem-1",
            name: "Workstation",
            url: "https://helix.example.com",
            token: "tok-secret",
          },
        ]),
      );
      localStorage.setItem("helix_active_backend", "rem-1");

      await api.openExternalBrowserUrl("https://example.com/docs");
      expect(mockedInvoke).toHaveBeenCalledWith("open_external_browser_url", {
        url: "https://example.com/docs",
      });
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = origFetch;
      if (origTauri === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = origTauri;
      }
      localStorage.clear();
    }
  });

  it("uses camelCase keys for custom theme commands including AI generation", async () => {
    await api.getCustomThemes();
    expect(mockedInvoke).toHaveBeenCalledWith("get_custom_themes");

    const input = {
      prompt: "make it Matrix themed",
      basePresetId: "helix-oled",
      preferredPolarity: "dark" as const,
      agentConnectionId: "agent-1",
      currentTokens: { background: "225 18% 4.3%" },
    };
    await api.generateCustomTheme(input);
    expect(mockedInvoke).toHaveBeenCalledWith("generate_custom_theme", {
      input,
    });
  });

  it("uses camelCase keys for session context transfer commands", async () => {
    await api.generateSessionHandoffSummary("sess-42");
    expect(mockedInvoke).toHaveBeenCalledWith(
      "generate_session_handoff_summary",
      {
        sessionId: "sess-42",
      },
    );

    await api.switchSessionContext({
      sessionId: "sess-42",
      targetAgentConnectionId: "agent-2",
      targetModelConfigId: "model",
      targetModelValue: "gemini-2.5-pro",
      mode: "compacted",
      summaryOverride: "## Summary\nCarry over task state.",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("switch_session_context", {
      sessionId: "sess-42",
      targetAgentConnectionId: "agent-2",
      targetModelConfigId: "model",
      targetModelValue: "gemini-2.5-pro",
      mode: "compacted",
      summaryOverride: "## Summary\nCarry over task state.",
      replayPendingRequest: null,
    });

    await api.switchSessionContext({
      sessionId: "sess-42",
      mode: "fresh",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("switch_session_context", {
      sessionId: "sess-42",
      targetAgentConnectionId: null,
      targetModelConfigId: null,
      targetModelValue: null,
      mode: "fresh",
      summaryOverride: null,
      replayPendingRequest: null,
    });

    await api.switchSessionContext({
      sessionId: "sess-42",
      mode: "compacted",
      replayPendingRequest: false,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("switch_session_context", {
      sessionId: "sess-42",
      targetAgentConnectionId: null,
      targetModelConfigId: null,
      targetModelValue: null,
      mode: "compacted",
      summaryOverride: null,
      replayPendingRequest: false,
    });
  });

  it("uses camelCase keys for storage management commands", async () => {
    await api.getStorageStats();
    expect(mockedInvoke).toHaveBeenCalledWith("get_storage_stats");

    await api.previewStorageCleanup({
      operation: "prune_tool_payloads",
      olderThanDays: 30,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("preview_storage_cleanup", {
      request: {
        operation: "prune_tool_payloads",
        olderThanDays: 30,
      },
    });

    await api.runStorageCleanup({
      operation: "delete_old_sessions",
      olderThanDays: 90,
      projectId: "proj-1",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("run_storage_cleanup", {
      request: {
        operation: "delete_old_sessions",
        olderThanDays: 90,
        projectId: "proj-1",
      },
    });

    await api.compactDatabase();
    expect(mockedInvoke).toHaveBeenCalledWith("compact_database");

    await api.getStorageRetentionConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_storage_retention_config");

    await api.updateStorageRetentionConfig(true, 30);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "update_storage_retention_config",
      {
        enabled: true,
        retentionDays: 30,
      },
    );
  });

  it("wraps headless server update RPC commands", async () => {
    await api.checkServerUpdate();
    expect(mockedInvoke).toHaveBeenCalledWith("check_server_update");

    await api.applyServerUpdate();
    expect(mockedInvoke).toHaveBeenCalledWith("apply_server_update");

    await api.getServerUpdateConfig();
    expect(mockedInvoke).toHaveBeenCalledWith("get_server_update_config");

    await api.updateServerUpdateConfig(true, 30);
    expect(mockedInvoke).toHaveBeenCalledWith("update_server_update_config", {
      autoUpdateEnabled: true,
      checkIntervalMinutes: 30,
    });
  });

  it("uses camelCase keys for probeWorkerAgentConfigOptions", async () => {
    await api.probeWorkerAgentConfigOptions("node-1", "remote-agent-1", "/srv/app");
    expect(mockedInvoke).toHaveBeenCalledWith("probe_worker_agent_config_options", {
      nodeId: "node-1",
      agentConnectionId: "remote-agent-1",
      workingDir: "/srv/app",
    });

    await api.probeWorkerAgentConfigOptions("node-1", "remote-agent-2");
    expect(mockedInvoke).toHaveBeenCalledWith("probe_worker_agent_config_options", {
      nodeId: "node-1",
      agentConnectionId: "remote-agent-2",
      workingDir: null,
    });
  });

  it("uses camelCase keys for pull request view state and filter preset commands", async () => {
    const sampleFilters = {
      queue: "to_review" as const,
      stateFilter: "open" as const,
      projectFilter: "proj-1",
      providerFilter: "github" as const,
      ciFilter: "failing" as const,
      reviewFilter: "pending" as const,
      authorFilter: "octocat",
      labelFilter: "bug",
      search: "auth",
      sortMode: "updated" as const,
      groupMode: "project" as const,
      density: "compact" as const,
    };

    await api.getPrViewState("inbox");
    expect(mockedInvoke).toHaveBeenCalledWith("get_pr_view_state", {
      scopeKey: "inbox",
    });

    await api.savePrViewState("project:proj-1", sampleFilters, "preset-1");
    expect(mockedInvoke).toHaveBeenCalledWith("save_pr_view_state", {
      scopeKey: "project:proj-1",
      filters: sampleFilters,
      activePresetId: "preset-1",
    });

    await api.savePrViewState("inbox", sampleFilters);
    expect(mockedInvoke).toHaveBeenCalledWith("save_pr_view_state", {
      scopeKey: "inbox",
      filters: sampleFilters,
      activePresetId: null,
    });

    await api.listPrFilterPresets();
    expect(mockedInvoke).toHaveBeenCalledWith("list_pr_filter_presets");

    await api.createPrFilterPreset("My Review Queue", sampleFilters);
    expect(mockedInvoke).toHaveBeenCalledWith("create_pr_filter_preset", {
      name: "My Review Queue",
      filters: sampleFilters,
    });

    await api.updatePrFilterPreset("preset-1", "Renamed Queue", sampleFilters);
    expect(mockedInvoke).toHaveBeenCalledWith("update_pr_filter_preset", {
      id: "preset-1",
      name: "Renamed Queue",
      filters: sampleFilters,
    });

    await api.deletePrFilterPreset("preset-1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_pr_filter_preset", {
      id: "preset-1",
    });
  });

  it("uses camelCase keys for UI preferences and pinned sessions commands", async () => {
    await api.getUiPreferences();
    expect(mockedInvoke).toHaveBeenCalledWith("get_ui_preferences");

    await api.getUiSettings();
    expect(mockedInvoke).toHaveBeenCalledWith("get_ui_settings");

    const sampleSettings = {
      showThinking: false,
      showToolCalls: true,
      showFileDiffs: true,
      expandFileDiffsByDefault: true,
      autoScrollChat: false,
      compactMessages: true,
      autoOpenBrowserPanel: false,
      rememberOpenSessions: true,
      defaultUseWorktree: true,
      worktreeCheckpointsEnabled: true,
      contextTransferDefault: "compacted" as const,
      soundAlertsEnabled: true,
      soundAlertOnFinish: true,
      soundAlertOnError: true,
      soundAlertOnPermission: true,
      soundAlertOnlyWhenUnfocused: false,
      soundAlertPreset: "soft-chime" as const,
      soundAlertVolume: 0.75,
      desktopNotificationsEnabled: true,
      experimentalProjectWorkerSync: false,
      showSidebarMissionControl: true,
      showSidebarWorkflows: true,
      showSidebarInbox: true,
      showSidebarPullRequests: true,
      showSidebarIssues: true,
      workspaceShortcuts: {
        ...DEFAULT_WORKSPACE_SHORTCUTS,
        missionControl: "Ctrl+Shift+M",
        inbox: "Ctrl+Shift+I",
        pullRequests: "Ctrl+Shift+P",
        issues: "Ctrl+Shift+U",
      },
      captainDefaultScope: "project" as const,
      captainAutoOpenWorkstreams: false,
      captainCustomInstructions: "",
      captainDelegationPreference: "auto" as const,
      uiMode: "advanced" as const,
      onboardingCompleted: false,
      maxConcurrentLocalWorkstreams: 3,
      maxConsecutiveAutonomousWakeups: 10,
      captainHeartbeatIntervalSeconds: 300,
      captainThinRouterGuardrailEnabled: true,
      captainThinRouterSoftToolLimit: 6,
      captainThinRouterHardToolLimit: 20,
      captainThinRouterDelegationReminderOnly: false,
      captainDefaultChildAgentId: null,
      captainDefaultChildConfigOptions: {},
      resourceGuardMaxRamPercent: 85,
      resourceGuardMaxCpuPercent: 90,
      resourceGuardMinFreeDiskGb: 10,
      autoCleanupMergedWorktrees: true,
      lowDiskSpaceWarningGb: 15,
      voiceLiveStreaming: false,
      voicePrewarmModel: false,
      autoFallbackEnabled: false,
      autoFallbackOnCredits: true,
      autoFallbackOnRateLimit: true,
      autoFallbackOnProviderUnavailable: true,
      autoFallbackOnAuth: true,
      agentFallbackModels: {},
      autoResumeInterruptedSessions: false,
    };
    await api.updateUiSettings(sampleSettings);
    expect(mockedInvoke).toHaveBeenCalledWith("update_ui_settings", {
      settings: sampleSettings,
    });

    await api.resumeCaptainMonitoring("cap-1");
    expect(mockedInvoke).toHaveBeenCalledWith("resume_captain_monitoring", {
      sessionId: "cap-1",
    });

    await api.getHostResourceSnapshot();
    expect(mockedInvoke).toHaveBeenCalledWith("get_host_resource_snapshot");

    await api.listQueuedWorkstreams();
    expect(mockedInvoke).toHaveBeenCalledWith("list_queued_workstreams");

    await api.forceStartQueuedWorkstream("s-q-1");
    expect(mockedInvoke).toHaveBeenCalledWith("force_start_queued_workstream", {
      sessionId: "s-q-1",
    });

    await api.cancelQueuedWorkstream("s-q-1");
    expect(mockedInvoke).toHaveBeenCalledWith("cancel_queued_workstream", {
      sessionId: "s-q-1",
    });

    await api.listInterruptedSessions();
    expect(mockedInvoke).toHaveBeenCalledWith("list_interrupted_sessions");

    await api.resumeInterruptedSessions();
    expect(mockedInvoke).toHaveBeenCalledWith("resume_interrupted_sessions", {
      all: true,
    });

    await api.resumeInterruptedSessions(["s-int-1", "s-int-2"]);
    expect(mockedInvoke).toHaveBeenCalledWith("resume_interrupted_sessions", {
      sessionIds: ["s-int-1", "s-int-2"],
    });

    await api.dismissInterruptedSessions();
    expect(mockedInvoke).toHaveBeenCalledWith("dismiss_interrupted_sessions", {
      all: true,
    });

    await api.dismissInterruptedSessions(["s-int-1"]);
    expect(mockedInvoke).toHaveBeenCalledWith("dismiss_interrupted_sessions", {
      sessionIds: ["s-int-1"],
    });

    await api.getUiAppearance();
    expect(mockedInvoke).toHaveBeenCalledWith("get_ui_appearance");

    const sampleAppearance = {
      colorMode: "light" as const,
      darkPreset: "nord" as const,
      lightPreset: "warm-alabaster" as const,
      accentColor: "emerald" as const,
      customAccentHex: "#10b981",
      fontSize: "comfortable" as const,
      cornerRadius: "rounded" as const,
    };
    await api.updateUiAppearance(sampleAppearance);
    expect(mockedInvoke).toHaveBeenCalledWith("update_ui_appearance", {
      appearance: sampleAppearance,
    });

    await api.getPinnedSessions();
    expect(mockedInvoke).toHaveBeenCalledWith("get_pinned_sessions");

    await api.setPinnedSessions(["s-1", "s-2"]);
    expect(mockedInvoke).toHaveBeenCalledWith("set_pinned_sessions", {
      sessionIds: ["s-1", "s-2"],
    });

    await api.togglePinSession("s-3");
    expect(mockedInvoke).toHaveBeenCalledWith("toggle_pin_session", {
      sessionId: "s-3",
    });
  });

  it("uses camelCase keys for worker settings sync and skills propagation commands", async () => {
    await api.setWorkerNodePropagateSkills("node-1", true);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "set_worker_node_propagate_skills",
      {
        id: "node-1",
        propagateSkills: true,
      },
    );

    await api.getWorkerSettingsSyncPayload();
    expect(mockedInvoke).toHaveBeenCalledWith(
      "get_worker_settings_sync_payload",
      { options: null },
    );

    const opts = {
      includeUiSettings: true,
      includeAppearance: false,
      includeCustomThemes: true,
      includeFeatureFlags: true,
      includeDefaultAgentPreferences: false,
    };
    await api.getWorkerSettingsSyncPayload(opts);
    expect(mockedInvoke).toHaveBeenCalledWith(
      "get_worker_settings_sync_payload",
      { options: opts },
    );

    await api.syncSettingsToWorkerNode("node-1");
    expect(mockedInvoke).toHaveBeenCalledWith("sync_settings_to_worker_node", {
      nodeId: "node-1",
      options: null,
    });

    await api.syncSettingsToWorkerNode("node-2", opts);
    expect(mockedInvoke).toHaveBeenCalledWith("sync_settings_to_worker_node", {
      nodeId: "node-2",
      options: opts,
    });
  });

  it("uses camelCase keys for ACP provider updater commands", async () => {
    await api.checkAcpProviderUpdates();
    expect(mockedInvoke).toHaveBeenCalledWith("check_acp_provider_updates", {
      presetIds: null,
    });

    await api.checkAcpProviderUpdates(["claude-code", "opencode"]);
    expect(mockedInvoke).toHaveBeenCalledWith("check_acp_provider_updates", {
      presetIds: ["claude-code", "opencode"],
    });

    await api.updateAcpProvider("claude-code");
    expect(mockedInvoke).toHaveBeenCalledWith("update_acp_provider", {
      presetId: "claude-code",
    });

    await api.updateAllAcpProviders();
    expect(mockedInvoke).toHaveBeenCalledWith("update_all_acp_providers", {
      presetIds: null,
    });

    await api.updateAllAcpProviders(["codex", "omp"]);
    expect(mockedInvoke).toHaveBeenCalledWith("update_all_acp_providers", {
      presetIds: ["codex", "omp"],
    });
  });

  it("uses camelCase keys for fleet-wide worker updater commands", async () => {
    await api.checkFleetUpdates();
    expect(mockedInvoke).toHaveBeenCalledWith("check_fleet_updates", {
      nodeIds: null,
    });

    await api.checkFleetUpdates(["node-1", "node-2"]);
    expect(mockedInvoke).toHaveBeenCalledWith("check_fleet_updates", {
      nodeIds: ["node-1", "node-2"],
    });

    await api.runFleetUpdate();
    expect(mockedInvoke).toHaveBeenCalledWith("run_fleet_update", {
      request: {},
    });

    const req = {
      nodeIds: ["node-1"],
      scope: "providers_only" as const,
      presetIds: ["claude-code"],
      maxConcurrency: 2,
    };
    await api.runFleetUpdate(req);
    expect(mockedInvoke).toHaveBeenCalledWith("run_fleet_update", {
      request: req,
    });
  });

  it("uses camelCase keys for source control forceRefresh, rate limits, and GitHub App config", async () => {
    await api.upsertSourceControlConfig(
      "github",
      "github.com",
      "github_app",
      "{{secret:github-app-key}}",
      true,
      "123456",
      "98765432",
    );
    expect(mockedInvoke).toHaveBeenCalledWith("upsert_source_control_config", {
      provider: "github",
      host: "github.com",
      authMode: "github_app",
      tokenRef: "{{secret:github-app-key}}",
      appId: "123456",
      installationId: "98765432",
      enabled: true,
    });

    await api.listSourceControlRateLimits();
    expect(mockedInvoke).toHaveBeenCalledWith("list_source_control_rate_limits");

    await api.listPullRequests("proj-1", { state: "open" }, true);
    expect(mockedInvoke).toHaveBeenCalledWith("list_pull_requests", {
      projectId: "proj-1",
      filter: { state: "open" },
      forceRefresh: true,
    });

    await api.listAllPullRequests({ state: "open" }, true);
    expect(mockedInvoke).toHaveBeenCalledWith("list_all_pull_requests", {
      filter: { state: "open" },
      forceRefresh: true,
    });

    await api.getPullRequest("proj-1", 42, true);
    expect(mockedInvoke).toHaveBeenCalledWith("get_pull_request", {
      projectId: "proj-1",
      number: 42,
      forceRefresh: true,
    });

    await api.getPullRequestDiff("proj-1", 42, true);
    expect(mockedInvoke).toHaveBeenCalledWith("get_pull_request_diff", {
      projectId: "proj-1",
      number: 42,
      forceRefresh: true,
    });

    await api.listIssues("proj-1", { state: "open" }, true);
    expect(mockedInvoke).toHaveBeenCalledWith("list_issues", {
      projectId: "proj-1",
      filter: { state: "open" },
      forceRefresh: true,
    });

    await api.getIssue("proj-1", "101", true);
    expect(mockedInvoke).toHaveBeenCalledWith("get_issue", {
      projectId: "proj-1",
      key: "101",
      forceRefresh: true,
    });
  });

  it("uses camelCase keys for remote-bound session, handoff, and diff commands", async () => {
    await api.createSession("p1", "Remote chat", "remote-agent-1", {
      workerNodeId: "node-linux",
      remoteWorkingDir: "/home/dev/helix",
      remoteSyncMode: "existing_path",
      saveProjectMapping: true,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("create_session", {
      projectId: "p1",
      title: "Remote chat",
      agentConnectionId: "remote-agent-1",
      workerNodeId: "node-linux",
      remoteWorkingDir: "/home/dev/helix",
      remoteSyncMode: "existing_path",
      saveProjectMapping: true,
    });

    const handoffInput = {
      sessionId: "s1",
      targetWorkerNodeId: "node-linux",
      remoteWorkingDir: "/home/dev/helix",
      remoteSyncMode: "existing_path" as const,
      agentConnectionId: "remote-agent-1",
      contextMode: "recent" as const,
      saveProjectMapping: true,
    };
    await api.handoffSessionWorker(handoffInput);
    expect(mockedInvoke).toHaveBeenCalledWith("handoff_session_worker", {
      input: handoffInput,
    });

    await api.getSessionGitDiff("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_session_git_diff", {
      sessionId: "s1",
    });

    await api.getSessionGitDiffView("s1", "branch");
    expect(mockedInvoke).toHaveBeenCalledWith("get_session_git_diff_view", {
      sessionId: "s1",
      scope: "branch",
    });

    await api.getSessionGitDiffView("s1", "branch", false);
    expect(mockedInvoke).toHaveBeenCalledWith("get_session_git_diff_view", {
      sessionId: "s1",
      scope: "branch",
      ignoreWhitespace: false,
    });

    await api.getSessionGitFileDiff("s1", "data/big.json", "branch", true);
    expect(mockedInvoke).toHaveBeenCalledWith("get_session_git_file_diff", {
      sessionId: "s1",
      filePath: "data/big.json",
      scope: "branch",
      ignoreWhitespace: true,
    });
  });

  it("uses camelCase keys for Phase 1 Mission Control & project metadata commands", async () => {
    await api.updateProjectMetadata("p1", {
      lifecycleStatus: "paused",
      pinned: true,
      groupName: "Work",
      sortOrder: 2,
      accentColor: "#3b82f6",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("update_project_metadata", {
      id: "p1",
      input: {
        lifecycleStatus: "paused",
        pinned: true,
        groupName: "Work",
        sortOrder: 2,
        accentColor: "#3b82f6",
      },
    });

    await api.setProjectLifecycleStatus("p1", "archived");
    expect(mockedInvoke).toHaveBeenCalledWith("set_project_lifecycle_status", {
      id: "p1",
      lifecycleStatus: "archived",
    });

    await api.setProjectPinned("p1", true);
    expect(mockedInvoke).toHaveBeenCalledWith("set_project_pinned", {
      id: "p1",
      pinned: true,
    });

    await api.setProjectGroup("p1", "Infra");
    expect(mockedInvoke).toHaveBeenCalledWith("set_project_group", {
      id: "p1",
      groupName: "Infra",
    });

    await api.reorderProjects(["p2", "p1"]);
    expect(mockedInvoke).toHaveBeenCalledWith("reorder_projects", {
      projectIds: ["p2", "p1"],
    });

    await api.getProjectActivityRollup();
    expect(mockedInvoke).toHaveBeenCalledWith("get_project_activity_rollup");

    await api.getProjectActivitySummary("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_project_activity_summary", {
      projectId: "p1",
    });

    await api.listAllQueuedTasks({
      statuses: ["needs_review", "running"],
      projectId: "p1",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("list_all_queued_tasks", {
      statuses: ["needs_review", "running"],
      projectId: "p1",
    });

    await api.getGlobalTaskQueueState();
    expect(mockedInvoke).toHaveBeenCalledWith("get_global_task_queue_state");

    await api.pauseAllTaskQueues();
    expect(mockedInvoke).toHaveBeenCalledWith("pause_all_task_queues");

    await api.resumeAllTaskQueues();
    expect(mockedInvoke).toHaveBeenCalledWith("resume_all_task_queues");

    await api.setGlobalTaskQueuePaused(true);
    expect(mockedInvoke).toHaveBeenCalledWith("set_global_task_queue_paused", {
      paused: true,
    });
  });

  it("wraps Phase 2 Unified Inbox, Notifications, and Session Snooze RPCs", async () => {
    mockedInvoke.mockResolvedValue({} as never);

    await api.getInboxSummary();
    expect(mockedInvoke).toHaveBeenCalledWith("get_inbox_summary");

    await api.listActionNeededItems("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_action_needed_items", {
      projectId: "p1",
    });

    await api.listDismissedInboxActionItems();
    expect(mockedInvoke).toHaveBeenCalledWith(
      "list_dismissed_inbox_action_items",
    );

    await api.dismissInboxActionItem("perm:req-1");
    expect(mockedInvoke).toHaveBeenCalledWith("dismiss_inbox_action_item", {
      itemId: "perm:req-1",
    });

    await api.restoreInboxActionItem("perm:req-1");
    expect(mockedInvoke).toHaveBeenCalledWith("restore_inbox_action_item", {
      itemId: "perm:req-1",
    });

    await api.clearDismissedInboxActionItems();
    expect(mockedInvoke).toHaveBeenCalledWith(
      "clear_dismissed_inbox_action_items",
    );

    await api.listActedCaptainCards();
    expect(mockedInvoke).toHaveBeenCalledWith("list_acted_captain_cards", {});

    await api.listActedCaptainCards("cap-1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_acted_captain_cards", {
      sessionId: "cap-1",
    });

    await api.markCaptainCardActed("cap-1", "msg-1", "Approve & merge");
    expect(mockedInvoke).toHaveBeenCalledWith("mark_captain_card_acted", {
      sessionId: "cap-1",
      messageId: "msg-1",
      selectedLabel: "Approve & merge",
    });

    await api.markCaptainCardActed("cap-1", "msg-2");
    expect(mockedInvoke).toHaveBeenCalledWith("mark_captain_card_acted", {
      sessionId: "cap-1",
      messageId: "msg-2",
    });

    await api.resolvePermissionAction("req-1", "allow_session");
    expect(mockedInvoke).toHaveBeenCalledWith("resolve_permission_action", {
      requestId: "req-1",
      decision: "allow_session",
    });

    await api.answerSessionQuestion("s1", "Yes, proceed");
    expect(mockedInvoke).toHaveBeenCalledWith("answer_session_question", {
      sessionId: "s1",
      answer: "Yes, proceed",
    });

    await api.replyToNotification("n1", "Approved");
    expect(mockedInvoke).toHaveBeenCalledWith("reply_to_notification", {
      notificationId: "n1",
      message: "Approved",
    });

    await api.listNotifications({ unreadOnly: true, projectId: "p1" });
    expect(mockedInvoke).toHaveBeenCalledWith("list_notifications", {
      filter: { unreadOnly: true, projectId: "p1" },
    });

    await api.markNotificationRead("n1");
    expect(mockedInvoke).toHaveBeenCalledWith("mark_notification_read", {
      id: "n1",
    });

    await api.markAllNotificationsRead("p1");
    expect(mockedInvoke).toHaveBeenCalledWith("mark_all_notifications_read", {
      projectId: "p1",
    });

    await api.dismissNotification("n1");
    expect(mockedInvoke).toHaveBeenCalledWith("dismiss_notification", {
      id: "n1",
    });

    await api.dismissAllNotifications();
    expect(mockedInvoke).toHaveBeenCalledWith("dismiss_all_notifications", {});

    await api.snoozeSession("s1", "2026-12-24T09:00:00Z");
    expect(mockedInvoke).toHaveBeenCalledWith("snooze_session", {
      sessionId: "s1",
      snoozedUntil: "2026-12-24T09:00:00Z",
    });

    await api.unsnoozeSession("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("unsnooze_session", {
      sessionId: "s1",
    });
  });

  it("wraps Phase 4 Webhook Automation RPCs", async () => {
    mockedInvoke.mockResolvedValue({} as never);

    await api.rotateAutomationWebhookSecret("auto-1");
    expect(mockedInvoke).toHaveBeenCalledWith("rotate_automation_webhook_secret", {
      id: "auto-1",
      customSecret: null,
    });

    await api.rotateAutomationWebhookSecret("auto-1", "custom-sec-123");
    expect(mockedInvoke).toHaveBeenCalledWith("rotate_automation_webhook_secret", {
      id: "auto-1",
      customSecret: "custom-sec-123",
    });

    const testInput = {
      automationId: "auto-1",
      provider: "github" as const,
      eventType: "pull_request",
      payloadJson: '{"action":"opened"}',
      eventFilterJson: '{"eventTypes":["pull_request"]}',
      promptTemplate: "Review {{event.title}}",
      projectId: "proj-1",
    };
    await api.testAutomationWebhook(testInput);
    expect(mockedInvoke).toHaveBeenCalledWith("test_automation_webhook", {
      input: testInput,
    });

    await api.listWebhookDeliveries("auto-1", 25);
    expect(mockedInvoke).toHaveBeenCalledWith("list_webhook_deliveries", {
      automationId: "auto-1",
      limit: 25,
    });

    await api.getWebhookDelivery("del-1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_webhook_delivery", {
      id: "del-1",
    });
  });

  it("uses camelCase keys for pending message queue RPCs", async () => {
    const emptyState = { items: [], paused: false, priorityId: null };
    mockedInvoke.mockResolvedValue(emptyState as never);

    await api.getPendingMessages("s1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_pending_messages", {
      sessionId: "s1",
    });

    const input = {
      text: "Follow up",
      persistedUserContent: "Follow up",
      promptText: "Follow up",
      attachments: [],
      quotedSnippets: [],
      browserComments: [],
      diffComments: [],
    };
    await api.enqueuePendingMessage("s1", input);
    expect(mockedInvoke).toHaveBeenCalledWith("enqueue_pending_message", {
      sessionId: "s1",
      input,
    });

    await api.removePendingMessage("s1", "pending-1");
    expect(mockedInvoke).toHaveBeenCalledWith("remove_pending_message", {
      sessionId: "s1",
      messageId: "pending-1",
    });

    await api.sendPendingMessageNow("s1", "pending-1");
    expect(mockedInvoke).toHaveBeenCalledWith("send_pending_message_now", {
      sessionId: "s1",
      messageId: "pending-1",
    });

    await api.setPendingQueuePaused("s1", true);
    expect(mockedInvoke).toHaveBeenCalledWith("set_pending_queue_paused", {
      sessionId: "s1",
      paused: true,
    });
  });

  it("subscribes to connector-updated events over Tauri and remote WebSocket transports", async () => {
    const origTauri = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    const origWs = globalThis.WebSocket;
    try {
      // 1. Local Tauri transport
      __resetWsStateForTest();
      localStorage.clear();
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      localStorage.setItem("helix_active_backend", "local");

      const tauriUnlisten = vi.fn();
      let capturedCallback: ((event: { payload: unknown }) => void) | undefined;
      mockedListen.mockImplementationOnce(async (_event, cb) => {
        capturedCallback = cb as (event: { payload: unknown }) => void;
        return tauriUnlisten;
      });

      const localHandler = vi.fn();
      const unlistenLocal = await api.onConnectorUpdated(localHandler);
      expect(mockedListen).toHaveBeenCalledWith(
        "connector-updated",
        expect.any(Function),
      );
      expect(capturedCallback).toBeDefined();

      capturedCallback!({ payload: { connectorId: "conn-1" } });
      expect(localHandler).toHaveBeenCalledWith({ connectorId: "conn-1" });

      capturedCallback!({ payload: null });
      expect(localHandler).toHaveBeenCalledTimes(1);

      unlistenLocal();
      expect(tauriUnlisten).toHaveBeenCalledTimes(1);

      // 2. Remote WebSocket transport
      localStorage.setItem("helix_device_id", "dev-ws-test");
      localStorage.setItem(
        "helix_remote_backends",
        JSON.stringify([
          {
            id: "remote-1",
            name: "Remote",
            url: "https://helix.example.com",
            token: "tok-123",
          },
        ]),
      );
      localStorage.setItem("helix_active_backend", "remote-1");

      let lastWs: {
        onmessage: ((msg: { data: string }) => void) | null;
        readyState: number;
        close: ReturnType<typeof vi.fn>;
      } | null = null;
      class MockWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSED = 3;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((msg: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        close = vi.fn();
        constructor(_url: string) {
          lastWs = this;
        }
      }
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

      const remoteHandler = vi.fn();
      const unlistenRemote = await api.onConnectorUpdated(remoteHandler);
      expect(lastWs).not.toBeNull();

      lastWs!.onmessage?.({
        data: JSON.stringify({
          event: "connector-updated",
          payload: { connectorId: "conn-remote-1" },
        }),
      });
      expect(remoteHandler).toHaveBeenCalledWith({
        connectorId: "conn-remote-1",
      });

      unlistenRemote();
      lastWs!.onmessage?.({
        data: JSON.stringify({
          event: "connector-updated",
          payload: { connectorId: "conn-remote-2" },
        }),
      });
      expect(remoteHandler).toHaveBeenCalledTimes(1);
    } finally {
      __resetWsStateForTest();
      localStorage.clear();
      globalThis.WebSocket = origWs;
      if (origTauri === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = origTauri;
      }
    }
  });

  it("uses camelCase keys for worktree storage summary and cleanup commands", async () => {
    const mockSummary = {
      totalSizeBytes: 3 * 1024 * 1024 * 1024,
      worktreeCount: 2,
      cleanableCount: 1,
      cleanableSizeBytes: 1024 * 1024 * 1024,
      hostFreeDiskBytes: 10 * 1024 * 1024 * 1024,
      lowDiskSpaceWarningGb: 15,
      lowDiskWarning: true,
      projects: [],
      worktrees: [],
    };
    mockedInvoke.mockResolvedValueOnce(mockSummary);
    const summary = await api.listWorktreeStorageSummary();
    expect(mockedInvoke).toHaveBeenCalledWith("list_worktree_storage_summary");
    expect(summary).toEqual(mockSummary);

    const mockReport = {
      removedCount: 1,
      reclaimedBytes: 1024 * 1024 * 1024,
      skippedDirtyCount: 1,
      errors: [],
    };
    mockedInvoke.mockResolvedValueOnce(mockReport);
    const reportDefault = await api.cleanupMergedWorktrees();
    expect(mockedInvoke).toHaveBeenCalledWith("cleanup_merged_worktrees", {
      projectId: null,
      paths: null,
      force: null,
    });
    expect(reportDefault).toEqual(mockReport);

    mockedInvoke.mockResolvedValueOnce(mockReport);
    await api.cleanupMergedWorktrees("proj-1", ["/repo/.helix-worktrees/a"], true);
    expect(mockedInvoke).toHaveBeenCalledWith("cleanup_merged_worktrees", {
      projectId: "proj-1",
      paths: ["/repo/.helix-worktrees/a"],
      force: true,
    });
  });

  it("throws when browser popup blocker blocks openSessionWindow or openWorkspaceWindow", async () => {
    api.resetPopoutWindowGuardsForTesting();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      await expect(
        api.openSessionWindow("sess-blocked", "Blocked Chat"),
      ).rejects.toThrow(/blocked by the browser/i);
      await expect(
        api.openWorkspaceWindow(
          "mission-control",
          { detachedWorkspace: "mission-control" },
          "Mission Control",
        ),
      ).rejects.toThrow(/blocked by the browser/i);

      openSpy.mockReturnValue({ closed: false, focus: vi.fn() } as unknown as Window);
      await expect(
        api.openSessionWindow("sess-ok", "Allowed Chat"),
      ).resolves.toBeUndefined();
      await expect(
        api.openWorkspaceWindow(
          "mission-control",
          { detachedWorkspace: "mission-control" },
          "Mission Control",
        ),
      ).resolves.toBeUndefined();
    } finally {
      api.resetPopoutWindowGuardsForTesting();
      openSpy.mockRestore();
    }
  });

  it("coalesces concurrent openSessionWindow and openWorkspaceWindow Tauri calls per key", async () => {
    api.resetPopoutWindowGuardsForTesting();
    const prevTauri = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    let resolveSession!: () => void;
    let resolveWorkspace!: () => void;
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "open_session_window") {
        return new Promise<void>((res) => {
          resolveSession = res;
        });
      }
      if (cmd === "open_workspace_window") {
        return new Promise<void>((res) => {
          resolveWorkspace = res;
        });
      }
      return Promise.resolve(undefined);
    });

    try {
      const p1 = api.openSessionWindow("sess-race", "Teamwork Chat");
      const p2 = api.openSessionWindow("sess-race", "Teamwork Chat");
      expect(p1).toBe(p2);
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
      expect(mockedInvoke).toHaveBeenCalledWith("open_session_window", {
        sessionId: "sess-race",
        title: "Teamwork Chat",
      });

      const w1 = api.openWorkspaceWindow("inbox", { detachedWorkspace: "inbox" }, "Inbox");
      const w2 = api.openWorkspaceWindow("inbox", { detachedWorkspace: "inbox" }, "Inbox");
      expect(w1).toBe(w2);
      expect(mockedInvoke).toHaveBeenCalledTimes(2);

      resolveSession();
      resolveWorkspace();
      await Promise.all([p1, p2, w1, w2]);

      // Once settled, a subsequent call can invoke again (e.g. to refocus)
      mockedInvoke.mockResolvedValueOnce(undefined);
      await api.openSessionWindow("sess-race", "Teamwork Chat");
      expect(mockedInvoke).toHaveBeenCalledTimes(3);
    } finally {
      api.resetPopoutWindowGuardsForTesting();
      if (prevTauri === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = prevTauri;
      }
    }
  });

  it("reuses and focuses an existing open web popup instead of spawning duplicates", async () => {
    api.resetPopoutWindowGuardsForTesting();
    const fakePopup = { closed: false, focus: vi.fn() };
    const openSpy = vi
      .spyOn(window, "open")
      .mockReturnValue(fakePopup as unknown as Window);
    try {
      await api.openSessionWindow("sess-web-1", "Web Chat");
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(fakePopup.focus).toHaveBeenCalledTimes(1);

      // Second call while popup is still open focuses existing popup without window.open
      await api.openSessionWindow("sess-web-1", "Web Chat");
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(fakePopup.focus).toHaveBeenCalledTimes(2);

      // Once closed, calling openSessionWindow opens a fresh popup
      fakePopup.closed = true;
      const nextPopup = { closed: false, focus: vi.fn() };
      openSpy.mockReturnValue(nextPopup as unknown as Window);
      await api.openSessionWindow("sess-web-1", "Web Chat");
      expect(openSpy).toHaveBeenCalledTimes(2);
      expect(nextPopup.focus).toHaveBeenCalledTimes(1);
    } finally {
      api.resetPopoutWindowGuardsForTesting();
      openSpy.mockRestore();
    }
  });

  it("uses camelCase keys for Helix Workflows CRUD, validation, fork, and startWorkflowRun commands", async () => {
    mockedInvoke.mockResolvedValueOnce([]);
    await api.listWorkflows("proj-1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_workflows", {
      projectId: "proj-1",
    });

    mockedInvoke.mockResolvedValueOnce([]);
    await api.listWorkflows();
    expect(mockedInvoke).toHaveBeenCalledWith("list_workflows", {
      projectId: null,
    });

    mockedInvoke.mockResolvedValueOnce([]);
    await api.listWorkflows(null, { allProjects: true });
    expect(mockedInvoke).toHaveBeenCalledWith("list_workflows", {
      projectId: null,
      allProjects: true,
    });

    mockedInvoke.mockResolvedValueOnce([]);
    await api.listWorkflows("proj-1", { allProjects: false });
    expect(mockedInvoke).toHaveBeenCalledWith("list_workflows", {
      projectId: "proj-1",
    });

    const aiInput = {
      projectId: "proj-1",
      prompt: "Build a workflow",
      agentConnectionId: "agent-1",
      configOptions: { model: "gpt-5", thinking: "high" },
      attachments: [
        { name: "spec.md", mimeType: "text/markdown", text: "# Spec" },
      ],
    };
    mockedInvoke.mockResolvedValueOnce({});
    await api.generateWorkflowWithAi(aiInput);
    expect(mockedInvoke).toHaveBeenCalledWith("generate_workflow_with_ai", {
      input: aiInput,
    });

    mockedInvoke.mockResolvedValueOnce({});
    await api.getWorkflow("builtin:feature-ship", "proj-1");
    expect(mockedInvoke).toHaveBeenCalledWith("get_workflow", {
      workflowId: "builtin:feature-ship",
      projectId: "proj-1",
    });

    mockedInvoke.mockResolvedValueOnce({ valid: true, diagnostics: [] });
    await api.validateWorkflow("apiVersion: helix.workflow/v1", "yaml");
    expect(mockedInvoke).toHaveBeenCalledWith("validate_workflow", {
      rawContent: "apiVersion: helix.workflow/v1",
      format: "yaml",
      projectId: null,
    });

    mockedInvoke.mockResolvedValueOnce({ valid: true, diagnostics: [] });
    await api.validateWorkflow("apiVersion: helix.workflow/v1", "yaml", "proj-1");
    expect(mockedInvoke).toHaveBeenLastCalledWith("validate_workflow", {
      rawContent: "apiVersion: helix.workflow/v1",
      format: "yaml",
      projectId: "proj-1",
    });

    mockedInvoke.mockResolvedValueOnce({ valid: true, diagnostics: [] });
    await api.validateWorkflow(
      "apiVersion: helix.workflow/v1",
      "yaml",
      "proj-1",
      "repo",
    );
    expect(mockedInvoke).toHaveBeenLastCalledWith("validate_workflow", {
      rawContent: "apiVersion: helix.workflow/v1",
      format: "yaml",
      projectId: "proj-1",
      targetScope: "repo",
    });

    const saveInput = {
      targetScope: "repo" as const,
      projectId: "proj-1",
      slug: "custom-ship",
      format: "yaml" as const,
      rawContent: "apiVersion: helix.workflow/v1",
    };
    mockedInvoke.mockResolvedValueOnce({});
    await api.saveWorkflow(saveInput);
    expect(mockedInvoke).toHaveBeenCalledWith("save_workflow", {
      input: saveInput,
    });

    mockedInvoke.mockResolvedValueOnce(undefined);
    await api.deleteWorkflow("repo:custom-ship", "proj-1");
    expect(mockedInvoke).toHaveBeenCalledWith("delete_workflow", {
      workflowId: "repo:custom-ship",
      projectId: "proj-1",
    });

    const forkInput = {
      sourceWorkflowId: "builtin:feature-ship",
      targetScope: "workspace" as const,
      slug: "my-feature-ship",
      projectId: "proj-1",
    };
    mockedInvoke.mockResolvedValueOnce({});
    await api.forkWorkflow(forkInput);
    expect(mockedInvoke).toHaveBeenCalledWith("fork_workflow", {
      input: forkInput,
    });

    const startInput = {
      sessionId: "sess-wf-1",
      workflowId: "builtin:feature-ship",
      inputs: { issue: "#366", goal: "Ship foundation" },
      projectId: "proj-1",
      presetId: "preset-1",
      workerNodeId: "node-1",
      goalOverride: "Custom goal",
      agentConnectionId: "agent-1",
      configOptions: { model: "claude-sonnet" },
    };
    mockedInvoke.mockResolvedValueOnce({ id: "run-1" });
    await api.startWorkflowRun(startInput);
    expect(mockedInvoke).toHaveBeenCalledWith("start_workflow_run", {
      input: startInput,
    });

    mockedInvoke.mockResolvedValueOnce({
      policy: "strict",
      requiresFallbackConfirmation: false,
    });
    await api.previewWorkflowRun(startInput);
    expect(mockedInvoke).toHaveBeenCalledWith("preview_workflow_run", {
      input: startInput,
    });

    mockedInvoke.mockResolvedValueOnce([]);
    await api.listWorkerAgentConnections("node-1");
    expect(mockedInvoke).toHaveBeenCalledWith("list_worker_agent_connections", {
      nodeId: "node-1",
    });
  });

  it("passes agentKind to create/update agent connection commands when provided", async () => {
    mockedInvoke.mockResolvedValueOnce({ id: "agent-1" });
    await api.createAgentConnection("OMP", "stdio", "{}", undefined, "omp");
    expect(mockedInvoke).toHaveBeenCalledWith("create_agent_connection", {
      name: "OMP",
      transport: "stdio",
      config: "{}",
      agentKind: "omp",
    });

    mockedInvoke.mockResolvedValueOnce({ id: "agent-1" });
    await api.createAgentConnection("OMP", "stdio", "{}");
    expect(mockedInvoke).toHaveBeenLastCalledWith("create_agent_connection", {
      name: "OMP",
      transport: "stdio",
      config: "{}",
    });

    mockedInvoke.mockResolvedValueOnce({ id: "agent-1" });
    await api.updateAgentConnection("agent-1", "OMP", "stdio", "{}", "{}", "omp");
    expect(mockedInvoke).toHaveBeenCalledWith("update_agent_connection", {
      id: "agent-1",
      name: "OMP",
      transport: "stdio",
      config: "{}",
      defaultConfigOptions: "{}",
      agentKind: "omp",
    });
  });
});
