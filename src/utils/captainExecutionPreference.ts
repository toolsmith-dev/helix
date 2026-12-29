import type { PromptExecutionPreference } from "../api";
import {
  buildCaptainDispatchTargetBlock,
  isDispatchOverrideTeamworkCompatible,
} from "./captainDispatchTarget";

/**
 * Mirrors Rust `build_captain_execution_preference_block` in
 * `crates/helix-core/src/captain.rs` so queued/offline Captain prompts embed the
 * same hidden `<execution_preference>` and `<dispatch_target_override>` blocks
 * that the backend builds for immediate turns.
 * Returns an empty string for `auto`, unknown, or missing preferences.
 */
export function buildCaptainExecutionPreferenceBlock(
  pref: PromptExecutionPreference | undefined | null,
): string {
  if (!pref) return "";

  const dispatchBlock = buildCaptainDispatchTargetBlock(
    pref.dispatchTargetOverride,
  );
  const teamworkAllowed = isDispatchOverrideTeamworkCompatible(
    pref.dispatchTargetOverride,
  );

  let execBlock = "";
  if (pref.requestTeamwork && teamworkAllowed) {
    const presetId = pref.teamPresetId?.trim();
    const presetName = pref.teamPresetName?.trim();
    let presetLine: string;
    if (presetId && presetName) {
      presetLine = `- Use the selected Team Preset: **"${presetName}"** (\`presetId\`: \`${presetId}\`). Pass \`presetId: "${presetId}"\` and \`autoTeam: false\` to \`app_start_teamwork\`.\n`;
    } else if (presetId) {
      presetLine = `- Use the selected Team Preset (\`presetId\`: \`${presetId}\`). Pass \`presetId: "${presetId}"\` and \`autoTeam: false\` to \`app_start_teamwork\`.\n`;
    } else {
      presetLine =
        "- No specific Team Preset was selected; pass `autoTeam: true` to `app_start_teamwork` so the Planner designs tailored roles automatically.\n";
    }
    execBlock = `<execution_preference>\nThe user explicitly enabled **Agent Teamwork** in the Captain composer for this turn.\n- Honor this preference by delegating execution via \`app_start_teamwork(...)\` rather than a single \`app_create_session\` (unless a brief clarifying question is strictly required first).\n${presetLine}</execution_preference>\n\n`;
  } else if (teamworkAllowed) {
    const delegation = pref.delegationPreference?.trim().toLowerCase();
    if (delegation === "standard") {
      execBlock = `<execution_preference>\nThe user's global Captain delegation preference is **standard child sessions**.\n- Prefer delegating this turn to a single \`app_create_session\` unless the user explicitly asks for Teamwork or the task clearly needs multi-stage team planning + QA/review.\n- Still use common sense: if the task is genuinely on the boundary (ambiguous scope or speed vs. multi-stage QA tradeoff), briefly confirm with \`captain_ask_user\` (e.g. "Quick standard session" vs. "Agent Teamwork — plan + QA + review") before spawning.\n</execution_preference>\n\n`;
    } else if (delegation === "teamwork") {
      execBlock = `<execution_preference>\nThe user's global Captain delegation preference is **Agent Teamwork**.\n- For implementation work, prefer \`app_start_teamwork(...)\` over a single \`app_create_session\` (pass \`autoTeam: true\` when no Team Preset is selected, or \`presetId\` with \`autoTeam: false\` when a preset is chosen).\n- Simple Q&A or read-only investigations may still use a standard \`app_create_session\`.\n- Still use common sense: if the task is genuinely on the boundary (ambiguous scope or speed vs. multi-stage QA tradeoff), briefly confirm with \`captain_ask_user\` before spawning.\n</execution_preference>\n\n`;
    }
  }

  return `${execBlock}${dispatchBlock}`;
}
