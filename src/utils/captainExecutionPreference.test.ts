import { describe, expect, it } from "vitest";
import { buildCaptainExecutionPreferenceBlock } from "./captainExecutionPreference";

describe("buildCaptainExecutionPreferenceBlock", () => {
  it("returns empty for missing, auto, and unknown preferences", () => {
    expect(buildCaptainExecutionPreferenceBlock(undefined)).toBe("");
    expect(
      buildCaptainExecutionPreferenceBlock({
        requestTeamwork: false,
        delegationPreference: "auto",
      }),
    ).toBe("");
    expect(
      buildCaptainExecutionPreferenceBlock({
        requestTeamwork: false,
        delegationPreference: null,
      }),
    ).toBe("");
  });

  it("builds the composer Teamwork block for Auto Team and specific presets", () => {
    const autoBlock = buildCaptainExecutionPreferenceBlock({
      requestTeamwork: true,
      teamPresetId: null,
      teamPresetName: null,
    });
    expect(autoBlock).toContain("<execution_preference>");
    expect(autoBlock).toContain("explicitly enabled **Agent Teamwork**");
    expect(autoBlock).toContain("app_start_teamwork(...)");
    expect(autoBlock).toContain(
      "No specific Team Preset was selected; pass `autoTeam: true` to `app_start_teamwork`",
    );
    expect(autoBlock.endsWith("</execution_preference>\n\n")).toBe(true);

    const presetBlock = buildCaptainExecutionPreferenceBlock({
      requestTeamwork: true,
      teamPresetId: "preset-fullstack",
      teamPresetName: "Full-Stack Squad",
    });
    expect(presetBlock).toContain(
      'Use the selected Team Preset: **"Full-Stack Squad"** (`presetId`: `preset-fullstack`)',
    );
    expect(presetBlock).toContain('Pass `presetId: "preset-fullstack"` and `autoTeam: false`');
  });

  it("builds global delegation preference blocks for standard and teamwork", () => {
    const standardBlock = buildCaptainExecutionPreferenceBlock({
      requestTeamwork: false,
      delegationPreference: "standard",
    });
    expect(standardBlock).toContain(
      "global Captain delegation preference is **standard child sessions**",
    );
    expect(standardBlock).toContain("app_create_session");
    expect(standardBlock).toContain("captain_ask_user");

    const teamworkBlock = buildCaptainExecutionPreferenceBlock({
      requestTeamwork: false,
      delegationPreference: "teamwork",
    });
    expect(teamworkBlock).toContain(
      "global Captain delegation preference is **Agent Teamwork**",
    );
    expect(teamworkBlock).toContain("app_start_teamwork(...)");
    expect(teamworkBlock).toContain("autoTeam: true");
  });
});
