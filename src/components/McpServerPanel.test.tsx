import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import McpServerPanel from "./McpServerPanel";
import * as api from "../api";

vi.mock("../api", () => ({
  cancelLocalOAuthLoopback: vi.fn(),
  cancelMcpOAuth: vi.fn(),
  completeMcpOAuth: vi.fn(),
  createMcpServer: vi.fn(),
  deleteMcpServer: vi.fn(),
  disconnectMcpOAuth: vi.fn(),
  listMcpOAuthStatuses: vi.fn(),
  listMcpServers: vi.fn(),
  listSecrets: vi.fn(),
  openExternalBrowserUrl: vi.fn(),
  startLocalOAuthLoopback: vi.fn(),
  startMcpOAuth: vi.fn(),
  updateMcpServer: vi.fn(),
  upsertSecret: vi.fn(),
}));

describe("McpServerPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSecrets).mockResolvedValue([]);
    vi.mocked(api.listMcpOAuthStatuses).mockResolvedValue([]);
    vi.mocked(api.upsertSecret).mockResolvedValue({
      id: "sec-1",
      name: "github-github_personal_access_token",
      description: "",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
  });

  it("lists configured MCP servers, creates from preset, toggles default, and deletes", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMcpServers)
      .mockResolvedValue([
        {
          id: "m1",
          name: "existing-fs",
          transport: "stdio",
          config: '{"command":"npx","args":["-y","fs"]}',
          enabled_by_default: false,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
    vi.mocked(api.createMcpServer).mockResolvedValue({
      id: "m2",
      name: "context7",
      transport: "stdio",
      config: '{"command":"npx","args":["-y","@upstash/context7-mcp"],"env":{}}',
      enabled_by_default: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.updateMcpServer).mockResolvedValue({
      id: "m1",
      name: "existing-fs",
      transport: "stdio",
      config: '{"command":"npx","args":["-y","fs"]}',
      enabled_by_default: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.deleteMcpServer).mockResolvedValue(undefined);

    render(<McpServerPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("existing-fs")).toBeInTheDocument();
    });

    // Select Context7 preset and submit
    await user.click(screen.getByLabelText("MCP Preset"));
    await user.click(
      screen.getByRole("option", { name: /Context7/i }),
    );
    expect(screen.getByLabelText("MCP Server Name")).toHaveValue("context7");
    await user.click(screen.getByRole("button", { name: "Add MCP Server" }));

    await waitFor(() => {
      expect(api.createMcpServer).toHaveBeenCalledWith(
        "context7",
        "stdio",
        expect.stringContaining("@upstash/context7-mcp"),
        false,
      );
    });

    // Toggle default on existing server
    const defaultCheckboxes = screen.getAllByRole("checkbox");
    await user.click(defaultCheckboxes[0]);
    expect(api.updateMcpServer).toHaveBeenCalledWith(
      "m1",
      "existing-fs",
      "stdio",
      '{"command":"npx","args":["-y","fs"]}',
      true,
    );

    // Delete server
    await user.click(screen.getByRole("button", { name: "Delete existing-fs" }));
    expect(api.deleteMcpServer).toHaveBeenCalledWith("m1");
  });

  it("stores MCP env secrets in vault and writes secret reference to config", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMcpServers).mockResolvedValue([]);
    vi.mocked(api.createMcpServer).mockResolvedValue({
      id: "m3",
      name: "github",
      transport: "stdio",
      config: "{}",
      enabled_by_default: false,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });

    render(<McpServerPanel onClose={vi.fn()} />);
    await waitFor(() => {
      expect(api.listMcpServers).toHaveBeenCalled();
    });

    await user.click(screen.getByLabelText("MCP Preset"));
    await user.click(
      screen.getByRole("option", { name: /GitHub/i }),
    );
    const secretInput = screen.getByLabelText(
      "Environment Variables secret value 1",
    );
    await user.type(secretInput, "ghp_super_secret");
    await user.click(screen.getByRole("button", { name: "Add MCP Server" }));

    await waitFor(() => {
      expect(api.upsertSecret).toHaveBeenCalledWith(
        "github-github_personal_access_token",
        "ghp_super_secret",
      );
      expect(api.createMcpServer).toHaveBeenCalledWith(
        "github",
        "stdio",
        expect.stringContaining("{{secret:github-github_personal_access_token}}"),
        false,
      );
    });
  });

  it("closes on Escape and backdrop click and exposes dialog semantics", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMcpServers).mockResolvedValue([]);
    const onClose = vi.fn();

    render(<McpServerPanel onClose={onClose} />);

    const dialog = await screen.findByRole("dialog", {
      name: "MCP Servers",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("explains why MCP servers are useful in the empty state with direction-neutral copy", async () => {
    vi.mocked(api.listMcpServers).mockResolvedValue([]);
    render(<McpServerPanel onClose={vi.fn()} />);

    expect(
      await screen.findByText("Connect external tools via MCP"),
    ).toBeInTheDocument();
    const emptyCopy = screen.getByText(
      /Give agents access to local files, GitHub, databases, or custom APIs/i,
    );
    expect(emptyCopy).toHaveTextContent("Pick a preset to get started.");
    expect(emptyCopy.textContent).not.toMatch(/on the right/i);
  });

  it("portals above the mobile bottom navigation (z-[60]) and keeps the submit action in a sticky footer", async () => {
    vi.mocked(api.listMcpServers).mockResolvedValue([]);
    render(<McpServerPanel onClose={vi.fn()} />);

    const dialog = await screen.findByRole("dialog", { name: "MCP Servers" });
    expect(dialog.className).toContain("z-[60]");
    expect(dialog.parentElement).toBe(document.body);

    const footer = screen.getByTestId("mcp-submit-footer");
    expect(footer.className).toContain("sticky");
    expect(footer.className).toContain("bottom-0");
    expect(footer.className).toContain("border-t");
    expect(footer.className).toContain("border-border");
    expect(footer.className).toContain("bg-card");
    expect(
      within(footer).getByRole("button", { name: "Add MCP Server" }),
    ).toBeInTheDocument();
  });

  it("creates an OAuth HTTP MCP server from the Remote OAuth MCP preset and supports Connect/Complete/Disconnect", async () => {
    const user = userEvent.setup();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const oauthServer = {
      id: "m-oauth",
      name: "cloudflare",
      transport: "http",
      config: JSON.stringify({
        url: "https://observability.mcp.cloudflare.com/mcp",
        headers: {},
        oauth: { enabled: true },
      }),
      enabled_by_default: false,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listMcpServers).mockResolvedValue([oauthServer]);
    vi.mocked(api.listMcpOAuthStatuses).mockResolvedValue([
      {
        mcpServerId: "m-oauth",
        status: "not_connected",
        hasRefreshToken: false,
      },
    ]);
    vi.mocked(api.createMcpServer).mockResolvedValue(oauthServer);
    vi.mocked(api.startMcpOAuth).mockResolvedValue({
      flowId: "flow-1",
      mcpServerId: "m-oauth",
      authorizationUrl: "https://auth.example.com/authorize?state=xyz",
      redirectUri: "http://127.0.0.1:4321/callback",
      usesLocalLoopback: true,
    });
    vi.mocked(api.completeMcpOAuth).mockResolvedValue({
      mcpServerId: "m-oauth",
      status: "connected",
      hasRefreshToken: true,
    });
    vi.mocked(api.disconnectMcpOAuth).mockResolvedValue(undefined);

    render(<McpServerPanel onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("cloudflare")).toBeInTheDocument();
      expect(screen.getByText("OAuth Not Connected")).toBeInTheDocument();
    });

    // Test Remote OAuth MCP preset populates HTTP + OAuth 2.1 config
    await user.click(screen.getByLabelText("MCP Preset"));
    await user.click(screen.getByRole("option", { name: /Remote OAuth MCP/i }));
    expect(screen.getByLabelText("MCP Server Name")).toHaveValue(
      "remote-oauth-mcp",
    );
    await user.click(screen.getByRole("button", { name: "Add MCP Server" }));
    await waitFor(() => {
      expect(api.createMcpServer).toHaveBeenCalledWith(
        "remote-oauth-mcp",
        "http",
        expect.stringContaining('"enabled": true'),
        false,
      );
    });

    // Click Connect -> opens auth URL and shows manual fallback input
    await user.click(screen.getByRole("button", { name: "Connect cloudflare" }));
    await waitFor(() => {
      expect(api.startMcpOAuth).toHaveBeenCalledWith("m-oauth", undefined);
      expect(openSpy).toHaveBeenCalledWith(
        "https://auth.example.com/authorize?state=xyz",
        "_blank",
        "noopener,noreferrer",
      );
    });

    // Complete via pasted callback URL
    vi.mocked(api.listMcpOAuthStatuses).mockResolvedValue([
      {
        mcpServerId: "m-oauth",
        status: "connected",
        hasRefreshToken: true,
      },
    ]);
    await user.type(
      screen.getByLabelText("Paste OAuth callback URL or code"),
      "http://127.0.0.1:4321/callback?code=ok&state=xyz",
    );
    await user.click(screen.getByRole("button", { name: "Complete" }));
    await waitFor(() => {
      expect(api.completeMcpOAuth).toHaveBeenCalledWith(
        "flow-1",
        "http://127.0.0.1:4321/callback?code=ok&state=xyz",
      );
      expect(screen.getByText("OAuth Connected")).toBeInTheDocument();
    });

    // Disconnect clears credentials
    await user.click(
      screen.getByRole("button", { name: "Disconnect cloudflare" }),
    );
    await waitFor(() => {
      expect(api.disconnectMcpOAuth).toHaveBeenCalledWith("m-oauth");
    });

    openSpy.mockRestore();
  });
});
