import type { SessionConfigOption } from "../types";

/**
 * Shared frontend config-option key helpers mirroring the backend's model option
 * detection (`service::normalized_config_key` / `is_model_config_option`).
 *
 * A catalog may expose its model selector under a non-`model` id (for example
 * `devinVersion` or another provider-specific id surfaced as the model option).
 * Callers with a ready catalog probe should pass `modelOptionId`; the static
 * fallback still recognizes the backend's built-in legacy ids so extraction and
 * unprobed editor states lift `configOptions.devinVersion` consistently.
 */
export function normalizeConfigOptionKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

export function isModelConfigOptionKey(
  key: string,
  modelOptionId?: string | null,
): boolean {
  const trimmedKey = key.trim();
  if (!trimmedKey) return false;
  if (modelOptionId && trimmedKey === modelOptionId.trim()) return true;
  const normalized = normalizeConfigOptionKey(trimmedKey);
  return normalized === "model" || normalized === "devinversion";
}

/** Mirrors `UnifiedModelPicker`'s reasoning/thinking option detection. */
export function isReasoningConfigOption(
  opt: SessionConfigOption | null | undefined,
): boolean {
  if (!opt) return false;
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = (opt.name ?? "").toLowerCase();
  return (
    cat === "thought_level" ||
    cat === "reasoning" ||
    id === "thought_level" ||
    id === "thinking" ||
    id === "reasoning" ||
    id === "reasoning_effort" ||
    id === "effort" ||
    name.includes("thinking") ||
    name.includes("reasoning")
  );
}

export function findReasoningConfigOption(
  options?: SessionConfigOption[] | null,
  exclude?: SessionConfigOption | null,
): SessionConfigOption | null {
  if (!options || options.length === 0) return null;
  return (
    options.find(
      (option) => option !== exclude && isReasoningConfigOption(option),
    ) ?? null
  );
}

export function isReasoningConfigOptionKey(
  key: string,
  reasoningOptionId?: string | null,
): boolean {
  const trimmedKey = key.trim();
  if (!trimmedKey) return false;
  if (reasoningOptionId && trimmedKey === reasoningOptionId.trim()) {
    return true;
  }
  const normalized = normalizeConfigOptionKey(trimmedKey);
  return (
    normalized === "thoughtlevel" ||
    normalized === "thinking" ||
    normalized === "reasoning" ||
    normalized === "reasoningeffort" ||
    normalized === "effort"
  );
}
