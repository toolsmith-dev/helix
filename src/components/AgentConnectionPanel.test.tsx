import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AgentConnectionPanel from "./AgentConnectionPanel";
import * as api from "../api";
import type { AgentConnection } from "../types";

vi.mock("../api", () => ({
  bulkCreateAgentConnections: vi.fn(),
  createAgentConnection: vi.fn(),
  deleteAgentConnection: vi.fn(),
  detectAgentExecutable: vi.fn(),
  detectInstalledAgents: vi.fn(),
  getAgentMemoryStatus: vi.fn().mockResolvedValue({
    owner: "auto",
    effective: "helix",
    detectedNative: null,
  }),
  listAgentConnections: vi.fn(),
  listSecrets: vi.fn(),
  pickExecutableFile: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  testAgentConnection: vi.fn(),
  updateAgentConnection: vi.fn(),
  upsertSecret: vi.fn(),
}));

vi.mock("../backend", () => ({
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
    vi.mocked(api.bulkCreateAgentConnections).mockResolvedValue([]);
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
    );

    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    await user.click(deleteButtons[0]);
    expect(api.deleteAgentConnection).toHaveBeenCalledWith("a1");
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
        },
        {
          name: "Oh My Pi (OMP)",
          transport: "stdio",
          command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\omp.cmd",
          args: ["acp"],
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
});
