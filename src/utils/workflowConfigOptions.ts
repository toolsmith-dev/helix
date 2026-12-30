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
