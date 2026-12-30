import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  MAX_FALLBACK_AGENT_ID_LEN,
  MAX_FALLBACK_CHAINS,
  MAX_FALLBACK_MODEL_ID_LEN,
  MAX_FALLBACK_TARGETS_PER_CHAIN,
  SETTINGS_STORAGE_KEY,
  loadSettings,
  sanitizeAgentFallbackModels,
  sanitizeSettings,
  saveSettings,
  type FallbackTarget,
} from "./settings";

describe("agentFallbackModels cross-agent schema", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("defaults to an empty canonical map", () => {
    expect(DEFAULT_SETTINGS.agentFallbackModels).toEqual({});
  });

  it("migrates legacy string arrays to same-agent targets on read", () => {
    const sanitized = sanitizeSettings({
      agentFallbackModels: {
        " agent-a ": [" model-1 ", "", "model-1", "model-2", 7, " "],
        "": ["ignored"],
        "bad-shape": "not-an-array",
      },
    });
    expect(sanitized.agentFallbackModels).toEqual({
      "agent-a": [
        { agentConnectionId: "agent-a", modelId: "model-1" },
        { agentConnectionId: "agent-a", modelId: "model-2" },
      ],
    });
  });

  it("normalizes mixed legacy and canonical entries preserving order and dedupe", () => {
    const sanitized = sanitizeAgentFallbackModels({
      "agent-a": [
        "legacy",
        { agentConnectionId: "agent-b", modelId: "homelab/auto" },
        { modelId: "missing-agent" },
        { agentConnectionId: "", modelId: "empty-agent" },
        { agentConnectionId: "  agent-b  ", modelId: " homelab/auto " },
        { agentConnectionId: 42, modelId: "bad-agent" },
        { agentConnectionId: "agent-b", modelId: "" },
        null,
        ["nested"],
        { agentConnectionId: "agent-b" },
      ],
    });
    expect(sanitized).toEqual({
      "agent-a": [
        { agentConnectionId: "agent-a", modelId: "legacy" },
        { agentConnectionId: "agent-b", modelId: "homelab/auto" },
        { agentConnectionId: "agent-a", modelId: "missing-agent" },
        { agentConnectionId: "agent-a", modelId: "empty-agent" },
      ],
    });
  });

  it("merges source keys that collide after trimming and dedupes targets", () => {
    expect(
      sanitizeAgentFallbackModels({
        " agent-a ": ["m1"],
        "agent-a": ["m1", "m2"],
      }),
    ).toEqual({
      "agent-a": [
        { agentConnectionId: "agent-a", modelId: "m1" },
        { agentConnectionId: "agent-a", modelId: "m2" },
      ],
    });
  });

  it("keeps the same model id on different target agents", () => {
    expect(
      sanitizeAgentFallbackModels({
        "agent-a": [
          { agentConnectionId: "agent-a", modelId: "shared" },
          { agentConnectionId: "agent-b", modelId: "shared" },
        ],
      }),
    ).toEqual({
      "agent-a": [
        { agentConnectionId: "agent-a", modelId: "shared" },
        { agentConnectionId: "agent-b", modelId: "shared" },
      ],
    });
  });

  it("enforces id lengths, per-chain target caps, and chain caps", () => {
    const tooLongAgent = "a".repeat(MAX_FALLBACK_AGENT_ID_LEN + 1);
    const tooLongModel = "m".repeat(MAX_FALLBACK_MODEL_ID_LEN + 1);
    const longChain = Array.from(
      { length: MAX_FALLBACK_TARGETS_PER_CHAIN + 5 },
      (_, i) => `model-${i}`,
    );
    const capped = sanitizeAgentFallbackModels({
      [tooLongAgent]: ["kept-out"],
      "agent-a": [
        { agentConnectionId: tooLongAgent, modelId: "bad-agent" },
        { agentConnectionId: "agent-b", modelId: tooLongModel },
        { agentConnectionId: "agent-b", modelId: "ok-model" },
        ...longChain,
      ],
    });
    expect(capped[tooLongAgent]).toBeUndefined();
    expect(capped["agent-a"]).toHaveLength(MAX_FALLBACK_TARGETS_PER_CHAIN);
    expect(capped["agent-a"][0]).toEqual({
      agentConnectionId: "agent-b",
      modelId: "ok-model",
    });
    expect(capped["agent-a"][1]).toEqual({
      agentConnectionId: "agent-a",
      modelId: "model-0",
    });

    const manyChains: Record<string, string[]> = {};
    for (let i = 0; i < MAX_FALLBACK_CHAINS + 5; i += 1) {
      manyChains[`agent-${String(i).padStart(3, "0")}`] = [`model-${i}`];
    }
    expect(Object.keys(sanitizeAgentFallbackModels(manyChains))).toHaveLength(
      MAX_FALLBACK_CHAINS,
    );
  });

  it("drops malformed top-level values without throwing", () => {
    expect(sanitizeAgentFallbackModels(null)).toEqual({});
    expect(sanitizeAgentFallbackModels(["agent-a"])).toEqual({});
    expect(sanitizeAgentFallbackModels("legacy")).toEqual({});
    expect(sanitizeAgentFallbackModels({ "agent-a": "model-1" })).toEqual({});
  });

  it("migrates legacy localStorage settings on load and saves canonical objects", () => {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        autoFallbackEnabled: true,
        agentFallbackModels: {
          "agent-a": ["model-1"],
          "agent-b": [{ agentConnectionId: "agent-b", modelId: "model-2" }],
        },
      }),
    );
    const loaded = loadSettings();
    expect(loaded.autoFallbackEnabled).toBe(true);
    expect(loaded.agentFallbackModels).toEqual({
      "agent-a": [{ agentConnectionId: "agent-a", modelId: "model-1" }],
      "agent-b": [{ agentConnectionId: "agent-b", modelId: "model-2" }],
    });

    saveSettings(loaded);
    const persisted = JSON.parse(
      window.localStorage.getItem(SETTINGS_STORAGE_KEY) ?? "{}",
    ) as { agentFallbackModels: Record<string, FallbackTarget[]> };
    expect(persisted.agentFallbackModels).toEqual({
      "agent-a": [{ agentConnectionId: "agent-a", modelId: "model-1" }],
      "agent-b": [{ agentConnectionId: "agent-b", modelId: "model-2" }],
    });
    expect(loadSettings().agentFallbackModels).toEqual(
      persisted.agentFallbackModels,
    );
  });
});
