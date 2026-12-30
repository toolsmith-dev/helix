import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import AgentIcon, { resolveAgentBrand } from "./AgentIcon";

describe("AgentIcon", () => {
  it("resolves official ACP preset brands and falls back to generic for omp/custom", () => {
    expect(resolveAgentBrand(null, "antigravity")).toBe("antigravity");
    expect(resolveAgentBrand(null, "claude-code")).toBe("claude-code");
    expect(resolveAgentBrand(null, "codex")).toBe("codex");
    expect(resolveAgentBrand(null, "gemini-cli")).toBe("gemini-cli");
    expect(resolveAgentBrand(null, "copilot")).toBe("copilot");
    expect(resolveAgentBrand(null, "deepseek-harness")).toBe("deepseek");
    expect(resolveAgentBrand(null, "devin-cli")).toBe("devin");
    expect(resolveAgentBrand(null, "devin-desktop")).toBe("devin");
    expect(resolveAgentBrand(null, "opencode")).toBe("opencode");
    expect(resolveAgentBrand(null, "hermes-gateway")).toBe("hermes");
    expect(resolveAgentBrand(null, "omp")).toBe("generic");
    expect(resolveAgentBrand(null, "jcode")).toBe("generic");
    expect(resolveAgentBrand(null, "custom")).toBe("generic");
  });

  it("detects brand from agent name, transport, or config command", () => {
    expect(
      resolveAgentBrand({
        name: "My Custom Agent",
        transport: "hermes-gateway",
        config: "{}",
      }),
    ).toBe("hermes");

    expect(
      resolveAgentBrand({
        name: "Local Harness",
        transport: "stdio",
        config: JSON.stringify({ command: "dsh", args: ["acp"] }),
      }),
    ).toBe("deepseek");

    expect(
      resolveAgentBrand({
        name: "GitHub Copilot CLI",
        transport: "stdio",
        config: JSON.stringify({ command: "copilot", args: ["--acp"] }),
      }),
    ).toBe("copilot");

    expect(
      resolveAgentBrand({
        name: "Custom Wrapper",
        transport: "stdio",
        config: JSON.stringify({
          command: "npx",
          args: ["-y", "@github/copilot", "--acp"],
        }),
      }),
    ).toBe("copilot");

    expect(
      resolveAgentBrand({
        name: "Custom Unknown",
        transport: "stdio",
        config: JSON.stringify({ command: "my-custom-bin" }),
      }),
    ).toBe("generic");
  });

  it("renders official brand <img> assets and generic Bot fallback", () => {
    const { container, rerender } = render(
      <AgentIcon presetId="antigravity" />,
    );
    const agImg = container.querySelector('img[data-agent-brand="antigravity"]');
    expect(agImg).toBeInTheDocument();
    expect(agImg).not.toHaveClass("dark:invert");

    rerender(<AgentIcon presetId="hermes-gateway" />);
    const hermesImg = container.querySelector('img[data-agent-brand="hermes"]');
    expect(hermesImg).toBeInTheDocument();
    expect(hermesImg).toHaveClass("dark:invert");

    rerender(<AgentIcon presetId="copilot" />);
    const copilotImg = container.querySelector('img[data-agent-brand="copilot"]');
    expect(copilotImg).toBeInTheDocument();
    expect(copilotImg).toHaveClass("dark:invert");

    rerender(<AgentIcon presetId="omp" />);
    expect(
      container.querySelector('svg[data-agent-brand="generic"]'),
    ).toBeInTheDocument();

    rerender(<AgentIcon agent={null} />);
    expect(
      container.querySelector('svg[data-agent-brand="generic"]'),
    ).toBeInTheDocument();
  });
});
