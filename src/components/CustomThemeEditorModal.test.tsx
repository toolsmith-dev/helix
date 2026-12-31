import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CustomThemeEditorModal from "./CustomThemeEditorModal";
import {
  applyThemeToDocument,
  clonePresetToCustomTheme,
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE,
  hexToHsl,
  THEME_TOKEN_KEYS,
  type AppearanceSettings,
  type CustomTheme,
} from "../themes";
import type { AgentConnection, GeneratedCustomTheme } from "../types";

const mockListAgentConnections = vi.fn<() => Promise<AgentConnection[]>>();
const mockGenerateCustomTheme = vi.fn();
const mockUploadAttachmentFile = vi.fn();
const mockFetchRemoteAttachmentBlob = vi.fn();
const mockGetAttachmentData = vi.fn();

vi.mock("../api", () => ({
  listAgentConnections: () => mockListAgentConnections(),
  generateCustomTheme: (input: unknown) => mockGenerateCustomTheme(input),
  uploadAttachmentFile: (file: File) => mockUploadAttachmentFile(file),
  fetchRemoteAttachmentBlob: (id: string, variant?: string) =>
    mockFetchRemoteAttachmentBlob(id, variant),
  getAttachmentData: (id: string, variant?: string) =>
    mockGetAttachmentData(id, variant),
}));

const SAMPLE_AGENTS: AgentConnection[] = [
  {
    id: "agent-claude",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-gemini",
    name: "Gemini CLI",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const MATRIX_GENERATED_THEME: GeneratedCustomTheme = {
  name: "Matrix Terminal",
  polarity: "dark",
  tokens: {
    background: "120 33.3% 2.4%",
    foreground: "129 100% 89.2%",
    card: "126 41.7% 4.7%",
    "card-foreground": "129 100% 89.2%",
    popover: "129 41.2% 6.7%",
    "popover-foreground": "129 100% 89.2%",
    primary: "135.3 100% 50%",
    "primary-foreground": "131 80% 3.9%",
    secondary: "129 38.8% 9.6%",
    "secondary-foreground": "129 100% 89.2%",
    muted: "132 36.6% 8%",
    "muted-foreground": "128 35.4% 57.6%",
    accent: "129 39.7% 12.4%",
    "accent-foreground": "128 100% 91.6%",
    destructive: "0 66.7% 48%",
    "destructive-foreground": "0 0% 98%",
    border: "129 42.2% 16.3%",
    input: "129 42.2% 16.3%",
    ring: "135.3 100% 50%",
    "code-bg": "120 50% 1.6%",
    "code-border": "129 41.2% 13.3%",
  },
  warnings: ["Adjusted foreground contrast for readability."],
  agentId: "agent-gemini",
};

function rootStyleProperty(name: string): string {
  return document.documentElement.style.getPropertyValue(name);
}

function resetDocumentState(): void {
  const root = document.documentElement;
  root.className = "";
  root.removeAttribute("data-theme");
  root.removeAttribute("data-polarity");
  root.removeAttribute("data-font-size");
  root.removeAttribute("style");
  document.querySelector('meta[name="theme-color"]')?.remove();
}

function renderModal(overrides?: {
  initialTheme?: CustomTheme;
  committedAppearance?: AppearanceSettings;
}) {
  const committedAppearance = overrides?.committedAppearance ?? {
    ...DEFAULT_APPEARANCE,
    colorMode: "dark",
    darkPreset: "nord",
    accentColor: "preset",
  };
  applyThemeToDocument(committedAppearance, {
    prefersDark: true,
    customThemes: [],
  });
  const initialTheme =
    overrides?.initialTheme ?? clonePresetToCustomTheme("nord", "My Nord");
  const onSave = vi.fn<(theme: CustomTheme) => void>();
  const onClose = vi.fn<() => void>();

  const utils = render(
    <CustomThemeEditorModal
      mode="create"
      initialTheme={initialTheme}
      committedAppearance={committedAppearance}
      committedCustomThemes={[]}
      systemPrefersDark={true}
      onSave={onSave}
      onClose={onClose}
    />,
  );
  return { ...utils, onSave, onClose, committedAppearance, initialTheme };
}

beforeEach(() => {
  resetDocumentState();
  mockListAgentConnections.mockReset();
  mockGenerateCustomTheme.mockReset();
  mockListAgentConnections.mockResolvedValue(SAMPLE_AGENTS);
});

afterEach(() => {
  resetDocumentState();
});

describe("CustomThemeEditorModal AI Theme Generator", () => {
  it("disables Generate and shows actionable notice when no agents are configured", async () => {
    mockListAgentConnections.mockResolvedValue([]);
    renderModal();

    expect(
      await screen.findByText(
        /Add an agent in Settings → Agents to use AI theme generation/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^generate$/i })).toBeDisabled();
    expect(screen.getByLabelText("AI theme prompt")).toBeDisabled();
    expect(
      screen.queryByLabelText("AI theme generator agent"),
    ).not.toBeInTheDocument();

    // Manual editing remains fully functional
    expect(screen.getByLabelText("Theme name")).toBeEnabled();
    expect(screen.getByLabelText("Background hex")).toBeEnabled();
  });

  it("defaults agent selector to the default agent and allows selecting another agent via SearchableConfigSelect", async () => {
    const user = userEvent.setup();
    mockGenerateCustomTheme.mockResolvedValue(MATRIX_GENERATED_THEME);
    renderModal();

    const agentTrigger = await screen.findByLabelText(
      "AI theme generator agent",
    );
    expect(agentTrigger).toHaveTextContent(/Gemini CLI \(Default\)/i);

    await user.click(agentTrigger);
    await user.click(
      await screen.findByRole("option", { name: /Claude Code/i }),
    );
    expect(agentTrigger).toHaveTextContent(/Claude Code/i);

    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "make it Matrix themed",
    );
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    await waitFor(() => {
      expect(mockGenerateCustomTheme).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "make it Matrix themed",
          mode: "create",
          basePresetId: "nord",
          preferredPolarity: "dark",
          agentConnectionId: "agent-claude",
          currentTokens: expect.objectContaining({
            background: DARK_THEME_PRESETS.nord.tokens.background,
          }),
        }),
      );
    });
  });

  it("populates draft and live preview without auto-saving, displays warnings, and saves on explicit submit", async () => {
    const user = userEvent.setup();
    mockGenerateCustomTheme.mockResolvedValue(MATRIX_GENERATED_THEME);
    const { onSave } = renderModal();

    await screen.findByLabelText("AI theme generator agent");

    const promptInput = screen.getByLabelText("AI theme prompt");
    await user.type(promptInput, "make it Matrix themed{enter}");

    await waitFor(() => {
      expect(screen.getByLabelText("Theme name")).toHaveValue(
        "Matrix Terminal",
      );
    });

    // Must NOT auto-save
    expect(onSave).not.toHaveBeenCalled();

    // Live preview immediately reflects generated tokens
    expect(rootStyleProperty("--background")).toBe("120 33.3% 2.4%");
    expect(rootStyleProperty("--primary")).toBe("135.3 100% 50%");

    // Non-fatal warnings banner displayed
    expect(
      screen.getByText(/Adjusted foreground contrast for readability/i),
    ).toBeInTheDocument();

    // User can save explicitly
    await user.click(screen.getByRole("button", { name: /save & apply/i }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const savedTheme = onSave.mock.calls[0][0] as CustomTheme;
    expect(savedTheme.name).toBe("Matrix Terminal");
    expect(savedTheme.polarity).toBe("dark");
    expect(savedTheme.overrides.background).toBe("120 33.3% 2.4%");
    expect(savedTheme.overrides.primary).toBe("135.3 100% 50%");
  });

  it("reverts all AI-previewed CSS variables cleanly on Cancel", async () => {
    const user = userEvent.setup();
    mockGenerateCustomTheme.mockResolvedValue(MATRIX_GENERATED_THEME);
    const { onSave, onClose, unmount } = renderModal();

    await screen.findByLabelText("AI theme generator agent");
    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "make it Matrix themed",
    );
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    await waitFor(() => {
      expect(rootStyleProperty("--primary")).toBe("135.3 100% 50%");
    });

    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();

    // Unmount modal as parent would upon onClose
    unmount();

    // Every single one of the 21 tokens must revert to Nord
    for (const key of THEME_TOKEN_KEYS) {
      expect(rootStyleProperty(`--${key}`)).toBe(
        DARK_THEME_PRESETS.nord.tokens[key],
      );
    }
    expect(document.documentElement.dataset.theme).toBe("nord");
  });

  it("supports cancelling an in-flight AI generation and discards late responses", async () => {
    const user = userEvent.setup();
    let resolvePending!: (val: GeneratedCustomTheme) => void;
    mockGenerateCustomTheme.mockImplementation(
      () =>
        new Promise<GeneratedCustomTheme>((resolve) => {
          resolvePending = resolve;
        }),
    );

    renderModal();
    await screen.findByLabelText("AI theme generator agent");

    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "Cyberpunk neon",
    );
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    // Loading state and Cancel button visible
    expect(
      await screen.findByText(/Generating palette with AI/i),
    ).toBeInTheDocument();
    const cancelAiBtn = screen.getByRole("button", {
      name: /cancel ai theme generation/i,
    });
    await user.click(cancelAiBtn);

    // Loading indicator disappears and late response is ignored
    expect(
      screen.queryByText(/Generating palette with AI/i),
    ).not.toBeInTheDocument();

    resolvePending(MATRIX_GENERATED_THEME);
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByLabelText("Theme name")).toHaveValue("My Nord");
    expect(rootStyleProperty("--background")).toBe(
      DARK_THEME_PRESETS.nord.tokens.background,
    );
  });

  it("shows inline error feedback on RPC failure without wiping existing draft", async () => {
    const user = userEvent.setup();
    mockGenerateCustomTheme.mockRejectedValue(
      new Error("Timed out waiting for ACP prompt"),
    );

    renderModal();
    await screen.findByLabelText("AI theme generator agent");

    const nameInput = screen.getByLabelText("Theme name");
    await user.clear(nameInput);
    await user.type(nameInput, "Keep My Draft");

    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "make it Matrix themed",
    );
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Timed out waiting for ACP prompt/i);
    expect(nameInput).toHaveValue("Keep My Draft");
  });

  it("toggles glassmorphism controls with live preview, saves glass settings, and reverts cleanly on cancel", async () => {
    const user = userEvent.setup();
    const { onSave, unmount } = renderModal();

    const glassSwitch = screen.getByRole("switch", {
      name: /enable glassmorphism/i,
    });
    expect(glassSwitch).toHaveAttribute("aria-checked", "false");
    expect(document.documentElement.getAttribute("data-glass")).toBeNull();

    // Enable glassmorphism -> sliders appear and live preview sets CSS vars
    await user.click(glassSwitch);
    expect(glassSwitch).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.getAttribute("data-glass")).toBe("true");
    expect(rootStyleProperty("--glass-blur")).toBe("14px");

    // Adjust blur slider
    const blurSlider = screen.getByLabelText("Backdrop blur");
    fireEvent.change(blurSlider, { target: { value: "22" } });
    expect(rootStyleProperty("--glass-blur")).toBe("22px");

    // Save persists glass settings
    await user.click(screen.getByRole("button", { name: /save & apply/i }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].glass).toEqual({
      enabled: true,
      surfaceOpacity: 0.72,
      popoverOpacity: 0.78,
      blurPx: 22,
      borderOpacity: 0.35,
      ambientGlow: 0.35,
    });
    unmount();

    // Opening again and cancelling must revert data-glass without leaking
    const view2 = renderModal();
    await user.click(
      screen.getByRole("switch", { name: /enable glassmorphism/i }),
    );
    expect(document.documentElement.getAttribute("data-glass")).toBe("true");
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    view2.unmount();

    expect(document.documentElement.getAttribute("data-glass")).toBeNull();
    expect(rootStyleProperty("--glass-blur")).toBe("0px");
  });

  it("applies AI-generated glassmorphism settings into the draft", async () => {
    const user = userEvent.setup();
    mockGenerateCustomTheme.mockResolvedValue({
      ...MATRIX_GENERATED_THEME,
      name: "Frosted Matrix",
      glass: {
        enabled: true,
        surfaceOpacity: 0.6,
        popoverOpacity: 0.7,
        blurPx: 20,
        borderOpacity: 0.3,
        ambientGlow: 0.5,
      },
    });

    renderModal();
    await screen.findByLabelText("AI theme generator agent");

    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "frosted glass matrix theme",
    );
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    await waitFor(() => {
      expect(
        screen.getByRole("switch", { name: /enable glassmorphism/i }),
      ).toHaveAttribute("aria-checked", "true");
    });
    expect(document.documentElement.getAttribute("data-glass")).toBe("true");
    expect(rootStyleProperty("--glass-blur")).toBe("20px");
    expect(rootStyleProperty("--glass-surface-opacity")).toBe("0.6");
  });

  it("auto-switches to Tweak current mode after generating and sends refine context on follow-up prompts", async () => {
    const user = userEvent.setup();
    mockGenerateCustomTheme
      .mockResolvedValueOnce(MATRIX_GENERATED_THEME)
      .mockResolvedValueOnce({
        ...MATRIX_GENERATED_THEME,
        tokens: {
          ...MATRIX_GENERATED_THEME.tokens,
          primary: "280 90% 60%",
        },
        warnings: [],
      });

    renderModal();
    await screen.findByLabelText("AI theme generator agent");

    // Starts in New mode
    const newRadio = screen.getByRole("radio", { name: /^new$/i });
    const tweakRadio = screen.getByRole("radio", { name: /tweak current/i });
    expect(newRadio).toHaveAttribute("aria-checked", "true");
    expect(tweakRadio).toHaveAttribute("aria-checked", "false");

    // Initial generate
    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "make it Matrix themed",
    );
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    await waitFor(() => {
      expect(tweakRadio).toHaveAttribute("aria-checked", "true");
    });
    expect(screen.getByLabelText("AI theme prompt")).toHaveValue("");

    // Follow-up tweak sends mode: "refine" with currentName & currentTokens
    await user.type(
      screen.getByLabelText("AI theme prompt"),
      "make the accent purple",
    );
    await user.click(screen.getByRole("button", { name: /^tweak$/i }));

    await waitFor(() => {
      expect(mockGenerateCustomTheme).toHaveBeenLastCalledWith(
        expect.objectContaining({
          prompt: "make the accent purple",
          mode: "refine",
          currentName: "Matrix Terminal",
          currentTokens: expect.objectContaining({
            background: MATRIX_GENERATED_THEME.tokens.background,
          }),
        }),
      );
    });
    expect(rootStyleProperty("--primary")).toBe("280 90% 60%");
  });

  it("uploads, previews, adjusts, and saves an asset-backed background image", async () => {
    const user = userEvent.setup();
    mockUploadAttachmentFile.mockResolvedValue({
      id: "asset-ironman-99",
      kind: "image",
      mimeType: "image/png",
      name: "iron-man.png",
      size: 1024,
    });
    mockGetAttachmentData.mockResolvedValue({
      id: "asset-ironman-99",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
      name: "iron-man.png",
      size: 1024,
      variant: "full",
    });

    const { onSave } = renderModal();
    const fileInput = screen.getByLabelText(
      "Upload background image file",
    ) as HTMLInputElement;
    const file = new File(["fake-png"], "iron-man.png", { type: "image/png" });

    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockUploadAttachmentFile).toHaveBeenCalledWith(file);
    });

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-bg-image")).toBe(
        "true",
      );
    });
    expect(screen.getByText("iron-man.png")).toBeInTheDocument();

    // Adjust opacity and blur sliders
    fireEvent.change(screen.getByLabelText("Background image opacity"), {
      target: { value: "55" },
    });
    fireEvent.change(screen.getByLabelText("Background image blur"), {
      target: { value: "6" },
    });
    await user.click(screen.getByRole("radio", { name: /^contain$/i }));
    await user.click(screen.getByRole("radio", { name: /^top$/i }));

    expect(rootStyleProperty("--bg-image-opacity")).toBe("0.55");
    expect(rootStyleProperty("--bg-image-blur")).toBe("6px");
    expect(rootStyleProperty("--bg-image-size")).toBe("contain");
    expect(rootStyleProperty("--bg-image-position")).toBe("top");

    // Save and verify backgroundImage payload
    await user.click(screen.getByRole("button", { name: /save & apply/i }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0][0];
    expect(saved.backgroundImage).toEqual({
      enabled: true,
      assetId: "asset-ironman-99",
      fileName: "iron-man.png",
      opacity: 0.55,
      blurPx: 6,
      fit: "contain",
      position: "top",
    });
  });

  it("reverts background image preview on cancel without leaking", async () => {
    const user = userEvent.setup();
    mockUploadAttachmentFile.mockResolvedValue({
      id: "asset-cancel-1",
      kind: "image",
      mimeType: "image/jpeg",
      name: "cancel.jpg",
      size: 512,
    });
    mockGetAttachmentData.mockResolvedValue({
      id: "asset-cancel-1",
      dataUrl: "data:image/jpeg;base64,/9j/4AAQ=",
      mimeType: "image/jpeg",
      name: "cancel.jpg",
      size: 512,
      variant: "full",
    });

    const { unmount } = renderModal();
    const fileInput = screen.getByLabelText("Upload background image file");
    const file = new File(["fake-jpg"], "cancel.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-bg-image")).toBe(
        "true",
      );
    });

    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    unmount();

    expect(document.documentElement.getAttribute("data-bg-image")).toBeNull();
    expect(rootStyleProperty("--bg-image-url")).toBe("none");
  });
});

describe("CustomThemeEditorModal contrast audit", () => {
  it("shows a compact contrast pass status when all semantic pairs meet WCAG AA", () => {
    renderModal({
      initialTheme: clonePresetToCustomTheme("tron-grid", "My Tron"),
    });

    const audit = screen.getByRole("status", {
      name: /theme contrast audit/i,
    });
    expect(audit).toHaveAttribute("aria-live", "polite");
    expect(audit).toHaveAttribute("data-contrast-state", "pass");
    expect(within(audit).getByText("Contrast pass")).toBeInTheDocument();
    expect(
      within(audit).getByText(
        /All 9 text pairs meet WCAG AA \(4\.5:1\) for normal text/i,
      ),
    ).toBeInTheDocument();
    expect(within(audit).queryByText("Contrast warning")).not.toBeInTheDocument();
  });

  it("lists failing pairs with ratios and guidance live while keeping Save & Apply enabled", async () => {
    const user = userEvent.setup();
    const { onSave } = renderModal({
      initialTheme: clonePresetToCustomTheme("helix-paper", "Teal Paper"),
    });

    const initialAudit = screen.getByRole("status", {
      name: /theme contrast audit/i,
    });
    expect(initialAudit).toHaveAttribute("data-contrast-state", "pass");

    // Teal primary (#1c989c) with white text yields 3.49:1 contrast.
    fireEvent.change(screen.getByLabelText("Primary hex"), {
      target: { value: "#1c989c" },
    });
    fireEvent.change(screen.getByLabelText("Primary text hex"), {
      target: { value: "#ffffff" },
    });

    const audit = screen.getByRole("status", {
      name: /theme contrast audit/i,
    });
    expect(audit).toHaveAttribute("aria-live", "polite");
    expect(audit).toHaveAttribute("data-contrast-state", "fail");
    expect(within(audit).getByText("Contrast warning")).toBeInTheDocument();
    expect(
      within(audit).getByText(
        /1 of 9 text pairs are below 4\.5:1 \(WCAG AA for normal text\)/i,
      ),
    ).toBeInTheDocument();
    expect(within(audit).getByText(/Increase the lightness contrast/i)).toBeInTheDocument();
    expect(
      within(audit).getByText(/You can still save and apply this theme/i),
    ).toBeInTheDocument();

    const pairRows = audit.querySelectorAll("[data-contrast-pair]");
    expect(pairRows).toHaveLength(1);
    const failingRow = pairRows[0] as HTMLElement;
    expect(failingRow).toHaveAttribute("data-contrast-pair", "primary");
    expect(
      within(failingRow).getByText("Primary button text"),
    ).toBeInTheDocument();
    expect(
      within(failingRow).getByText("--primary-foreground on --primary"),
    ).toBeInTheDocument();
    expect(within(failingRow).getByText("3.49:1")).toBeInTheDocument();
    expect(within(audit).queryByText("Contrast pass")).not.toBeInTheDocument();

    // Warning is non-blocking: Save & Apply stays enabled and persists the theme.
    const saveButton = screen.getByRole("button", { name: /save & apply/i });
    expect(saveButton).toBeEnabled();
    await user.click(saveButton);
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0][0] as CustomTheme;
    expect(saved.name).toBe("Teal Paper");
    expect(saved.overrides.primary).toBe(hexToHsl("#1c989c"));
    expect(saved.overrides["primary-foreground"]).toBe("0 0% 100%");
  });
});
