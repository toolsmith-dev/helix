import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AgentConnectionPanel from "./AgentConnectionPanel";
import * as api from "../api";
import * as backend from "../backend";
import type {
  AcpProviderUpdateCheck,
  AcpProviderUpdateProgressEvent,
  AgentConnection,
} from "../types";

vi.mock("../api", () => ({
  bulkCreateAgentConnections: vi.fn(),
  checkAcpProviderUpdates: vi.fn(),
  checkAgentRuntimePrereqs: vi.fn(),
  createAgentConnection: vi.fn(),
  deleteAgentConnection: vi.fn(),
  detectAgentExecutable: vi.fn(),
  detectInstalledAgents: vi.fn(),
  getAgentMemoryStatus: vi.fn(),
  installNodejsRuntime: vi.fn(),
  listAgentConnections: vi.fn(),
  listSecrets: vi.fn(),
  pickExecutableFile: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  testAgentConnection: vi.fn(),
  updateAcpProvider: vi.fn(),
  updateAgentConnection: vi.fn(),
  updateAllAcpProviders: vi.fn(),
  upsertSecret: vi.fn(),
}));

vi.mock("../backend", () => ({
  backendListen: vi.fn(),
  isTauriEnv: () => true,
  isLocalBackend: () => true,
  getActiveRemoteBackend: () => null,
}));

const savedAgent: AgentConnection = {
  id: "a1",
  name: "Antigravity",
  transport: "stdio",
  config: JSON.stringify({ command: "agy", args: ["acp"] }, null, 2),
  is_default: true,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

const secondaryAgent: AgentConnection = {
  id: "a2",
  name: "Claude Code",
  transport: "stdio",
  config: JSON.stringify(
    { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"] },
    null,
    2,
  ),
  is_default: false,
  default_config_options: "{}",
  created_at: "2026-01-02T00:00:00Z",
};

describe("AgentConnectionPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      savedAgent,
      secondaryAgent,
    ]);
    vi.mocked(api.listSecrets).mockResolvedValue([]);
    vi.mocked(api.upsertSecret).mockResolvedValue({
      id: "sec-1",
      name: "secret",
      description: "",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([]);
    vi.mocked(api.detectAgentExecutable).mockResolvedValue(null);
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([]);
    vi.mocked(api.getAgentMemoryStatus).mockResolvedValue({
      agentId: "a1",
      agentKind: "agy",
      configuredOwner: "auto",
      effectiveOwner: "helix",
      nativeMemoryDetected: false,
      nativeMemoryReason: null,
      helixMemoryActive: true,
    });
    vi.mocked(api.bulkCreateAgentConnections).mockResolvedValue([]);
    vi.mocked(api.checkAcpProviderUpdates).mockResolvedValue([]);
    vi.mocked(api.updateAcpProvider).mockResolvedValue({
      presetId: "claude-code",
      label: "Claude Code",
      ok: true,
      previousVersion: "0.9.0",
      newVersion: "1.0.0",
      strategy: "npm_global",
      stdout: "",
      stderr: "",
      error: null,
      finishedAt: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.updateAllAcpProviders).mockResolvedValue([]);
    vi.mocked(api.checkAgentRuntimePrereqs).mockResolvedValue({
      os: "windows",
      nodeInstalled: true,
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      nodeVersion: "v22.14.0",
      npxInstalled: true,
      npxPath: "C:\\Program Files\\nodejs\\npx.cmd",
      packageManager: "winget",
      canAutoInstallNode: true,
      installCommand: "winget install OpenJS.NodeJS.LTS",
    });
    vi.mocked(api.installNodejsRuntime).mockResolvedValue({
      ok: true,
      message: "Node.js LTS installed successfully.",
      installedPath: "C:\\Program Files\\nodejs\\npx.cmd",
      needsRestart: false,
    });
    vi.mocked(backend.backendListen).mockResolvedValue(() => {});
  });

  it("uses preset pills with collapsed JSON config by default and validates expanded JSON", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createAgentConnection).mockResolvedValue(secondaryAgent);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    // By default only saved agents and Add Agent button are shown (no inline form)
    expect(
      screen.queryByRole("dialog", { name: "Add agent connection" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Agent preset")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add Agent" }));

    // JSON editor is collapsed by default
    expect(screen.queryByPlaceholderText(/"command": "agy"/)).not.toBeInTheDocument();

    // Quick-add preset pill populates the agent name in one click
    await user.click(screen.getByRole("button", { name: "+ Antigravity" }));
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue("Antigravity");

    // Preset pills are the only preset selector in add mode (no dropdown)
    expect(screen.queryByLabelText("Agent preset")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "+ Claude Code" }));
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue("Claude Code");
    expect(screen.queryByPlaceholderText(/"command": "agy"/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenCalledWith(
      "Claude Code",
      "stdio",
      JSON.stringify(
        { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"] },
        null,
        2,
      ),
      undefined,
      "claude-code",
    );

    // Re-open modal and expand Advanced JSON config for manual editing & validation
    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(
      screen.getByRole("button", { name: /Advanced JSON config/i }),
    );
    const textarea = screen.getByPlaceholderText(/"command": "agy"/);
    await user.type(screen.getByPlaceholderText("Agent name"), "BadAgent");
    await user.clear(textarea);
    await user.type(textarea, "not-valid-json");
    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(screen.getByText("Config must be valid JSON.")).toBeInTheDocument();
  });

  it("supports setting default, editing, and deleting an existing agent", async () => {
    const user = userEvent.setup();
    vi.mocked(api.setDefaultAgentConnection).mockResolvedValue({
      ...secondaryAgent,
      is_default: true,
    });
    vi.mocked(api.updateAgentConnection).mockResolvedValue({
      ...savedAgent,
      name: "Antigravity Updated",
    });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    expect(screen.getByText("Default")).toBeInTheDocument();
    const setDefaultButtons = screen.getAllByRole("button", {
      name: "Set default",
    });
    expect(setDefaultButtons).toHaveLength(1);
    await user.click(setDefaultButtons[0]);
    expect(api.setDefaultAgentConnection).toHaveBeenCalledWith("a2");

    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    await user.click(editButtons[0]);
    expect(screen.getByText("Editing: Antigravity")).toBeInTheDocument();

    const nameInput = screen.getByPlaceholderText("Agent name");
    await user.clear(nameInput);
    await user.type(nameInput, "Antigravity Updated");
    await user.click(screen.getByRole("button", { name: "Update agent" }));

    expect(api.updateAgentConnection).toHaveBeenCalledWith(
      "a1",
      "Antigravity Updated",
      "stdio",
      savedAgent.config,
      "{}",
      "",
    );

    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    await user.click(deleteButtons[0]);
    expect(api.deleteAgentConnection).toHaveBeenCalledWith("a1");
  });

  it("stacks Saved Agent identity and actions on mobile while keeping a single-row desktop card", async () => {
    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    const name = screen.getByText("Antigravity");
    const card = name.closest("div.group") as HTMLElement | null;
    expect(card).not.toBeNull();
    const header = card!.firstElementChild as HTMLElement;
    expect(header.className).toContain("flex-col");
    expect(header.className).toContain("sm:flex-row");
    expect(header.className).toContain("sm:items-center");
    expect(header.className).toContain("sm:justify-between");

    expect(name.className).toContain("break-words");
    expect(name.className).toContain("sm:truncate");
    expect(name.className.split(" ")).not.toContain("truncate");

    const actions = header.children[1] as HTMLElement;
    expect(actions.className).toContain("flex-wrap");
    expect(actions.className).toContain("sm:flex-nowrap");
    expect(actions.className).toContain("sm:shrink-0");

    const editButton = screen.getAllByRole("button", { name: "Edit" })[0];
    expect(editButton.className).toContain("h-8");
    expect(editButton.className).toContain("w-8");
    expect(editButton.className).toContain("sm:h-6");
    expect(editButton.className).toContain("sm:w-6");
  });

  it("displays persisted agent kind and persists an edited kind via SearchableConfigSelect", async () => {
    const user = userEvent.setup();
    const kindSaved: AgentConnection = {
      ...savedAgent,
      agent_kind: "claude-code",
    };
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      kindSaved,
      secondaryAgent,
    ]);
    vi.mocked(api.updateAgentConnection).mockResolvedValue({
      ...kindSaved,
      agent_kind: "omp",
    });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("agent-kind-badge-a1")).toHaveTextContent(
        "claude-code",
      );
    });
    expect(screen.queryByTestId("agent-kind-badge-a2")).not.toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    await user.click(screen.getByTestId("agent-kind-select"));
    await user.click(screen.getByRole("option", { name: /Oh My Pi \(OMP\)/ }));
    await user.click(screen.getByRole("button", { name: "Update agent" }));

    expect(api.updateAgentConnection).toHaveBeenCalledWith(
      "a1",
      "Antigravity",
      "stdio",
      kindSaved.config,
      "{}",
      "omp",
    );
  });

  it("clears a persisted agent kind by sending an explicit empty string", async () => {
    const user = userEvent.setup();
    const kindSaved: AgentConnection = {
      ...savedAgent,
      agent_kind: "claude-code",
    };
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      kindSaved,
      secondaryAgent,
    ]);
    vi.mocked(api.updateAgentConnection).mockResolvedValue({
      ...kindSaved,
      agent_kind: null,
    });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("agent-kind-badge-a1")).toHaveTextContent(
        "claude-code",
      );
    });

    await user.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    await user.click(screen.getByTestId("agent-kind-select"));
    await user.click(
      screen.getByRole("option", { name: /Auto-detect from config/i }),
    );
    await user.click(screen.getByRole("button", { name: "Update agent" }));

    expect(api.updateAgentConnection).toHaveBeenCalledWith(
      "a1",
      "Antigravity",
      "stdio",
      kindSaved.config,
      "{}",
      "",
    );
  });

  it("shows warning when DeepSeek Harness is not detected and allows browsing for executable", async () => {
    const user = userEvent.setup();
    vi.mocked(api.detectAgentExecutable).mockResolvedValue(null);
    vi.mocked(api.pickExecutableFile).mockResolvedValue(
      "D:\\Tools\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
    );
    vi.mocked(api.createAgentConnection).mockResolvedValue(secondaryAgent);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "+ DeepSeek Harness" }));

    await waitFor(() => {
      expect(
        screen.getByText(/Could not find DeepSeek Harness automatically/i),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Browse/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Executable path")).toHaveValue(
        "D:\\Tools\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
      );
    });
    expect(
      screen.queryByText(/Could not find DeepSeek Harness automatically/i),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenCalledWith(
      "DeepSeek Harness",
      "stdio",
      JSON.stringify(
        {
          command:
            "D:\\Tools\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
          args: ["--profile", "acp"],
        },
        null,
        2,
      ),
      undefined,
      "deepseek-harness",
    );
  });

  it("offers GitHub Copilot CLI preset by default and auto-fills the detected executable", async () => {
    const user = userEvent.setup();
    const copilotPath = "C:\\nvm4w\\nodejs\\copilot.cmd";
    vi.mocked(api.detectAgentExecutable).mockResolvedValue(copilotPath);
    vi.mocked(api.createAgentConnection).mockResolvedValue(secondaryAgent);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(
      screen.getByRole("button", { name: "+ GitHub Copilot CLI" }),
    );

    await waitFor(() => {
      expect(api.detectAgentExecutable).toHaveBeenCalledWith("copilot");
    });
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue(
      "GitHub Copilot CLI",
    );
    expect(
      screen.queryByText(/Could not find GitHub Copilot CLI automatically/i),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Advanced JSON config/i }),
    );
    expect(screen.getByPlaceholderText(/"command": "agy"/)).toHaveValue(
      JSON.stringify({ command: copilotPath, args: ["--acp"] }, null, 2),
    );

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenCalledWith(
      "GitHub Copilot CLI",
      "stdio",
      JSON.stringify({ command: copilotPath, args: ["--acp"] }, null, 2),
      undefined,
      "copilot",
    );
  });

  it("auto-fills DeepSeek Harness executable path when detected", async () => {
    const user = userEvent.setup();
    vi.mocked(api.detectAgentExecutable).mockResolvedValue(
      "C:\\Users\\justi\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
    );

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "+ DeepSeek Harness" }));

    await waitFor(() => {
      expect(screen.getByLabelText("Executable path")).toHaveValue(
        "C:\\Users\\justi\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
      );
    });
    expect(
      screen.queryByText(/Could not find DeepSeek Harness automatically/i),
    ).not.toBeInTheDocument();
  });

  it("offers both Devin CLI and Devin Desktop presets and detects Devin Desktop binary", async () => {
    const user = userEvent.setup();
    const devinPath =
      "C:\\Users\\justi\\AppData\\Local\\Programs\\Devin\\resources\\app\\extensions\\windsurf\\devin\\bin\\devin.exe";
    vi.mocked(api.detectAgentExecutable).mockResolvedValue(devinPath);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "More presets" }));
    expect(
      screen.getByRole("button", { name: "+ Devin CLI" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "+ Devin Desktop" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "+ Devin Desktop" }));

    await waitFor(() => {
      expect(api.detectAgentExecutable).toHaveBeenCalledWith("devin-desktop");
      expect(screen.getByLabelText("Executable path")).toHaveValue(devinPath);
      expect(screen.getByLabelText("Arguments")).toHaveValue("acp");
    });
  });

  it("tests an agent connection and saves default model on edit", async () => {
    const user = userEvent.setup();
    vi.mocked(api.testAgentConnection).mockResolvedValue({
      ok: true,
      needsAuth: false,
      message: "Connected (1 option(s) available)",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "flash",
          options: [
            { value: "flash", name: "Flash", group: "Fast" },
            { value: "opus", name: "Opus", group: "Smart" },
          ],
        },
      ],
    });
    vi.mocked(api.updateAgentConnection).mockResolvedValue({
      ...savedAgent,
      default_config_options: JSON.stringify({ model: "opus" }),
    });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Test Antigravity" }));
    await waitFor(() => {
      expect(
        screen.getByText("Connected (1 option(s) available)"),
      ).toBeInTheDocument();
    });

    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    await user.click(editButtons[0]);

    await user.click(
      screen.getByRole("button", { name: "Agent default Model" }),
    );
    await user.type(screen.getByLabelText("Filter model options"), "opus");
    await user.click(screen.getByRole("option", { name: "Opus" }));
    await user.click(screen.getByRole("button", { name: "Update agent" }));

    expect(api.updateAgentConnection).toHaveBeenCalledWith(
      "a1",
      "Antigravity",
      "stdio",
      savedAgent.config,
      JSON.stringify({ model: "opus" }),
      "",
    );
  });

  it("supports Hermes (Local) and Hermes (Remote SSH) presets", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createAgentConnection).mockResolvedValue(savedAgent);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    // 1. Hermes (Local)
    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "More presets" }));
    await user.click(
      screen.getByRole("button", { name: "+ Hermes (Local)" }),
    );
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue(
      "Hermes (Local)",
    );
    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenCalledWith(
      "Hermes (Local)",
      "stdio",
      JSON.stringify({ command: "hermes", args: ["acp"] }, null, 2),
      undefined,
      "hermes",
    );

    // 2. Hermes (Remote SSH) validates SSH host and builds ssh -T config
    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "More presets" }));
    await user.click(
      screen.getByRole("button", { name: "+ Hermes (Remote SSH)" }),
    );
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue(
      "Hermes (Remote SSH)",
    );

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(
      screen.getByText("Remote SSH host is required (e.g. user@host)."),
    ).toBeInTheDocument();

    await user.type(
      screen.getByLabelText("Remote SSH host"),
      "ubuntu@hermes-box",
    );
    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenLastCalledWith(
      "Hermes (Remote SSH)",
      "stdio",
      JSON.stringify(
        {
          command: "ssh",
          args: ["-T", "ubuntu@hermes-box", "hermes", "acp"],
        },
        null,
        2,
      ),
      undefined,
      "hermes-ssh",
    );
  });

  it("supports Hermes (Remote HTTP Gateway) preset with URL and credentials", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createAgentConnection).mockResolvedValue(savedAgent);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "More presets" }));
    await user.click(
      screen.getByRole("button", { name: "+ Hermes (Remote HTTP Gateway)" }),
    );
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue(
      "Hermes (Remote HTTP Gateway)",
    );

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(
      screen.getByText(
        "Hermes Gateway URL is required (e.g. http://192.168.1.189:9119).",
      ),
    ).toBeInTheDocument();

    await user.type(
      screen.getByLabelText("Hermes Gateway URL"),
      "http://192.168.1.189:9119",
    );
    await user.type(screen.getByLabelText("Hermes Gateway username"), "justin");
    await user.type(screen.getByLabelText("Hermes Gateway password"), "secret");
    await user.type(
      screen.getByLabelText("Hermes Gateway profile"),
      "proxmox-bot",
    );
    await user.click(screen.getByLabelText("Resume Hermes Bot Chat"));
    await user.click(screen.getByRole("button", { name: "Add agent" }));

    expect(api.upsertSecret).toHaveBeenCalledWith(
      "hermes-remote-http-gateway-password",
      "secret",
    );
    expect(api.createAgentConnection).toHaveBeenLastCalledWith(
      "Hermes (Remote HTTP Gateway)",
      "hermes-gateway",
      JSON.stringify(
        {
          url: "http://192.168.1.189:9119",
          username: "justin",
          profile: "proxmox-bot",
          resumeBotChat: true,
          password: "{{secret:hermes-remote-http-gateway-password}}",
        },
        null,
        2,
      ),
      undefined,
      "hermes-gateway",
    );
  });

  it("populates hermes-gateway fields on Edit and resets edit state if that agent is deleted", async () => {
    const user = userEvent.setup();
    const gwAgent: AgentConnection = {
      id: "gw-1",
      name: "Hermes (Remote HTTP Gateway)",
      transport: "hermes-gateway",
      config: JSON.stringify({
        url: "http://192.168.1.189:9119",
        username: "justim",
        password: "{{secret:hermes-pw}}",
      }),
      is_default: false,
      default_config_options: "{}",
      created_at: "2026-01-03T00:00:00Z",
    };

    vi.mocked(api.listAgentConnections).mockResolvedValue([gwAgent]);
    vi.mocked(api.deleteAgentConnection).mockResolvedValue(undefined);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Hermes (Remote HTTP Gateway)"),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Hermes Gateway URL")).toHaveValue(
      "http://192.168.1.189:9119",
    );
    expect(screen.getByLabelText("Hermes Gateway username")).toHaveValue(
      "justim",
    );
    expect(screen.getByText("hermes-pw")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(api.deleteAgentConnection).toHaveBeenCalledWith("gw-1");
    });
    expect(
      screen.queryByText(/Editing: Hermes \(Remote HTTP Gateway\)/i),
    ).not.toBeInTheDocument();
  });

  it("renders embedded without modal chrome and notifies onAgentsChanged", async () => {
    const user = userEvent.setup();
    const onAgentsChanged = vi.fn();
    vi.mocked(api.createAgentConnection).mockResolvedValue(secondaryAgent);

    render(<AgentConnectionPanel embedded onAgentsChanged={onAgentsChanged} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "Close ACP Agents" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(
      screen.getByRole("button", { name: "+ Claude Code" }),
    );
    await user.click(screen.getByRole("button", { name: "Add agent" }));

    await waitFor(() => {
      expect(onAgentsChanged).toHaveBeenCalledTimes(1);
    });
  });

  it("creates OpenCode preset using opencode acp directly", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createAgentConnection).mockResolvedValue({
      ...secondaryAgent,
      id: "opencode-1",
      name: "OpenCode",
      config: JSON.stringify({ command: "opencode", args: ["acp"] }, null, 2),
    });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "More presets" }));
    await user.click(screen.getByRole("button", { name: "+ OpenCode" }));
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue("OpenCode");

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenCalledWith(
      "OpenCode",
      "stdio",
      JSON.stringify({ command: "opencode", args: ["acp"] }, null, 2),
      undefined,
      "opencode",
    );
  });

  it("creates Jcode preset using jcode acp directly", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createAgentConnection).mockResolvedValue({
      ...secondaryAgent,
      id: "jcode-1",
      name: "Jcode",
      config: JSON.stringify({ command: "jcode", args: ["acp"] }, null, 2),
    });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    await user.click(screen.getByRole("button", { name: "More presets" }));
    await user.click(screen.getByRole("button", { name: "+ Jcode" }));
    expect(screen.getByPlaceholderText("Agent name")).toHaveValue("Jcode");

    await user.click(screen.getByRole("button", { name: "Add agent" }));
    expect(api.createAgentConnection).toHaveBeenCalledWith(
      "Jcode",
      "stdio",
      JSON.stringify({ command: "jcode", args: ["acp"] }, null, 2),
      undefined,
      "jcode",
    );
  });

  it("opens Add/Edit Agent modal on demand and closes with Cancel or Escape", async () => {
    const user = userEvent.setup();
    render(<AgentConnectionPanel embedded onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    expect(
      screen.queryByRole("dialog", { name: "Add agent connection" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    expect(
      screen.getByRole("dialog", { name: "Add agent connection" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Add agent connection" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    expect(
      screen.getByRole("dialog", { name: "Add agent connection" }),
    ).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Add agent connection" }),
    ).not.toBeInTheDocument();

    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    await user.click(editButtons[0]);
    expect(
      screen.getByRole("dialog", { name: "Edit agent connection" }),
    ).toBeInTheDocument();
  });

  it("shows a single primary Add CTA when no agents are configured", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections).mockResolvedValue([]);

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(
        screen.getByText(/No agents configured yet/i),
      ).toBeInTheDocument();
    });
    // Header Add Agent hidden while empty; the empty-state CTA is the only one
    expect(
      screen.queryByRole("button", { name: "Add Agent" }),
    ).not.toBeInTheDocument();
    const cta = screen.getByRole("button", {
      name: "Add your first agent",
    });
    expect(cta.className).toContain("bg-primary");
    await user.click(cta);
    expect(
      screen.getByRole("dialog", { name: "Add agent connection" }),
    ).toBeInTheDocument();
  });

  it("auto-detects installed ACP agents on fresh setup and bulk-adds them with full paths", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([savedAgent]);
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([
      {
        presetId: "antigravity",
        label: "Antigravity",
        command: "/usr/local/bin/agy",
        args: ["acp"],
        source: "binary",
        version: "1.5.30",
        alreadyConfigured: false,
        authHint: "google_oauth",
      },
      {
        presetId: "omp",
        label: "Oh My Pi (OMP)",
        command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\omp.cmd",
        args: ["acp"],
        source: "binary",
        version: "0.9.0",
        alreadyConfigured: false,
        authHint: "cli_login",
      },
      {
        presetId: "codex",
        label: "Codex",
        command: "C:\\Program Files\\nodejs\\npx.cmd",
        args: ["-y", "@zed-industries/codex-acp"],
        source: "npx",
        version: null,
        alreadyConfigured: false,
        authHint: "codex_login",
      },
    ]);
    vi.mocked(api.bulkCreateAgentConnections).mockResolvedValue([savedAgent]);

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Detected ACP Agents")).toBeInTheDocument();
      expect(screen.getByText("Oh My Pi (OMP)")).toBeInTheDocument();
    });

    // Direct binaries pre-selected (2), npx-only not pre-selected
    const addBtn = screen.getByRole("button", { name: /Add Selected \(2\)/i });
    await user.click(addBtn);

    await waitFor(() => {
      expect(api.bulkCreateAgentConnections).toHaveBeenCalledWith([
        {
          name: "Antigravity",
          transport: "stdio",
          command: "/usr/local/bin/agy",
          args: ["acp"],
          presetId: "antigravity",
        },
        {
          name: "Oh My Pi (OMP)",
          transport: "stdio",
          command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\omp.cmd",
          args: ["acp"],
          presetId: "omp",
        },
      ]);
    });
  });

  it("shows Authenticated with Re-auth after passing test, and Sign-in required when needsAuth is true", async () => {
    const user = userEvent.setup();
    vi.mocked(api.testAgentConnection)
      .mockResolvedValueOnce({
        ok: true,
        needsAuth: false,
        message: "Connected (3 option(s) available)",
        configOptions: [],
      })
      .mockResolvedValueOnce({
        ok: false,
        needsAuth: true,
        message: "Authentication required",
        configOptions: [],
      });

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
      expect(screen.getByText("Claude Code")).toBeInTheDocument();
    });

    // Test Antigravity -> passes -> shows Authenticated and demotes Sign In to Re-auth
    await user.click(screen.getByRole("button", { name: "Test Antigravity" }));
    await waitFor(() => {
      expect(screen.getByText("Authenticated")).toBeInTheDocument();
    });
    const agyAuthBtn = screen.getByRole("button", {
      name: "Sign in Antigravity",
    });
    expect(agyAuthBtn).toHaveTextContent("Re-auth");

    // Test Claude Code -> needsAuth -> shows Sign-in required and prominent Sign In CTA
    await user.click(screen.getByRole("button", { name: "Test Claude Code" }));
    await waitFor(() => {
      expect(screen.getByText("Sign-in required")).toBeInTheDocument();
    });
    const claudeAuthBtn = screen.getByRole("button", {
      name: "Sign in Claude Code",
    });
    expect(claudeAuthBtn).toHaveTextContent("Sign In");
    expect(claudeAuthBtn.className).toContain("bg-primary");
  });

  it("shows Not tested with subtle Auth before testing and persists Authenticated across remounts", async () => {
    const user = userEvent.setup();
    vi.mocked(api.testAgentConnection).mockResolvedValueOnce({
      ok: true,
      needsAuth: false,
      message: "Connected (3 option(s) available)",
      configOptions: [],
    });

    const { unmount } = render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    // Before testing: neutral "Not tested" badge and subtle "Auth" button
    expect(screen.getAllByText("Not tested")).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Sign in Antigravity" }),
    ).toHaveTextContent("Auth");

    // Click Test on Antigravity -> passes -> shows Authenticated & Re-auth
    await user.click(screen.getByRole("button", { name: "Test Antigravity" }));
    await waitFor(() => {
      expect(screen.getByText("Authenticated")).toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Sign in Antigravity" }),
    ).toHaveTextContent("Re-auth");

    // Close and reopen Settings (unmount & remount) -> Authenticated & Re-auth persist
    unmount();
    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Authenticated")).toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Sign in Antigravity" }),
    ).toHaveTextContent("Re-auth");
    expect(screen.getByText("Not tested")).toBeInTheDocument();
  });

  it("displays detected native memory status and saves Memory Handling owner override", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getAgentMemoryStatus).mockResolvedValueOnce({
      agentId: "a1",
      agentKind: "omp",
      configuredOwner: "auto",
      effectiveOwner: "agent",
      nativeMemoryDetected: true,
      nativeMemoryReason: "Hindsight configured in ~/.omp/agent/settings.json",
      helixMemoryActive: false,
    });
    vi.mocked(api.updateAgentConnection).mockResolvedValueOnce(savedAgent);

    render(<AgentConnectionPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    await user.click(editButtons[0]);

    await waitFor(() => {
      expect(api.getAgentMemoryStatus).toHaveBeenCalledWith("a1");
      expect(
        screen.getByText(
          /Native memory detected \(Hindsight configured in ~\/\.omp\/agent\/settings\.json\) — effective owner: agent/i,
        ),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByLabelText("Memory Handling"));
    await user.click(screen.getByRole("option", { name: "Helix managed" }));
    await user.click(screen.getByRole("button", { name: "Update agent" }));

    expect(api.updateAgentConnection).toHaveBeenCalledWith(
      "a1",
      "Antigravity",
      "stdio",
      JSON.stringify(
        {
          command: "agy",
          args: ["acp"],
          memory: { owner: "helix" },
        },
        null,
        2,
      ),
      "{}",
      "",
    );
  });

  it("checks ACP provider versions, displays outdated badges, and runs single-provider update with live progress", async () => {
    const user = userEvent.setup();
    let progressHandler:
      | ((event: { payload: AcpProviderUpdateProgressEvent }) => void)
      | null = null;
    vi.mocked(backend.backendListen).mockImplementation(async (event, cb) => {
      if (event === "acp:provider-update-progress") {
        progressHandler = cb as (event: {
          payload: AcpProviderUpdateProgressEvent;
        }) => void;
      }
      return () => {};
    });

    const checks: AcpProviderUpdateCheck[] = [
      {
        presetId: "claude-code",
        label: "Claude Code",
        command: "claude-agent-acp",
        source: "binary",
        installedVersion: "0.14.0",
        installedRawVersion: "0.14.0",
        latestVersion: "0.15.2",
        status: "update_available",
        updateAvailable: true,
        canAutoUpdate: true,
        strategy: "npm_global",
        updateCommandPreview:
          "npm install -g @agentclientprotocol/claude-agent-acp@latest",
        releaseUrl: null,
        manualInstructions: null,
        error: null,
        checkedAt: "2026-01-05T00:00:00Z",
      },
      {
        presetId: "opencode",
        label: "OpenCode",
        command: "opencode",
        source: "binary",
        installedVersion: "1.2.3",
        installedRawVersion: "opencode v1.2.3",
        latestVersion: "1.2.3",
        status: "up_to_date",
        updateAvailable: false,
        canAutoUpdate: true,
        strategy: "self_update_cli",
        updateCommandPreview: "opencode upgrade",
        releaseUrl: null,
        manualInstructions: null,
        error: null,
        checkedAt: "2026-01-05T00:00:00Z",
      },
      {
        presetId: "antigravity",
        label: "Antigravity",
        command: "agy",
        source: "binary",
        installedVersion: "1.5.30",
        installedRawVersion: "1.5.30",
        latestVersion: null,
        status: "manual_only",
        updateAvailable: false,
        canAutoUpdate: false,
        strategy: "manual_only",
        updateCommandPreview: null,
        releaseUrl: null,
        manualInstructions:
          "Update Antigravity via the Antigravity desktop app or official installer.",
        error: null,
        checkedAt: "2026-01-05T00:00:00Z",
      },
    ];
    vi.mocked(api.checkAcpProviderUpdates).mockResolvedValue(checks);

    let resolveUpdate!: (val: Awaited<ReturnType<typeof api.updateAcpProvider>>) => void;
    vi.mocked(api.updateAcpProvider).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Check for Updates/i }));

    const updatesSection = await screen.findByRole("region", {
      name: "ACP Provider Updates",
    });
    expect(api.checkAcpProviderUpdates).toHaveBeenCalledTimes(1);
    expect(within(updatesSection).getByText("1 update available")).toBeInTheDocument();
    expect(within(updatesSection).getByText("v0.14.0")).toBeInTheDocument();
    expect(within(updatesSection).getByText("v0.15.2")).toBeInTheDocument();
    expect(within(updatesSection).getByText("Outdated")).toBeInTheDocument();
    expect(within(updatesSection).getByText("Up to date")).toBeInTheDocument();
    expect(within(updatesSection).getByText("Manual update")).toBeInTheDocument();
    expect(
      within(updatesSection).getByText(
        /Update Antigravity via the Antigravity desktop app/i,
      ),
    ).toBeInTheDocument();

    // Matching saved agent card also shows inline outdated pill
    expect(
      screen.getByRole("button", { name: "Update v0.15.2" }),
    ).toBeInTheDocument();

    // Trigger per-provider Update button
    await user.click(
      within(updatesSection).getByRole("button", { name: "Update Claude Code" }),
    );
    expect(api.updateAcpProvider).toHaveBeenCalledWith("claude-code");

    // Emit live progress event
    act(() => {
      progressHandler?.({
        payload: {
          presetId: "claude-code",
          label: "Claude Code",
          stage: "running",
          message: "Installing @agentclientprotocol/claude-agent-acp@latest",
          outputLine: "added 12 packages in 2s",
          installedVersion: "0.14.0",
          targetVersion: "0.15.2",
          error: null,
        },
      });
    });

    expect(
      within(updatesSection).getByText(
        "Installing @agentclientprotocol/claude-agent-acp@latest",
      ),
    ).toBeInTheDocument();
    expect(
      within(updatesSection).getByText("added 12 packages in 2s"),
    ).toBeInTheDocument();

    // Resolve update
    act(() => {
      resolveUpdate({
        presetId: "claude-code",
        label: "Claude Code",
        ok: true,
        previousVersion: "0.14.0",
        newVersion: "0.15.2",
        strategy: "npm_global",
        stdout: "ok",
        stderr: "",
        error: null,
        finishedAt: "2026-01-05T00:01:00Z",
      });
    });

    await waitFor(() => {
      expect(
        within(updatesSection).getByText("Updated v0.14.0 → v0.15.2"),
      ).toBeInTheDocument();
      expect(
        within(updatesSection).getByText("All providers up to date"),
      ).toBeInTheDocument();
    });
  });

  it("supports one-button Update All and displays per-provider errors with expandable output", async () => {
    const user = userEvent.setup();
    vi.mocked(api.checkAcpProviderUpdates).mockResolvedValue([
      {
        presetId: "claude-code",
        label: "Claude Code",
        command: "claude-agent-acp",
        source: "binary",
        installedVersion: "0.14.0",
        installedRawVersion: "0.14.0",
        latestVersion: "0.15.2",
        status: "update_available",
        updateAvailable: true,
        canAutoUpdate: true,
        strategy: "npm_global",
        updateCommandPreview:
          "npm install -g @agentclientprotocol/claude-agent-acp@latest",
        releaseUrl: null,
        manualInstructions: null,
        error: null,
        checkedAt: "2026-01-05T00:00:00Z",
      },
      {
        presetId: "omp",
        label: "Oh My Pi (OMP)",
        command: "omp",
        source: "binary",
        installedVersion: "0.8.0",
        installedRawVersion: "0.8.0",
        latestVersion: "0.9.1",
        status: "update_available",
        updateAvailable: true,
        canAutoUpdate: true,
        strategy: "npm_global",
        updateCommandPreview: "npm install -g @oh-my-pi/pi-coding-agent@latest",
        releaseUrl: null,
        manualInstructions: null,
        error: null,
        checkedAt: "2026-01-05T00:00:00Z",
      },
    ]);

    vi.mocked(api.updateAllAcpProviders).mockResolvedValue([
      {
        presetId: "claude-code",
        label: "Claude Code",
        ok: true,
        previousVersion: "0.14.0",
        newVersion: "0.15.2",
        strategy: "npm_global",
        stdout: "updated",
        stderr: "",
        error: null,
        finishedAt: "2026-01-05T00:01:00Z",
      },
      {
        presetId: "omp",
        label: "Oh My Pi (OMP)",
        ok: false,
        previousVersion: "0.8.0",
        newVersion: null,
        strategy: "npm_global",
        stdout: "",
        stderr: "EACCES: permission denied",
        error: "Command exited with code 1",
        finishedAt: "2026-01-05T00:01:05Z",
      },
    ]);

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Check for Updates/i }));
    const updatesSection = await screen.findByRole("region", {
      name: "ACP Provider Updates",
    });

    const updateAllBtn = within(updatesSection).getByRole("button", {
      name: "Update All (2)",
    });
    await user.click(updateAllBtn);

    await waitFor(() => {
      expect(api.updateAllAcpProviders).toHaveBeenCalledWith([
        "claude-code",
        "omp",
      ]);
      expect(
        within(updatesSection).getByText("Updated v0.14.0 → v0.15.2"),
      ).toBeInTheDocument();
      expect(
        within(updatesSection).getByText("Command exited with code 1"),
      ).toBeInTheDocument();
    });

    // Expand stderr output for the failed provider
    await user.click(
      within(updatesSection).getByRole("button", {
        name: "Show output for Oh My Pi (OMP)",
      }),
    );
    expect(
      within(updatesSection).getByText(/EACCES: permission denied/i),
    ).toBeInTheDocument();
  });

  it("displays an error alert when checking provider updates fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.checkAcpProviderUpdates).mockRejectedValueOnce(
      new Error("Registry unreachable"),
    );

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Check for Updates/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Failed to check provider updates: Registry unreachable",
      );
    });
  });

  it("renders friendly Node.js required callout with 1-click install, download link, and auto re-test", async () => {
    const user = userEvent.setup();
    vi.mocked(api.checkAgentRuntimePrereqs)
      .mockResolvedValueOnce({
        os: "windows",
        nodeInstalled: false,
        nodePath: null,
        nodeVersion: null,
        npxInstalled: false,
        npxPath: null,
        packageManager: "winget",
        canAutoInstallNode: true,
        installCommand: "winget install OpenJS.NodeJS.LTS",
      })
      .mockResolvedValueOnce({
        os: "windows",
        nodeInstalled: true,
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        nodeVersion: "v22.14.0",
        npxInstalled: true,
        npxPath: "C:\\Program Files\\nodejs\\npx.cmd",
        packageManager: "winget",
        canAutoInstallNode: true,
        installCommand: "winget install OpenJS.NodeJS.LTS",
      });

    vi.mocked(api.testAgentConnection)
      .mockResolvedValueOnce({
        ok: false,
        needsAuth: false,
        message: "agent error: failed to spawn agent command 'npx': program not found",
        configOptions: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        needsAuth: false,
        message: "Connected (2 option(s) available)",
        configOptions: [],
      });

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Claude Code")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Test Claude Code" }));

    await waitFor(() => {
      expect(screen.getByText("Node.js required")).toBeInTheDocument();
    });

    expect(
      screen.getByText((_, node) =>
        node?.tagName === "P" &&
        (node.textContent ?? "").includes(
          "Node.js (npx) is required to run Claude Code",
        ),
      ),
    ).toBeInTheDocument();

    const downloadLink = screen.getByRole("link", {
      name: /Download Node\.js LTS/i,
    });
    expect(downloadLink).toHaveAttribute(
      "href",
      "https://nodejs.org/en/download",
    );

    expect(
      screen.getByText("winget install OpenJS.NodeJS.LTS"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Copy install command/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Re-test/i }),
    ).toBeInTheDocument();

    // Raw error is hidden behind a collapsible details toggle
    expect(
      screen.queryByText(/failed to spawn agent command 'npx'/i),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /Show error details/i }),
    );
    expect(
      screen.getByText(/failed to spawn agent command 'npx': program not found/i),
    ).toBeInTheDocument();

    // 1-click Install Node.js LTS runs installer, refreshes prereqs, and auto re-tests
    await user.click(
      screen.getByRole("button", { name: /Install Node\.js LTS/i }),
    );

    await waitFor(() => {
      expect(api.installNodejsRuntime).toHaveBeenCalledTimes(1);
      expect(api.testAgentConnection).toHaveBeenCalledTimes(2);
      expect(api.testAgentConnection).toHaveBeenLastCalledWith("a2");
      expect(
        screen.getByText("Connected (2 option(s) available)"),
      ).toBeInTheDocument();
    });
  });

  it("proactively warns in Add Agent modal when selecting an npx preset without npx installed", async () => {
    const user = userEvent.setup();
    vi.mocked(api.checkAgentRuntimePrereqs).mockResolvedValue({
      os: "macos",
      nodeInstalled: false,
      nodePath: null,
      nodeVersion: null,
      npxInstalled: false,
      npxPath: null,
      packageManager: "brew",
      canAutoInstallNode: true,
      installCommand: "brew install node",
    });

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    const dialog = screen.getByRole("dialog", { name: "Add agent connection" });

    // Selecting non-npx preset does not show Node.js warning
    await user.click(
      within(dialog).getByRole("button", { name: "+ Antigravity" }),
    );
    expect(
      within(dialog).queryByRole("button", { name: /Install Node\.js LTS/i }),
    ).not.toBeInTheDocument();

    // Selecting Claude Code (npx preset) shows proactive Node.js callout
    await user.click(
      within(dialog).getByRole("button", { name: "+ Claude Code" }),
    );
    expect(
      within(dialog).getByRole("button", { name: /Install Node\.js LTS/i }),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("brew install node")).toBeInTheDocument();
    expect(
      within(dialog).getByRole("link", { name: /Download Node\.js LTS/i }),
    ).toHaveAttribute("href", "https://nodejs.org/en/download");
  });

  it("hides 1-click install button when package manager is unavailable and still offers download and re-test", async () => {
    const user = userEvent.setup();
    vi.mocked(api.checkAgentRuntimePrereqs).mockResolvedValue({
      os: "linux",
      nodeInstalled: false,
      nodePath: null,
      nodeVersion: null,
      npxInstalled: false,
      npxPath: null,
      packageManager: null,
      canAutoInstallNode: false,
      installCommand: null,
    });
    vi.mocked(api.testAgentConnection).mockResolvedValueOnce({
      ok: false,
      needsAuth: false,
      message: "agent error: failed to spawn agent command 'npx': program not found",
      configOptions: [],
    });

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Claude Code")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Test Claude Code" }));

    await waitFor(() => {
      expect(screen.getByText("Node.js required")).toBeInTheDocument();
    });

    expect(
      screen.queryByRole("button", { name: /Install Node\.js LTS/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Download Node\.js LTS/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Re-test/i }),
    ).toBeInTheDocument();
  });

  it("renders NT AUTHORITY\\SYSTEM warning banner when runningAsSystem is true and omits it otherwise", async () => {
    vi.mocked(api.checkAgentRuntimePrereqs).mockResolvedValueOnce({
      os: "windows",
      nodeInstalled: true,
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      nodeVersion: "v22.14.0",
      npxInstalled: true,
      npxPath: "C:\\Program Files\\nodejs\\npx.cmd",
      packageManager: "winget",
      canAutoInstallNode: true,
      installCommand: "winget install OpenJS.NodeJS.LTS",
      osUser: "DEVBOX\\alice",
      userProfile: "C:\\Users\\alice",
      runningAsSystem: false,
    });

    const { unmount } = render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("system-account-warning"),
    ).not.toBeInTheDocument();
    unmount();

    vi.mocked(api.checkAgentRuntimePrereqs).mockResolvedValueOnce({
      os: "windows",
      nodeInstalled: true,
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      nodeVersion: "v22.14.0",
      npxInstalled: true,
      npxPath: "C:\\Program Files\\nodejs\\npx.cmd",
      packageManager: "winget",
      canAutoInstallNode: true,
      installCommand: "winget install OpenJS.NodeJS.LTS",
      osUser: "NT AUTHORITY\\SYSTEM",
      userProfile: "C:\\Windows\\System32\\config\\systemprofile",
      runningAsSystem: true,
    });

    render(<AgentConnectionPanel embedded />);

    const banner = await screen.findByTestId("system-account-warning");
    expect(banner).toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent(/NT AUTHORITY\\SYSTEM/i);
    expect(banner).toHaveTextContent(/%LOCALAPPDATA%/i);
    expect(banner).toHaveTextContent(/%USERPROFILE%/i);
    expect(banner).toHaveTextContent(
      /C:\\Windows\\System32\\config\\systemprofile/i,
    );
  });

  it("opens pre-filled Agent form modal (z-[60]) from inline Specify custom binary path action when preset is not detected", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections).mockResolvedValue([]);
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([]);
    vi.mocked(api.createAgentConnection).mockResolvedValue(savedAgent);

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByTestId("custom-binary-hint")).toBeInTheDocument();
    });

    await user.click(
      screen.getByRole("button", { name: /Specify custom binary path/i }),
    );

    const dialog = screen.getByRole("dialog", {
      name: "Add agent connection",
    });
    expect(dialog.parentElement?.className).toContain("z-[60]");
    expect(within(dialog).getByPlaceholderText("Agent name")).toHaveValue(
      "Antigravity",
    );
    expect(within(dialog).getByLabelText("Arguments")).toHaveValue("acp");

    const exeInput = within(dialog).getByLabelText("Executable path");
    await user.type(
      exeInput,
      "C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe",
    );
    await user.click(within(dialog).getByRole("button", { name: "Add agent" }));

    await waitFor(() => {
      expect(api.createAgentConnection).toHaveBeenCalledWith(
        "Antigravity",
        "stdio",
        JSON.stringify(
          {
            command: "C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe",
            args: ["acp"],
          },
          null,
          2,
        ),
        undefined,
        "antigravity",
      );
    });
  });

  it("shows inline Specify custom binary path action inside Add Agent modal when preset binary is not auto-detected", async () => {
    const user = userEvent.setup();
    vi.mocked(api.detectAgentExecutable).mockResolvedValue(null);

    render(<AgentConnectionPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Antigravity")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Add Agent" }));
    const dialog = screen.getByRole("dialog", {
      name: "Add agent connection",
    });

    await user.click(
      within(dialog).getByRole("button", { name: "+ Antigravity" }),
    );

    const specifyBtn = await within(dialog).findByRole("button", {
      name: /Specify custom binary path/i,
    });
    await user.click(specifyBtn);

    expect(within(dialog).getByLabelText("Executable path")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Arguments")).toHaveValue("acp");
  });
});
