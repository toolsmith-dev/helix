import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  AlertTriangle,
  Image as ImageIcon,
  Loader2,
  Moon,
  Palette,
  RotateCcw,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  generateCustomTheme,
  listAgentConnections,
  uploadAttachmentFile,
} from "../api";
import type { AgentConnection } from "../types";
import {
  applyThemeToDocument,
  DARK_PRESET_IDS,
  DARK_THEME_PRESETS,
  DEFAULT_BACKGROUND_IMAGE,
  DEFAULT_GLASS_SETTINGS,
  defaultPresetForPolarity,
  getPresetById,
  hexToHsl,
  hslToHex,
  isValidHexColor,
  LIGHT_PRESET_IDS,
  LIGHT_THEME_PRESETS,
  MAX_CUSTOM_THEME_NAME_LEN,
  previewCustomThemeOnDocument,
  resolveCustomThemeAsPreset,
  sanitizeBackgroundImage,
  sanitizeCustomThemeName,
  sanitizeGlassSettings,
  sanitizeTokenOverrides,
  type AppearanceSettings,
  type BackgroundImageFit,
  type BackgroundImagePosition,
  type CustomTheme,
  type ThemeBackgroundImage,
  type ThemeGlassSettings,
  type ThemePolarity,
  type ThemePresetId,
  type ThemeTokenKey,
} from "../themes";
import {
  primeThemeBackgroundCache,
  resolveThemeBackgroundAssetUrl,
  syncDocumentBackgroundImage,
} from "../themeBackground";
import { cn } from "../lib/utils";
import { auditThemeContrast } from "../themeContrast";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import ThemeContrastAuditPanel from "./ThemeContrastAuditPanel";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export interface CustomThemeEditorModalProps {
  mode: "create" | "edit";
  initialTheme: CustomTheme;
  committedAppearance: AppearanceSettings;
  committedCustomThemes: readonly CustomTheme[];
  systemPrefersDark: boolean;
  onSave: (theme: CustomTheme) => void;
  onClose: () => void;
  /** Optional slot above metadata (used by AI theme generator in T4). */
  renderTopSlot?: (ctx: {
    draft: CustomTheme;
    onApplyDraft: (updater: (prev: CustomTheme) => CustomTheme) => void;
  }) => ReactNode;
}

interface TokenControlSpec {
  key: ThemeTokenKey;
  label: string;
}

interface TokenGroupSpec {
  id: string;
  title: string;
  description: string;
  tokens: TokenControlSpec[];
}

export const TOKEN_EDITOR_GROUPS: TokenGroupSpec[] = [
  {
    id: "surfaces",
    title: "Surfaces",
    description: "App canvas, panels, popovers, and secondary containers.",
    tokens: [
      { key: "background", label: "Background" },
      { key: "card", label: "Card" },
      { key: "popover", label: "Popover" },
      { key: "secondary", label: "Secondary" },
      { key: "muted", label: "Muted" },
    ],
  },
  {
    id: "text",
    title: "Text & Foregrounds",
    description: "Primary, card, popover, and muted text contrast.",
    tokens: [
      { key: "foreground", label: "Foreground" },
      { key: "card-foreground", label: "Card text" },
      { key: "popover-foreground", label: "Popover text" },
      { key: "secondary-foreground", label: "Secondary text" },
      { key: "muted-foreground", label: "Muted text" },
    ],
  },
  {
    id: "brand",
    title: "Brand & Interactive",
    description: "Buttons, active highlights, hover states, and focus rings.",
    tokens: [
      { key: "primary", label: "Primary" },
      { key: "primary-foreground", label: "Primary text" },
      { key: "accent", label: "Accent" },
      { key: "accent-foreground", label: "Accent text" },
      { key: "ring", label: "Focus ring" },
    ],
  },
  {
    id: "borders",
    title: "Borders & Inputs",
    description: "Dividers, outlines, and form control borders.",
    tokens: [
      { key: "border", label: "Border" },
      { key: "input", label: "Input border" },
    ],
  },
  {
    id: "status-code",
    title: "Status & Code",
    description: "Destructive actions and code block surfaces.",
    tokens: [
      { key: "destructive", label: "Destructive" },
      { key: "destructive-foreground", label: "Destructive text" },
      { key: "code-bg", label: "Code background" },
      { key: "code-border", label: "Code border" },
    ],
  },
];

export default function CustomThemeEditorModal({
  mode,
  initialTheme,
  committedAppearance,
  committedCustomThemes,
  systemPrefersDark,
  onSave,
  onClose,
  renderTopSlot,
}: CustomThemeEditorModalProps) {
  const [draft, setDraft] = useState<CustomTheme>(() => ({
    ...initialTheme,
    overrides: { ...initialTheme.overrides },
    ...(initialTheme.glass ? { glass: { ...initialTheme.glass } } : {}),
    ...(initialTheme.backgroundImage
      ? { backgroundImage: { ...initialTheme.backgroundImage } }
      : {}),
  }));
  const [hexDrafts, setHexDrafts] = useState<
    Partial<Record<ThemeTokenKey, string>>
  >({});
  const [bgUploading, setBgUploading] = useState(false);
  const [bgError, setBgError] = useState<string | null>(null);
  const [bgPreviewUrl, setBgPreviewUrl] = useState<string | null>(null);
  const bgFileInputRef = useRef<HTMLInputElement | null>(null);

  // AI Theme Generator state
  const [agents, setAgents] = useState<AgentConnection[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [aiMode, setAiMode] = useState<"create" | "refine">(() =>
    mode === "edit" ||
    Object.keys(initialTheme.overrides).length > 0 ||
    Boolean(initialTheme.glass?.enabled)
      ? "refine"
      : "create",
  );
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiWarnings, setAiWarnings] = useState<string[]>([]);
  const aiRequestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const agentSelectChoices = useMemo<SelectChoice[]>(
    () =>
      agents.map((agent) => ({
        value: agent.id,
        name: `${agent.name}${agent.is_default ? " (Default)" : ""}`,
      })),
    [agents],
  );

  const basePresetChoices = useMemo<SelectChoice[]>(
    () => [
      ...DARK_PRESET_IDS.map((id) => ({
        value: id,
        name: DARK_THEME_PRESETS[id].label,
        description: DARK_THEME_PRESETS[id].description,
        group: "Dark",
      })),
      ...LIGHT_PRESET_IDS.map((id) => ({
        value: id,
        name: LIGHT_THEME_PRESETS[id].label,
        description: LIGHT_THEME_PRESETS[id].description,
        group: "Light",
      })),
    ],
    [],
  );

  const committedAppearanceRef = useRef(committedAppearance);
  const committedCustomThemesRef = useRef(committedCustomThemes);
  const systemPrefersDarkRef = useRef(systemPrefersDark);
  const didSaveRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    Promise.resolve()
      .then(() => listAgentConnections())
      .then((list) => {
        if (!active) return;
        const safeList = Array.isArray(list) ? list : [];
        setAgents(safeList);
        const preferred =
          safeList.find((a) => a.is_default) ?? safeList[0] ?? null;
        setSelectedAgentId(preferred?.id ?? "");
        setAgentsLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setAgents([]);
        setSelectedAgentId("");
        setAgentsLoaded(true);
      });
    return () => {
      active = false;
      mountedRef.current = false;
      aiRequestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    committedAppearanceRef.current = committedAppearance;
    committedCustomThemesRef.current = committedCustomThemes;
    systemPrefersDarkRef.current = systemPrefersDark;
  }, [committedAppearance, committedCustomThemes, systemPrefersDark]);

  // Apply live preview on every draft change
  useEffect(() => {
    previewCustomThemeOnDocument(draft, committedAppearanceRef.current);
    syncDocumentBackgroundImage(draft.backgroundImage);
  }, [draft]);

  // Resolve thumbnail preview URL for the currently selected background asset
  useEffect(() => {
    const assetId = draft.backgroundImage?.assetId;
    if (!assetId) {
      setBgPreviewUrl(null);
      return;
    }
    let active = true;
    void resolveThemeBackgroundAssetUrl(assetId).then((url) => {
      if (active) setBgPreviewUrl(url);
    });
    return () => {
      active = false;
    };
  }, [draft.backgroundImage?.assetId]);

  // Guaranteed zero-leak restoration when unmounting without saving
  useEffect(() => {
    return () => {
      if (!didSaveRef.current) {
        const restored = applyThemeToDocument(committedAppearanceRef.current, {
          prefersDark: systemPrefersDarkRef.current,
          customThemes: committedCustomThemesRef.current,
        });
        syncDocumentBackgroundImage(restored.preset.backgroundImage);
      }
    };
  }, []);

  const handleCancel = useCallback(() => {
    onClose();
  }, [onClose]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        handleCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCancel]);

  const resolvedPreset = useMemo(
    () => resolveCustomThemeAsPreset(draft),
    [draft],
  );
  const contrastAudit = useMemo(
    () => auditThemeContrast(resolvedPreset.tokens),
    [resolvedPreset.tokens],
  );
  const overrideCount = Object.keys(draft.overrides).length;
  const trimmedName = draft.name.trim();

  const applyDraftUpdate = useCallback(
    (updater: (prev: CustomTheme) => CustomTheme) => {
      setDraft((prev) => updater(prev));
      setHexDrafts({});
    },
    [],
  );

  const handleAiCancel = useCallback(() => {
    aiRequestSeqRef.current += 1;
    setAiGenerating(false);
  }, []);

  const handleAiGenerate = useCallback(async () => {
    const trimmedPrompt = aiPrompt.trim();
    if (!trimmedPrompt || aiGenerating || !agentsLoaded || agents.length === 0) {
      return;
    }

    const requestSeq = ++aiRequestSeqRef.current;
    setAiGenerating(true);
    setAiError(null);
    setAiWarnings([]);

    try {
      const result = await generateCustomTheme({
        prompt: trimmedPrompt,
        mode: aiMode,
        basePresetId: draft.basePresetId,
        preferredPolarity: draft.polarity,
        agentConnectionId: selectedAgentId || null,
        currentName: draft.name.trim() || null,
        currentTokens: resolvedPreset.tokens,
        currentGlass: draft.glass ?? null,
      });

      if (!mountedRef.current || requestSeq !== aiRequestSeqRef.current) {
        return;
      }

      const nextPolarity: ThemePolarity =
        result.polarity === "light" ? "light" : "dark";
      const sanitizedOverrides = sanitizeTokenOverrides(result.tokens);
      const sanitizedGlass = sanitizeGlassSettings(result.glass);

      applyDraftUpdate((prev) => {
        const currentBase = getPresetById(prev.basePresetId);
        const nextBasePresetId: ThemePresetId =
          currentBase.polarity === nextPolarity
            ? prev.basePresetId
            : defaultPresetForPolarity(nextPolarity);
        return {
          ...prev,
          name: sanitizeCustomThemeName(
            result.name,
            prev.name.trim() || "AI Custom Theme",
          ),
          polarity: nextPolarity,
          basePresetId: nextBasePresetId,
          overrides: sanitizedOverrides,
          glass: sanitizedGlass ?? prev.glass,
        };
      });

      setAiWarnings(Array.isArray(result.warnings) ? result.warnings : []);
      setAiMode("refine");
      setAiPrompt("");
    } catch (err) {
      if (!mountedRef.current || requestSeq !== aiRequestSeqRef.current) {
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to generate theme. Please try again.";
      setAiError(message);
    } finally {
      if (mountedRef.current && requestSeq === aiRequestSeqRef.current) {
        setAiGenerating(false);
      }
    }
  }, [
    aiPrompt,
    aiMode,
    aiGenerating,
    agentsLoaded,
    agents.length,
    draft.basePresetId,
    draft.polarity,
    draft.name,
    draft.glass,
    selectedAgentId,
    resolvedPreset.tokens,
    applyDraftUpdate,
  ]);

  const handleBasePresetChange = (nextBaseId: ThemePresetId) => {
    const basePreset = getPresetById(nextBaseId);
    setDraft((prev) => ({
      ...prev,
      basePresetId: nextBaseId,
      polarity: basePreset.polarity,
    }));
    setHexDrafts({});
  };

  const handlePolarityChange = (polarity: ThemePolarity) => {
    setDraft((prev) => ({ ...prev, polarity }));
  };

  const handleTokenColorChange = (key: ThemeTokenKey, rawHex: string) => {
    const normalizedHex = rawHex.trim();
    setHexDrafts((prev) => ({ ...prev, [key]: normalizedHex }));
    if (isValidHexColor(normalizedHex)) {
      const hsl = hexToHsl(normalizedHex);
      if (hsl) {
        setDraft((prev) => ({
          ...prev,
          overrides: {
            ...prev.overrides,
            [key]: hsl,
          },
        }));
      }
    }
  };

  const handleTokenReset = (key: ThemeTokenKey) => {
    setDraft((prev) => {
      const nextOverrides = { ...prev.overrides };
      delete nextOverrides[key];
      return {
        ...prev,
        overrides: nextOverrides,
      };
    });
    setHexDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const activeGlass: ThemeGlassSettings = draft.glass ?? DEFAULT_GLASS_SETTINGS;
  const activeBgImage: ThemeBackgroundImage =
    draft.backgroundImage ?? DEFAULT_BACKGROUND_IMAGE;
  const hasBgAsset = Boolean(activeBgImage.assetId);

  const handleBackgroundFileSelect = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    const mime = file.type.toLowerCase();
    const allowedMimes = [
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "image/bmp",
    ];
    if (!allowedMimes.includes(mime)) {
      setBgError(
        "Please select a PNG, JPEG, WebP, GIF, or BMP image.",
      );
      return;
    }
    const maxBytes = 20 * 1024 * 1024;
    if (file.size > maxBytes) {
      setBgError("Background image must be 20 MB or smaller.");
      return;
    }

    setBgUploading(true);
    setBgError(null);
    try {
      const uploaded = await uploadAttachmentFile(file);
      if (!mountedRef.current) return;
      const assetId = uploaded.id?.trim();
      if (!assetId) {
        throw new Error("Background image upload did not return an asset ID.");
      }

      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const localObjectUrl = URL.createObjectURL(file);
        primeThemeBackgroundCache(assetId, localObjectUrl, true);
        setBgPreviewUrl(localObjectUrl);
      }

      setDraft((prev) => {
        const current = prev.backgroundImage ?? DEFAULT_BACKGROUND_IMAGE;
        return {
          ...prev,
          backgroundImage: sanitizeBackgroundImage({
            ...current,
            enabled: true,
            assetId,
            fileName: uploaded.name || file.name,
          }),
        };
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Failed to upload background image.";
      setBgError(message);
    } finally {
      if (mountedRef.current) {
        setBgUploading(false);
      }
    }
  };

  const handleToggleBgImage = () => {
    if (!hasBgAsset) return;
    setDraft((prev) => {
      if (!prev.backgroundImage?.assetId) return prev;
      return {
        ...prev,
        backgroundImage: {
          ...prev.backgroundImage,
          enabled: !prev.backgroundImage.enabled,
        },
      };
    });
  };

  const handleBgImageFieldChange = <
    K extends keyof Omit<ThemeBackgroundImage, "enabled" | "assetId" | "fileName">,
  >(
    field: K,
    value: ThemeBackgroundImage[K],
  ) => {
    setDraft((prev) => {
      if (!prev.backgroundImage?.assetId) return prev;
      return {
        ...prev,
        backgroundImage: sanitizeBackgroundImage({
          ...prev.backgroundImage,
          enabled: true,
          [field]: value,
        }),
      };
    });
  };

  const handleRemoveBgImage = () => {
    setBgError(null);
    setBgPreviewUrl(null);
    setDraft((prev) => ({
      ...prev,
      backgroundImage: undefined,
    }));
  };

  const handleToggleGlass = () => {
    setDraft((prev) => {
      const current = prev.glass ?? DEFAULT_GLASS_SETTINGS;
      return {
        ...prev,
        glass: {
          ...current,
          enabled: !current.enabled,
        },
      };
    });
  };

  const handleGlassFieldChange = <K extends keyof Omit<ThemeGlassSettings, "enabled">>(
    field: K,
    value: number,
  ) => {
    setDraft((prev) => {
      const current = prev.glass ?? { ...DEFAULT_GLASS_SETTINGS, enabled: true };
      return {
        ...prev,
        glass: sanitizeGlassSettings({
          ...current,
          enabled: true,
          [field]: value,
        }),
      };
    });
  };

  const handleResetToBase = () => {
    setDraft((prev) => ({
      ...prev,
      overrides: {},
      glass: undefined,
      backgroundImage: undefined,
    }));
    setBgPreviewUrl(null);
    setBgError(null);
    setHexDrafts({});
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedName) return;
    const now = new Date().toISOString();
    const sanitizedGlass = sanitizeGlassSettings(draft.glass);
    const sanitizedBg = sanitizeBackgroundImage(draft.backgroundImage);
    const finalTheme: CustomTheme = {
      ...draft,
      name: sanitizeCustomThemeName(trimmedName),
      overrides: sanitizeTokenOverrides(draft.overrides),
      glass: sanitizedGlass?.enabled ? sanitizedGlass : undefined,
      backgroundImage: sanitizedBg,
      updatedAt: now,
    };
    didSaveRef.current = true;
    onSave(finalTheme);
  };

  const dialogLabel =
    mode === "edit" ? "Edit Custom Theme" : "Create Custom Theme";

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={dialogLabel}
        className="w-full max-w-2xl max-h-[92dvh] sm:max-h-[90dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
      >
        {/* Sticky Header */}
        <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Palette className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold leading-tight truncate">
                {dialogLabel}
              </h2>
              <p className="text-xs text-muted-foreground truncate">
                Customize tokens with live preview. Changes only persist when
                you save.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close custom theme editor"
            onClick={handleCancel}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex flex-col flex-1 min-h-0"
        >
          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
            {renderTopSlot?.({ draft, onApplyDraft: applyDraftUpdate })}

            {/* AI Theme Generator Bar */}
            <section
              aria-label="Generate with AI"
              className="rounded-lg border border-border bg-muted/25 p-3 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                    <span className="text-xs font-semibold text-foreground">
                      AI Theme Designer
                    </span>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="AI theme mode"
                    className="inline-flex h-6 items-center gap-0.5 rounded-md border border-border bg-background/60 p-0.5"
                  >
                    {(
                      [
                        { id: "create", label: "New" },
                        { id: "refine", label: "Tweak current" },
                      ] as const
                    ).map((opt) => {
                      const selected = aiMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={aiGenerating}
                          onClick={() => setAiMode(opt.id)}
                          className={cn(
                            "h-full cursor-pointer rounded px-2 text-[11px] font-medium transition-colors disabled:opacity-50",
                            selected
                              ? "bg-primary/15 text-primary"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {agentsLoaded && agents.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor="custom-theme-ai-agent"
                      className="text-[11px] text-muted-foreground"
                    >
                      Agent
                    </label>
                    <SearchableConfigSelect
                      id="custom-theme-ai-agent"
                      ariaLabel="AI theme generator agent"
                      optionName="Agent"
                      choices={agentSelectChoices}
                      value={selectedAgentId}
                      disabled={aiGenerating}
                      alwaysShowSearch
                      variant="compact"
                      triggerClassName="w-[11rem]"
                      onChange={setSelectedAgentId}
                    />
                  </div>
                )}
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <Input
                  id="custom-theme-ai-prompt"
                  aria-label="AI theme prompt"
                  maxLength={500}
                  disabled={aiGenerating || (agentsLoaded && agents.length === 0)}
                  placeholder={
                    aiMode === "refine"
                      ? "e.g. make the accent warmer, softer borders, more glass blur..."
                      : "e.g. make it Matrix themed, Cyberpunk neon, Warm coffee..."
                  }
                  value={aiPrompt}
                  onChange={(e) => setAiPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAiGenerate();
                    }
                  }}
                  className="h-8 text-xs flex-1"
                />
                {aiGenerating ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label="Cancel AI theme generation"
                    onClick={handleAiCancel}
                    className="h-8 shrink-0"
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Cancel
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={
                      !aiPrompt.trim() || !agentsLoaded || agents.length === 0
                    }
                    onClick={() => void handleAiGenerate()}
                    className="h-8 shrink-0"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {aiMode === "refine" ? "Tweak" : "Generate"}
                  </Button>
                )}
              </div>

              {agentsLoaded && agents.length === 0 && (
                <p className="text-[11px] text-muted-foreground">
                  Add an agent in Settings → Agents to use AI theme generation.
                </p>
              )}

              {aiGenerating && (
                <p
                  role="status"
                  className="text-[11px] text-muted-foreground flex items-center gap-1.5"
                >
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                  Generating palette with AI… Your draft will update with a live
                  preview without auto-saving.
                </p>
              )}

              {aiError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span className="min-w-0 break-words">{aiError}</span>
                </div>
              )}

              {aiWarnings.length > 0 && !aiError && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-md border border-border bg-background/70 px-2.5 py-1.5 text-[11px] text-muted-foreground"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-primary" />
                  <div className="min-w-0 space-y-0.5">
                    {aiWarnings.map((warning, idx) => (
                      <p key={idx}>{warning}</p>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* Theme Metadata Row */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
              <div className="sm:col-span-5 space-y-1">
                <label
                  htmlFor="custom-theme-name"
                  className="text-xs font-medium text-muted-foreground block"
                >
                  Theme name
                </label>
                <Input
                  id="custom-theme-name"
                  autoFocus={mode === "create"}
                  aria-label="Theme name"
                  maxLength={MAX_CUSTOM_THEME_NAME_LEN}
                  className="h-8 text-xs"
                  placeholder="e.g. Matrix Terminal"
                  value={draft.name}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, name: e.target.value }))
                  }
                />
              </div>

              <div className="sm:col-span-4 space-y-1">
                <label
                  htmlFor="custom-theme-base"
                  className="text-xs font-medium text-muted-foreground block"
                >
                  Base template
                </label>
                <SearchableConfigSelect
                  id="custom-theme-base"
                  ariaLabel="Base template"
                  optionName="Base template"
                  choices={basePresetChoices}
                  value={draft.basePresetId}
                  alwaysShowSearch
                  variant="form"
                  triggerClassName="h-8 shadow-sm"
                  onChange={(val) =>
                    handleBasePresetChange(val as ThemePresetId)
                  }
                />
              </div>

              <div className="sm:col-span-3 space-y-1">
                <span className="text-xs font-medium text-muted-foreground block">
                  Polarity
                </span>
                <div
                  role="radiogroup"
                  aria-label="Custom theme polarity"
                  className="inline-flex h-8 w-full items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
                >
                  {(["dark", "light"] as const).map((polarity) => {
                    const selected = draft.polarity === polarity;
                    return (
                      <button
                        key={polarity}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => handlePolarityChange(polarity)}
                        className={cn(
                          "flex flex-1 h-full cursor-pointer items-center justify-center gap-1 rounded border text-xs font-medium transition-colors",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                        )}
                      >
                        {polarity === "dark" ? (
                          <Moon className="h-3 w-3 shrink-0" />
                        ) : (
                          <Sun className="h-3 w-3 shrink-0" />
                        )}
                        <span>{polarity === "dark" ? "Dark" : "Light"}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Live Mini Preview Strip */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Live preview
                </span>
                <span className="inline-flex items-center gap-1.5 text-[11px] text-primary font-medium">
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                  Live preview active
                </span>
              </div>
              <div
                aria-hidden="true"
                className="relative flex h-[68px] overflow-hidden rounded-md border border-border bg-background"
              >
                {activeBgImage.enabled && bgPreviewUrl && (
                  <div
                    className="pointer-events-none absolute inset-0 bg-no-repeat"
                    style={{
                      backgroundImage: `url("${bgPreviewUrl.replace(/["\\]/g, "\\$&")}")`,
                      backgroundSize:
                        activeBgImage.fit === "fill"
                          ? "100% 100%"
                          : activeBgImage.fit,
                      backgroundPosition: activeBgImage.position,
                      opacity: activeBgImage.opacity,
                      filter:
                        activeBgImage.blurPx > 0
                          ? `blur(${Math.min(activeBgImage.blurPx, 8)}px)`
                          : undefined,
                    }}
                  />
                )}
                <div className="relative z-10 flex w-16 shrink-0 flex-col gap-1.5 border-r border-border bg-card p-2">
                  <span className="h-1.5 w-full rounded-sm bg-muted-foreground/20" />
                  <span className="h-1.5 w-3/4 rounded-sm bg-muted-foreground/20" />
                  <span className="h-1.5 w-full rounded-sm border-l-2 border-primary bg-primary/15" />
                </div>
                <div className="relative z-10 flex min-w-0 flex-1 flex-col justify-center gap-1.5 p-2.5">
                  <span className="ml-auto h-2.5 w-2/3 rounded-md rounded-br-sm bg-secondary" />
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-1/2 rounded-sm bg-muted" />
                    <span className="h-2 w-10 rounded-sm border border-[hsl(var(--code-border))] bg-[hsl(var(--code-bg))]" />
                  </span>
                  <span className="h-4 w-16 rounded-full bg-primary" />
                </div>
              </div>
            </div>

            <ThemeContrastAuditPanel audit={contrastAudit} />

            {/* Background Image Controls */}
            <section
              aria-label="Background Image"
              className="space-y-2.5 border-t border-border/60 pt-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-xs font-semibold text-foreground">
                    Background Image
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    Upload a custom wallpaper stored on your backend and synced across desktop, web, and mobile.
                  </p>
                </div>
                {hasBgAsset && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={activeBgImage.enabled}
                    aria-label="Enable background image"
                    onClick={handleToggleBgImage}
                    className={cn(
                      "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      activeBgImage.enabled
                        ? "border-primary bg-primary"
                        : "border-border bg-muted",
                    )}
                  >
                    <span
                      className={cn(
                        "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                        activeBgImage.enabled ? "translate-x-4" : "translate-x-0.5",
                      )}
                    />
                  </button>
                )}
              </div>

              <input
                ref={bgFileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
                aria-label="Upload background image file"
                className="hidden"
                onChange={(e) => void handleBackgroundFileSelect(e)}
              />

              {hasBgAsset ? (
                <div className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-background/50 p-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-11 w-16 shrink-0 overflow-hidden rounded border border-border bg-muted flex items-center justify-center">
                      {bgPreviewUrl ? (
                        <img
                          src={bgPreviewUrl}
                          alt="Background wallpaper preview"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <ImageIcon className="h-4 w-4 text-muted-foreground" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground truncate">
                        {activeBgImage.fileName || "Uploaded wallpaper"}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {activeBgImage.enabled
                          ? "Active behind workspace"
                          : "Temporarily disabled"}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={bgUploading}
                      onClick={() => bgFileInputRef.current?.click()}
                      className="h-7 text-xs px-2.5"
                    >
                      {bgUploading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Upload className="h-3.5 w-3.5" />
                      )}
                      Replace
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="Remove background image"
                      title="Remove background image"
                      disabled={bgUploading}
                      onClick={handleRemoveBgImage}
                      className="h-7 w-7 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3 rounded-md border border-dashed border-border bg-muted/20 px-3 py-2.5">
                  <div className="flex items-center gap-2 min-w-0 text-xs text-muted-foreground">
                    <ImageIcon className="h-4 w-4 shrink-0" />
                    <span className="truncate">
                      PNG, JPEG, WebP, GIF, or BMP (up to 20 MB)
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={bgUploading}
                    onClick={() => bgFileInputRef.current?.click()}
                    className="h-7 text-xs shrink-0"
                  >
                    {bgUploading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" />
                    )}
                    {bgUploading ? "Uploading…" : "Upload image"}
                  </Button>
                </div>
              )}

              {bgError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span className="min-w-0 break-words">{bgError}</span>
                </div>
              )}

              {hasBgAsset && activeBgImage.enabled && (
                <div className="space-y-2.5 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-foreground">
                          Image opacity
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {Math.round(activeBgImage.opacity * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        aria-label="Background image opacity"
                        min={5}
                        max={100}
                        step={1}
                        value={Math.round(activeBgImage.opacity * 100)}
                        onChange={(e) =>
                          handleBgImageFieldChange(
                            "opacity",
                            Number(e.target.value) / 100,
                          )
                        }
                        className="w-full accent-primary cursor-pointer"
                      />
                    </label>

                    <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-foreground">
                          Image blur
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {activeBgImage.blurPx}px
                        </span>
                      </div>
                      <input
                        type="range"
                        aria-label="Background image blur"
                        min={0}
                        max={24}
                        step={1}
                        value={activeBgImage.blurPx}
                        onChange={(e) =>
                          handleBgImageFieldChange(
                            "blurPx",
                            Number(e.target.value),
                          )
                        }
                        className="w-full accent-primary cursor-pointer"
                      />
                    </label>

                    <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                      <span className="text-xs font-medium text-foreground">
                        Fit
                      </span>
                      <div
                        role="radiogroup"
                        aria-label="Background image fit"
                        className="inline-flex h-7 w-full items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
                      >
                        {(
                          [
                            { id: "cover", label: "Cover" },
                            { id: "contain", label: "Contain" },
                            { id: "fill", label: "Stretch" },
                          ] as const satisfies readonly {
                            id: BackgroundImageFit;
                            label: string;
                          }[]
                        ).map((opt) => {
                          const selected = activeBgImage.fit === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              onClick={() =>
                                handleBgImageFieldChange("fit", opt.id)
                              }
                              className={cn(
                                "flex flex-1 h-full cursor-pointer items-center justify-center rounded text-[11px] font-medium transition-colors",
                                selected
                                  ? "bg-primary/15 text-primary"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                      <span className="text-xs font-medium text-foreground">
                        Position
                      </span>
                      <div
                        role="radiogroup"
                        aria-label="Background image position"
                        className="inline-flex h-7 w-full items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
                      >
                        {(
                          [
                            { id: "center", label: "Center" },
                            { id: "top", label: "Top" },
                            { id: "bottom", label: "Bottom" },
                            { id: "left", label: "Left" },
                            { id: "right", label: "Right" },
                          ] as const satisfies readonly {
                            id: BackgroundImagePosition;
                            label: string;
                          }[]
                        ).map((opt) => {
                          const selected = activeBgImage.position === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              onClick={() =>
                                handleBgImageFieldChange("position", opt.id)
                              }
                              className={cn(
                                "flex flex-1 h-full cursor-pointer items-center justify-center rounded text-[11px] font-medium transition-colors",
                                selected
                                  ? "bg-primary/15 text-primary"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {!activeGlass.enabled && (
                    <p className="text-[11px] text-muted-foreground">
                      Tip: Enable Glassmorphism below to make sidebars and cards frosted translucent glass over your background image.
                    </p>
                  )}
                </div>
              )}
            </section>

            {/* Glassmorphism Controls */}
            <section
              aria-label="Glassmorphism"
              className="space-y-2.5 border-t border-border/60 pt-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-xs font-semibold text-foreground">
                    Glassmorphism
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    Translucent frosted panels, modals, borders, and ambient workspace glow.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeGlass.enabled}
                  aria-label="Enable glassmorphism"
                  onClick={handleToggleGlass}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    activeGlass.enabled
                      ? "border-primary bg-primary"
                      : "border-border bg-muted",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                      activeGlass.enabled ? "translate-x-4" : "translate-x-0.5",
                    )}
                  />
                </button>
              </div>

              {activeGlass.enabled && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                  <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">Panel opacity</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {Math.round(activeGlass.surfaceOpacity * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Panel opacity"
                      min={10}
                      max={100}
                      step={1}
                      value={Math.round(activeGlass.surfaceOpacity * 100)}
                      onChange={(e) =>
                        handleGlassFieldChange(
                          "surfaceOpacity",
                          Number(e.target.value) / 100,
                        )
                      }
                      className="w-full accent-primary cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">Modal &amp; popover opacity</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {Math.round(activeGlass.popoverOpacity * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Modal and popover opacity"
                      min={30}
                      max={100}
                      step={1}
                      value={Math.round(activeGlass.popoverOpacity * 100)}
                      onChange={(e) =>
                        handleGlassFieldChange(
                          "popoverOpacity",
                          Number(e.target.value) / 100,
                        )
                      }
                      className="w-full accent-primary cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">Backdrop blur</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {activeGlass.blurPx}px
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Backdrop blur"
                      min={0}
                      max={32}
                      step={1}
                      value={activeGlass.blurPx}
                      onChange={(e) =>
                        handleGlassFieldChange("blurPx", Number(e.target.value))
                      }
                      className="w-full accent-primary cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">Border opacity</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {Math.round(activeGlass.borderOpacity * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Border opacity"
                      min={5}
                      max={100}
                      step={1}
                      value={Math.round(activeGlass.borderOpacity * 100)}
                      onChange={(e) =>
                        handleGlassFieldChange(
                          "borderOpacity",
                          Number(e.target.value) / 100,
                        )
                      }
                      className="w-full accent-primary cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 rounded-md border border-border/70 bg-background/50 px-2.5 py-2 sm:col-span-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">Ambient workspace glow</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {Math.round(activeGlass.ambientGlow * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label="Ambient workspace glow"
                      min={0}
                      max={100}
                      step={1}
                      value={Math.round(activeGlass.ambientGlow * 100)}
                      onChange={(e) =>
                        handleGlassFieldChange(
                          "ambientGlow",
                          Number(e.target.value) / 100,
                        )
                      }
                      className="w-full accent-primary cursor-pointer"
                    />
                  </label>
                </div>
              )}
            </section>

            {/* Grouped Granular Token Controls (all 21 tokens) */}
            <div className="space-y-4 pt-1">
              {TOKEN_EDITOR_GROUPS.map((group) => (
                <section
                  key={group.id}
                  className="space-y-2.5 border-t border-border/60 pt-3"
                >
                  <div>
                    <h3 className="text-xs font-semibold text-foreground">
                      {group.title}
                    </h3>
                    <p className="text-[11px] text-muted-foreground">
                      {group.description}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {group.tokens.map(({ key, label }) => {
                      const resolvedHsl = resolvedPreset.tokens[key];
                      const resolvedHex = hslToHex(resolvedHsl) ?? "#000000";
                      const hexValue = hexDrafts[key] ?? resolvedHex;
                      const hexValid = isValidHexColor(hexValue);
                      const isOverridden = key in draft.overrides;

                      return (
                        <div
                          key={key}
                          className={cn(
                            "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5",
                            isOverridden
                              ? "border-primary/40 bg-primary/5"
                              : "border-border/70 bg-background/50",
                          )}
                        >
                          <div className="min-w-0">
                            <span className="block text-xs font-medium text-foreground truncate">
                              {label}
                            </span>
                            <span className="block font-mono text-[10px] text-muted-foreground truncate">
                              --{key}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <input
                              type="color"
                              aria-label={`${label} color picker`}
                              value={resolvedHex}
                              onChange={(e) =>
                                handleTokenColorChange(key, e.target.value)
                              }
                              className="h-7 w-8 shrink-0 cursor-pointer rounded border border-border bg-background p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            />
                            <Input
                              aria-label={`${label} hex`}
                              value={hexValue}
                              onChange={(e) =>
                                handleTokenColorChange(key, e.target.value)
                              }
                              placeholder="#000000"
                              spellCheck={false}
                              autoComplete="off"
                              className={cn(
                                "h-7 w-[5.5rem] font-mono text-xs px-2",
                                !hexValid &&
                                  "border-destructive focus-visible:ring-destructive",
                              )}
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`Reset ${label}`}
                              title={`Reset ${label} to base template`}
                              disabled={!isOverridden}
                              onClick={() => handleTokenReset(key)}
                              className={cn(
                                "h-7 w-7 shrink-0",
                                !isOverridden && "opacity-30",
                              )}
                            >
                              <RotateCcw className="h-3 w-3" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          </div>

          {/* Sticky Footer */}
          <div className="px-4 sm:px-5 py-3.5 border-t border-border bg-card/40 flex items-center justify-between gap-2 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={
                overrideCount === 0 && !activeGlass.enabled && !hasBgAsset
              }
              onClick={handleResetToBase}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset to base
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleCancel}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!trimmedName}>
                Save &amp; Apply
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
