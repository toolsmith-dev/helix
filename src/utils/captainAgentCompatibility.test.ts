import { describe, expect, it } from "vitest";
import type { AgentConnection } from "../types";
import { getCaptainAgentCompatibilityWarning } from "./captainAgentCompatibility";

function makeAgent(
  overrides: Partial<AgentConnection> & Pick<AgentConnection, "name" | "transport">,
): AgentConnection {
  return {
    id: overrides.id ?? "agent-1",
    name: overrides.name,
    transport: overrides.transport,
    config: overrides.config ?? "{}",
    is_default: overrides.is_default ?? false,
    default_config_options: overrides.default_config_options ?? "{}",
    created_at: overrides.created_at ?? "2026-01-01T00:00:00Z",
  };
}

describe("getCaptainAgentCompatibilityWarning", () => {
  it("warns for remote/cloud transports that cannot reach localhost helix-app MCP", () => {
    const devinCloud = makeAgent({
      name: "Devin Cloud",
      transport: "devin-cloud",
      config: JSON.stringify({ token: "secret", orgId: "org-1" }),
    });
    const hermesGateway = makeAgent({
      name: "Hermes Gateway",
      transport: "hermes-gateway",
      config: JSON.stringify({ url: "https://hermes.example.com" }),
    });
    const hermesSsh = makeAgent({
      name: "Hermes (Remote SSH)",
      transport: "stdio",
      config: JSON.stringify({
        command: "ssh",
        args: ["-T", "dev@box", "hermes", "acp"],
      }),
    });

    for (const agent of [devinCloud, hermesGateway, hermesSsh]) {
      const warning = getCaptainAgentCompatibilityWarning(agent);
      expect(warning).not.toBeNull();
      expect(warning?.code).toBe("remote_mcp_unavailable");
      expect(warning?.badge).toBe("No local MCP");
      expect(warning?.message).toContain("captain_post_message");
      expect(warning?.message).toContain("app_create_session");
    }
  });

  it("warns for local hermes acp about partial shell guardrail", () => {
    const hermesLocal = makeAgent({
      name: "Hermes (Local)",
      transport: "stdio",
      config: JSON.stringify({ command: "hermes", args: ["acp"] }),
    });
    const hermesWin = makeAgent({
      name: "Hermes",
      transport: "stdio",
      config: JSON.stringify({ command: "C:\\tools\\hermes.exe", args: ["acp"] }),
    });

    for (const agent of [hermesLocal, hermesWin]) {
      const warning = getCaptainAgentCompatibilityWarning(agent);
      expect(warning).not.toBeNull();
      expect(warning?.code).toBe("hermes_partial_guardrail");
      expect(warning?.badge).toBe("Partial guardrail");
      expect(warning?.message).toContain("request_permission");
    }
  });

  it("returns null for fully compatible local stdio ACP agents", () => {
    const agents = [
      makeAgent({
        name: "Claude Code",
        transport: "stdio",
        config: JSON.stringify({
          command: "npx",
          args: ["-y", "@agentclientprotocol/claude-agent-acp"],
        }),
      }),
      makeAgent({
        name: "OMP",
        transport: "stdio",
        config: JSON.stringify({ command: "omp", args: ["acp"] }),
      }),
      makeAgent({
        name: "Jcode",
        transport: "stdio",
        config: JSON.stringify({ command: "jcode", args: ["acp"] }),
      }),
      makeAgent({
        name: "Gemini CLI",
        transport: "stdio",
        config: JSON.stringify({
          command: "npx",
          args: ["-y", "@google/gemini-cli", "--acp"],
        }),
      }),
    ];

    for (const agent of agents) {
      expect(getCaptainAgentCompatibilityWarning(agent)).toBeNull();
    }
  });
});
