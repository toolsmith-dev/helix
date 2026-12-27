import {
  type ComponentType,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Loader2,
  Monitor,
  Moon,
  Pencil,
  Plus,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  ACCENT_COLOR_PRESETS,
  clonePresetToCustomTheme,
  CORNER_RADIUS_IDS,
  CORNER_RADIUS_PRESETS,
  DARK_PRESET_IDS,
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE,
  defaultPresetForPolarity,
  duplicateCustomTheme,
  FONT_SIZE_SCALE_IDS,
  FONT_SIZE_SCALES,
  getPresetById,
  isDarkPresetId,
  isLightPresetId,
  isValidHexColor,
  isValidPresetId,
  LIGHT_PRESET_IDS,
  LIGHT_THEME_PRESETS,
  MAX_CUSTOM_THEMES,
  resolveActivePreset,
  resolveCustomThemeAsPreset,
  resolvePolarity,
  type AccentColorId,
  type AppearanceSettings,
  type CustomTheme,
  type CustomThemeId,
  type DarkThemePresetId,
  type ColorMode,
  type LightThemePresetId,
  type ThemePolarity,
  type ThemePreset,
  type ThemePresetId,
} from "../themes";
import { cn } from "../lib/utils";
import { isLocalBackend } from "../backend";
import {
  exportCustomThemes,
  exportSingleCustomTheme,
  importCustomThemes,
  previewCustomThemesImport,
} from "../api";
import CustomThemeEditorModal from "./CustomThemeEditorModal";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

interface AppearanceSettingsPanelProps {
  appearance: AppearanceSettings;
  customThemes?: CustomTheme[];
  systemPrefersDark: boolean;
  onUpdateAppearance: (patch: Partial<AppearanceSettings>) => void;
  onSaveCustomTheme?: (theme: CustomTheme) => void;
  onDeleteCustomTheme?: (id: CustomThemeId) => void;
}

interface SegmentOption<T extends string> {
  id: T;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  title?: string;
}

const COLOR_MODE_OPTIONS: SegmentOption<ColorMode>[] = [
  { id: "system", label: "System", icon: Monitor },
  { id: "dark", label: "Dark", icon: Moon },
  { id: "light", label: "Light", icon: Sun },
];

/** Roving-tabindex arrow navigation shared by every radiogroup in the panel. */
function navigateRadioGroup(
  event: KeyboardEvent,
  length: number,
  selectedIndex: number,
  onMove: (index: number) => void,
): void {
  let next = -1;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    next = (selectedIndex + 1) % length;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    next = (selectedIndex - 1 + length) % length;
  } else if (event.key === "Home") {
    next = 0;
  } else if (event.key === "End") {
    next = length - 1;
  }
  if (next < 0) return;
  event.preventDefault();
  onMove(next);
}

interface SegmentedRadiogroupProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: SegmentOption<T>[];
  onChange: (id: T) => void;
}

/**
 * Segmented radiogroup (Color mode / Font size / Corner radius). Every
 * segment keeps identical box metrics (same height, padding, 1px border) so
 * selecting one never shifts layout; selection is signalled by color plus
 * `aria-checked`.
 */
function SegmentedRadiogroup<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
}: SegmentedRadiogroupProps<T>) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.id === value),
  );

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={(event) =>
        navigateRadioGroup(event, options.length, selectedIndex, (index) => {
          onChange(options[index].id);
          buttonRefs.current[index]?.focus();
        })
      }
      className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
    >
      {options.map((option, index) => {
        const selected = option.id === value;
        const Icon = option.icon;
        return (
          <button
            key={option.id}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            title={option.title}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option.id)}
            className={cn(
              "flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded border px-2.5 text-xs font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-primary bg-primary/10 text-primary"
                : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {Icon ? (
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : null}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

interface ThemePresetRadiogroupProps {
  presets: ThemePreset[];
  selectedId: string;
  onSelect: (preset: ThemePreset) => void;
}

/**
 * Visual preset cards. Each card previews its OWN palette via inline styles
 * (independent of the currently active theme) and reserves the checkmark
 * badge slot with `invisible` so selection never shifts the label.
 */
function ThemePresetRadiogroup({
  presets,
  selectedId,
  onSelect,
}: ThemePresetRadiogroupProps) {
  const { t } = useTranslation("settings");
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    presets.findIndex((preset) => preset.id === selectedId),
  );

  return (
    <div
      role="radiogroup"
      aria-label={t("appearance.theme.presetAria")}
      onKeyDown={(event) =>
        navigateRadioGroup(event, presets.length, selectedIndex, (index) => {
          onSelect(presets[index]);
          buttonRefs.current[index]?.focus();
        })
      }
      className="grid grid-cols-2 gap-2 sm:grid-cols-3"
    >
      {presets.map((preset, index) => {
        const selected = preset.id === selectedId;
        return (
          <button
            key={preset.id}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={preset.label}
            title={preset.description}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(preset)}
            className={cn(
              "flex cursor-pointer flex-col gap-1.5 rounded-md border p-1.5 text-left transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                : "border-border hover:border-primary/40 hover:bg-accent/40",
            )}
          >
            <span
              aria-hidden="true"
              className="flex h-6 w-full items-center gap-1 rounded-sm border px-1.5"
              style={{
                background: `hsl(${preset.tokens.background})`,
                borderColor: `hsl(${preset.tokens.border})`,
              }}
            >
              <span
                className="h-3 w-8 rounded-sm"
                style={{ background: `hsl(${preset.tokens.card})` }}
              />
              <span
                className="ml-auto h-2.5 w-2.5 rounded-full"
                style={{ background: `hsl(${preset.tokens.primary})` }}
              />
            </span>
            <span className="flex w-full items-center gap-1">
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {preset.label}
              </span>
              <span
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground",
                  !selected && "invisible",
                )}
              >
                <Check className="h-2.5 w-2.5" aria-hidden="true" />
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

interface AccentSwatchRadiogroupProps {
  appearance: AppearanceSettings;
  customThemes: readonly CustomTheme[];
  systemPrefersDark: boolean;
  onSelect: (id: AccentColorId) => void;
}

function AccentSwatchRadiogroup({
  appearance,
  customThemes,
  systemPrefersDark,
  onSelect,
}: AccentSwatchRadiogroupProps) {
  const { t } = useTranslation("settings");
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    ACCENT_COLOR_PRESETS.findIndex(
      (accent) => accent.id === appearance.accentColor,
    ),
  );
  const nativePrimary = `hsl(${resolveActivePreset(appearance, systemPrefersDark, customThemes).tokens.primary})`;

  return (
    <div
      role="radiogroup"
      aria-label={t("appearance.accentColor.title")}
      onKeyDown={(event) =>
        navigateRadioGroup(
          event,
          ACCENT_COLOR_PRESETS.length,
          selectedIndex,
          (index) => {
            onSelect(ACCENT_COLOR_PRESETS[index].id);
            buttonRefs.current[index]?.focus();
          },
        )
      }
      className="flex flex-wrap items-center gap-2"
    >
      {ACCENT_COLOR_PRESETS.map((accent, index) => {
        const selected = accent.id === appearance.accentColor;
        const background =
          accent.id === "preset"
            ? nativePrimary
            : accent.id === "custom"
              ? "conic-gradient(from 210deg, #f43f5e, #f59e0b, #10b981, #06b6d4, #8b5cf6, #f43f5e)"
              : accent.swatch;
        return (
          <button
            key={accent.id}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={accent.label}
            title={accent.label}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(accent.id)}
            className={cn(
              "h-6 w-6 shrink-0 cursor-pointer rounded-full border border-border/60 transition-shadow",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              selected &&
                "ring-2 ring-primary ring-offset-2 ring-offset-background",
            )}
            style={{ background }}
          />
        );
      })}
    </div>
  );
}

/**
 * Settings → Appearance panel: color mode, theme presets, accent color, font
 * size, and corner radius. All changes flow through `onUpdateAppearance`;
 * the host (App) applies them to the document, so previews here rely on
 * live CSS variables and never duplicate theme state.
 */
export default function AppearanceSettingsPanel({
  appearance,
  customThemes = [],
  systemPrefersDark,
  onUpdateAppearance,
  onSaveCustomTheme,
  onDeleteCustomTheme,
}: AppearanceSettingsPanelProps) {
  const { t } = useTranslation("settings");
  const resolvedPolarity = resolvePolarity(appearance, systemPrefersDark);
  const [polarityChoice, setPolarityChoice] = useState<ThemePolarity | null>(
    null,
  );
  const [editorState, setEditorState] = useState<{
    mode: "create" | "edit";
    theme: CustomTheme;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<CustomThemeId | null>(
    null,
  );
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importPreview, setImportPreview] = useState<CustomTheme[]>([]);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [selectedImportIds, setSelectedImportIds] = useState<Set<string>>(
    new Set(),
  );
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [importMessage, setImportMessage] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  useEffect(() => {
    setPolarityChoice(null);
  }, [appearance.colorMode]);
  const visiblePolarity =
    appearance.colorMode === "system"
      ? (polarityChoice ?? resolvedPolarity)
      : resolvedPolarity;

  const visibleCustomThemes = customThemes.filter(
    (theme) => theme.polarity === visiblePolarity,
  );
  const otherPolarityCount = customThemes.length - visibleCustomThemes.length;
  const atCustomThemeLimit = customThemes.length >= MAX_CUSTOM_THEMES;

  const [hexDraft, setHexDraft] = useState(appearance.customAccentHex);
  useEffect(() => {
    setHexDraft(appearance.customAccentHex);
  }, [appearance.customAccentHex]);
  const hexValid = isValidHexColor(hexDraft);
  const colorInputValue = hexValid
    ? hexDraft
    : isValidHexColor(appearance.customAccentHex)
      ? appearance.customAccentHex
      : "#3b82f6";

  const applyCustomHex = (value: string) => {
    setHexDraft(value);
    if (isValidHexColor(value)) {
      onUpdateAppearance({ customAccentHex: value });
    }
  };

  const commitDarkPreset = (id: DarkThemePresetId) => {
    onUpdateAppearance(
      appearance.colorMode === "system"
        ? { colorMode: "dark", darkPreset: id }
        : { darkPreset: id },
    );
  };
  const commitLightPreset = (id: LightThemePresetId) => {
    onUpdateAppearance(
      appearance.colorMode === "system"
        ? { colorMode: "light", lightPreset: id }
        : { lightPreset: id },
    );
  };

  const handlePresetSelect = (preset: ThemePreset) => {
    if (isDarkPresetId(preset.id)) commitDarkPreset(preset.id);
    else if (isLightPresetId(preset.id)) commitLightPreset(preset.id);
  };

  const handleSelectCustomTheme = (theme: CustomTheme) => {
    if (theme.polarity === "dark") {
      onUpdateAppearance(
        appearance.colorMode === "system"
          ? { colorMode: "dark", darkPreset: theme.id, accentColor: "preset" }
          : { darkPreset: theme.id, accentColor: "preset" },
      );
    } else {
      onUpdateAppearance(
        appearance.colorMode === "system"
          ? { colorMode: "light", lightPreset: theme.id, accentColor: "preset" }
          : { lightPreset: theme.id, accentColor: "preset" },
      );
    }
  };

  const openCreateCustomTheme = () => {
    const activeSlotId =
      visiblePolarity === "dark"
        ? appearance.darkPreset
        : appearance.lightPreset;
    let baseId: ThemePresetId = defaultPresetForPolarity(visiblePolarity);
    if (isValidPresetId(activeSlotId)) {
      baseId = activeSlotId;
    } else {
      const existing = customThemes.find((t) => t.id === activeSlotId);
      if (existing && isValidPresetId(existing.basePresetId)) {
        baseId = existing.basePresetId;
      }
    }
    setConfirmDeleteId(null);
    setEditorState({
      mode: "create",
      theme: clonePresetToCustomTheme(baseId),
    });
  };

  const openEditCustomTheme = (theme: CustomTheme) => {
    setConfirmDeleteId(null);
    setEditorState({ mode: "edit", theme });
  };

  const openDuplicateCustomTheme = (theme: CustomTheme) => {
    setConfirmDeleteId(null);
    setEditorState({
      mode: "create",
      theme: duplicateCustomTheme(theme),
    });
  };

  const handleSaveEditorTheme = (saved: CustomTheme) => {
    onSaveCustomTheme?.(saved);
    const patch: Partial<AppearanceSettings> = {
      colorMode: saved.polarity,
      accentColor: "preset",
      ...(saved.polarity === "dark"
        ? { darkPreset: saved.id }
        : { lightPreset: saved.id }),
    };
    if (saved.polarity === "dark" && appearance.lightPreset === saved.id) {
      patch.lightPreset = DEFAULT_APPEARANCE.lightPreset;
    } else if (
      saved.polarity === "light" &&
      appearance.darkPreset === saved.id
    ) {
      patch.darkPreset = DEFAULT_APPEARANCE.darkPreset;
    }
    onUpdateAppearance(patch);
    setEditorState(null);
  };

  const handleDeleteClick = (theme: CustomTheme) => {
    const isActive =
      appearance.darkPreset === theme.id || appearance.lightPreset === theme.id;
    if (isActive) {
      setConfirmDeleteId((prev) => (prev === theme.id ? null : theme.id));
    } else {
      onDeleteCustomTheme?.(theme.id);
    }
  };

  const confirmDeleteTheme = (theme: CustomTheme) => {
    setConfirmDeleteId(null);
    onDeleteCustomTheme?.(theme.id);
  };

  const handleExportThemes = async () => {
    if (customThemes.length === 0) return;
    setExporting(true);
    setExportMessage(null);
    setExportError(null);
    try {
      const result = await exportCustomThemes();
      if ("savedPath" in result) {
        // Local/Tauri backend: file was saved to disk.
        setExportMessage(
          t("appearance.customThemes.exportedCountToPath", {
            count: customThemes.length,
            path: result.savedPath,
          }),
        );
      } else {
        // Remote/web backend: themes returned as array, trigger client-side Blob download.
        const themes = result as CustomTheme[];
        const payload = JSON.stringify(
          {
            version: 1,
            exported_at: new Date().toISOString(),
            themes,
          },
          null,
          2,
        );
        const blob = new Blob([payload], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "helix-custom-themes.json";
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setExportMessage(
          t("appearance.customThemes.exportedCountToPath", {
            count: themes.length,
            path: "helix-custom-themes.json",
          }),
        );
      }
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setExporting(false);
    }
  };

  const handleExportSingleTheme = async (theme: CustomTheme) => {
    setExporting(true);
    setExportMessage(null);
    setExportError(null);
    try {
      if (isLocalBackend()) {
        // Local/Tauri backend: write single-theme JSON to Downloads.
        const payload = JSON.stringify(
          {
            version: 1,
            exported_at: new Date().toISOString(),
            themes: [theme],
          },
          null,
          2,
        );
        const result = await exportSingleCustomTheme(theme.name, payload);
        setExportMessage(
          t("appearance.customThemes.exportedSingleToPath", {
            name: theme.name,
            path: result.savedPath,
          }),
        );
      } else {
        // Remote/web backend: client-side Blob download.
        const payload = JSON.stringify(
          {
            version: 1,
            exported_at: new Date().toISOString(),
            themes: [theme],
          },
          null,
          2,
        );
        const blob = new Blob([payload], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${theme.name.replace(/[^a-z0-9]/gi, "_")}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setExportMessage(
          t("appearance.customThemes.exportedSingle", { name: theme.name }),
        );
      }
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setExporting(false);
    }
  };

  const handleImportClick = () => {
    const input = document.getElementById(
      "import-themes-file",
    ) as HTMLInputElement | null;
    if (input) input.click();
  };

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    // Allow re-selecting the same file.
    input.value = "";
    if (!file) return;
    setImportDialogOpen(false);
    setSelectedImportIds(new Set());
    setImportPreview([]);
    setImportError(null);
    setImportMessage(null);

    try {
      const jsonText = await file.text();
      const preview = await previewCustomThemesImport({
        jsonText,
        fileName: file.name,
      });
      const themes = preview.themes;
      if (themes.length === 0) {
        setImportError(t("appearance.customThemes.noImportableThemes"));
        return;
      }
      // Pre-select all themes by default
      setImportPreview(themes);
      setSelectedImportIds(new Set(themes.map((t) => t.id)));
      setImportDialogOpen(true);
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const toggleImportSelection = (id: string) => {
    setSelectedImportIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleImportSelectAll = () => {
    setSelectedImportIds(
      selectedImportIds.size >= importPreview.length
        ? new Set()
        : new Set(importPreview.map((t) => t.id)),
    );
  };

  const handleConfirmImport = async () => {
    if (selectedImportIds.size === 0) {
      setImportDialogOpen(false);
      return;
    }
    setImportDialogOpen(false);
    setImporting(true);
    setImportMessage(null);
    setImportError(null);
    try {
      const toImport = importPreview.filter((t) => selectedImportIds.has(t.id));
      await importCustomThemes(toImport);
      setImportMessage(
        t("appearance.customThemes.importedCount", { count: toImport.length }),
      );
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setImporting(false);
      setImportPreview([]);
      setSelectedImportIds(new Set());
    }
  };

  return (
    <div className="space-y-3">
      <input
        id="import-themes-file"
        type="file"
        accept=".json"
        style={{ display: "none" }}
        onChange={handleFileSelect}
      />
      {/* 1. Header + live mini preview (paints live CSS variables) */}
      <div className="space-y-2.5">
        <div>
          <h3 className="text-sm font-semibold">{t("appearance.title")}</h3>
          <p className="text-xs text-muted-foreground">
            {t("appearance.subtitle")}
          </p>
        </div>
        <div
          aria-hidden="true"
          className="flex h-[68px] overflow-hidden rounded-md border border-border bg-background"
        >
          <div className="flex w-16 shrink-0 flex-col gap-1.5 border-r border-border bg-card p-2">
            <span className="h-1.5 w-full rounded-sm bg-muted-foreground/20" />
            <span className="h-1.5 w-3/4 rounded-sm bg-muted-foreground/20" />
            <span className="h-1.5 w-full rounded-sm border-l-2 border-primary bg-primary/15" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col justify-center gap-1.5 p-2.5">
            <span className="ml-auto h-2.5 w-2/3 rounded-md rounded-br-sm bg-secondary" />
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-1/2 rounded-sm bg-muted" />
              <span className="h-2 w-10 rounded-sm border border-[hsl(var(--code-border))] bg-[hsl(var(--code-bg))]" />
            </span>
            <span className="h-4 w-16 rounded-full bg-primary" />
          </div>
        </div>
      </div>

      {/* 2. Color mode */}
      <section
        data-setting-id="setting-appearance-color-mode"
        className="space-y-2 border-t border-border/60 pt-3"
      >
        <div>
          <p className="text-xs font-medium text-foreground">
            {t("appearance.colorMode.title")}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {t("appearance.colorMode.description")}
          </p>
        </div>
        <SegmentedRadiogroup
          ariaLabel={t("appearance.colorMode.title")}
          value={appearance.colorMode}
          options={COLOR_MODE_OPTIONS.map((opt) => ({
            ...opt,
            label: t(`appearance.colorMode.${opt.id}`),
          }))}
          onChange={(colorMode) => onUpdateAppearance({ colorMode })}
        />
        <div className="h-4">
          {appearance.colorMode === "system" && (
            <p className="text-[11px] text-muted-foreground">
              {t("appearance.colorMode.usingSystem", {
                polarity:
                  resolvedPolarity === "dark"
                    ? t("appearance.colorMode.dark")
                    : t("appearance.colorMode.light"),
              })}
            </p>
          )}
        </div>
      </section>

      {/* 3. Theme preset (progressive disclosure: active polarity only) */}
      <section
        data-setting-id="setting-appearance-theme-preset"
        className="space-y-2 border-t border-border/60 pt-3"
      >
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-foreground">
            {t("appearance.theme.title")}
          </p>
          {appearance.colorMode === "system" && (
            <PolarityPillSwitch
              value={visiblePolarity}
              onChange={setPolarityChoice}
            />
          )}
        </div>
        {visiblePolarity === "dark" ? (
          <ThemePresetRadiogroup
            presets={DARK_PRESET_IDS.map((id) => DARK_THEME_PRESETS[id])}
            selectedId={appearance.darkPreset}
            onSelect={handlePresetSelect}
          />
        ) : (
          <ThemePresetRadiogroup
            presets={LIGHT_PRESET_IDS.map((id) => LIGHT_THEME_PRESETS[id])}
            selectedId={appearance.lightPreset}
            onSelect={handlePresetSelect}
          />
        )}
      </section>

      {/* 3b. Custom themes (CRUD via dedicated createPortal modal) */}
      <section
        data-setting-id="setting-appearance-custom-themes"
        className="space-y-2 border-t border-border/60 pt-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <p className="text-xs font-medium text-foreground">
              {t("appearance.customThemes.title", {
                count: visibleCustomThemes.length,
              })}
            </p>
            {otherPolarityCount > 0 && (
              <span className="text-[11px] text-muted-foreground truncate">
                {t("appearance.customThemes.moreOtherPolarity", {
                  count: otherPolarityCount,
                  polarity:
                    visiblePolarity === "dark"
                      ? t("appearance.colorMode.light").toLowerCase()
                      : t("appearance.colorMode.dark").toLowerCase(),
                })}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {visibleCustomThemes.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={atCustomThemeLimit || exporting}
                onClick={openCreateCustomTheme}
                className="h-7 px-2.5 text-xs shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("appearance.customThemes.newTheme")}
              </Button>
            )}
            {customThemes.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleExportThemes}
                disabled={exporting}
                className="h-7 px-2.5 text-xs shrink-0"
              >
                {exporting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <>
                    <Download className="h-3.5 w-3.5" />
                    {t("appearance.customThemes.exportThemes")}
                  </>
                )}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleImportClick}
              disabled={importing}
              className="h-7 px-2.5 text-xs shrink-0"
            >
              {importing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  {t("appearance.customThemes.importThemes")}
                </>
              )}
            </Button>
          </div>
        </div>

        {exportMessage && (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2 text-xs text-emerald-700 dark:text-emerald-300">
            {exportMessage}
          </div>
        )}
        {exportError && (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive">
            {exportError}
          </div>
        )}
        {importMessage && (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2 text-xs text-emerald-700 dark:text-emerald-300">
            {importMessage}
          </div>
        )}
        {importError && (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive">
            {importError}
          </div>
        )}

        {visibleCustomThemes.length === 0 ? (
          <div className="rounded-md border border-dashed border-border/80 bg-muted/20 px-4 py-4 text-center space-y-2">
            <p className="text-xs text-muted-foreground">
              {t("appearance.customThemes.emptyHint")}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={atCustomThemeLimit}
              onClick={openCreateCustomTheme}
              className="h-7 px-2.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("appearance.customThemes.createCustomTheme")}
            </Button>
          </div>
        ) : (
          <div className="space-y-1.5">
            {visibleCustomThemes.map((theme) => {
              const resolved = resolveCustomThemeAsPreset(theme);
              const selected =
                visiblePolarity === "dark"
                  ? appearance.darkPreset === theme.id
                  : appearance.lightPreset === theme.id;
              const isConfirmingDelete = confirmDeleteId === theme.id;
              const fallbackLabel = getPresetById(
                defaultPresetForPolarity(theme.polarity),
              ).label;

              return (
                <div
                  key={theme.id}
                  className={cn(
                    "rounded-md border transition-colors",
                    selected
                      ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                      : "border-border/80 bg-background/50 hover:border-primary/40 hover:bg-accent/30",
                  )}
                >
                  <div className="flex items-center justify-between gap-2 p-2">
                    <button
                      type="button"
                      aria-pressed={selected}
                      aria-label={t("appearance.customThemes.selectAria", {
                        name: theme.name,
                      })}
                      onClick={() => handleSelectCustomTheme(theme)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-6 w-14 shrink-0 items-center gap-1 rounded-sm border px-1"
                        style={{
                          background: `hsl(${resolved.tokens.background})`,
                          borderColor: `hsl(${resolved.tokens.border})`,
                        }}
                      >
                        <span
                          className="h-3 w-5 rounded-sm"
                          style={{ background: `hsl(${resolved.tokens.card})` }}
                        />
                        <span
                          className="ml-auto h-2.5 w-2.5 rounded-full"
                          style={{
                            background: `hsl(${resolved.tokens.primary})`,
                          }}
                        />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {theme.name}
                          </span>
                          {selected && (
                            <span
                              aria-label={t("appearance.customThemes.activeAria")}
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
                            >
                              <Check className="h-2.5 w-2.5" aria-hidden="true" />
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {resolved.description}
                        </span>
                      </span>
                    </button>

                    <div className="flex items-center gap-0.5 shrink-0">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("appearance.customThemes.editAria", {
                          name: theme.name,
                        })}
                        title={t("appearance.customThemes.editAria", {
                          name: theme.name,
                        })}
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditCustomTheme(theme);
                        }}
                        className="h-7 w-7"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("appearance.customThemes.duplicateAria", {
                          name: theme.name,
                        })}
                        title={t("appearance.customThemes.duplicateAria", {
                          name: theme.name,
                        })}
                        disabled={atCustomThemeLimit}
                        onClick={(e) => {
                          e.stopPropagation();
                          openDuplicateCustomTheme(theme);
                        }}
                        className="h-7 w-7"
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("appearance.customThemes.exportAria", {
                          name: theme.name,
                        })}
                        title={t("appearance.customThemes.exportAria", {
                          name: theme.name,
                        })}
                        disabled={exporting}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleExportSingleTheme(theme);
                        }}
                        className="h-7 w-7"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("appearance.customThemes.deleteAria", {
                          name: theme.name,
                        })}
                        title={t("appearance.customThemes.deleteAria", {
                          name: theme.name,
                        })}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteClick(theme);
                        }}
                        className="h-7 w-7"
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>

                  {isConfirmingDelete && (
                    <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs">
                      <div className="flex items-start gap-1.5 text-destructive min-w-0">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>
                          {t("appearance.customThemes.confirmDeleteMessage", {
                            fallback: fallbackLabel,
                          })}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => confirmDeleteTheme(theme)}
                        >
                          {t("appearance.customThemes.confirmDelete")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {t("appearance.customThemes.cancel")}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Accent color */}
      <section
        data-setting-id="setting-appearance-accent-color"
        className="space-y-2 border-t border-border/60 pt-3"
      >
        <div>
          <p className="text-xs font-medium text-foreground">
            {t("appearance.accentColor.title")}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {t("appearance.accentColor.description")}
          </p>
        </div>
        <AccentSwatchRadiogroup
          appearance={appearance}
          customThemes={customThemes}
          systemPrefersDark={systemPrefersDark}
          onSelect={(accentColor) => onUpdateAppearance({ accentColor })}
        />
        {appearance.accentColor === "custom" && (
          <div className="space-y-1 pt-1">
            <div className="flex items-center gap-2">
              <input
                type="color"
                aria-label={t("appearance.accentColor.pickCustomAria")}
                value={colorInputValue}
                onChange={(event) => applyCustomHex(event.target.value)}
                className="h-8 w-10 shrink-0 cursor-pointer rounded-md border border-border bg-background p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <Input
                aria-label={t("appearance.accentColor.customHexAria")}
                value={hexDraft}
                onChange={(event) => applyCustomHex(event.target.value)}
                placeholder="#3b82f6"
                spellCheck={false}
                autoComplete="off"
                className="h-8 w-32 font-mono text-xs"
              />
            </div>
            <div className="h-4">
              {!hexValid && (
                <p className="text-[11px] text-destructive">
                  {t("appearance.accentColor.invalidHex")}
                </p>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 5. Interface scale & shape */}
      <section className="space-y-2.5 border-t border-border/60 pt-3">
        <div
          data-setting-id="setting-appearance-font-size"
          className="flex flex-col gap-1.5"
        >
          <p className="text-xs font-medium text-foreground">
            {t("appearance.fontSize.title")}
          </p>
          <SegmentedRadiogroup
            ariaLabel={t("appearance.fontSize.title")}
            value={appearance.fontSize}
            options={FONT_SIZE_SCALE_IDS.map((id) => ({
              id,
              label: t(`appearance.fontSize.${id}`),
              title: t("appearance.fontSize.tooltip", {
                size: FONT_SIZE_SCALES[id],
              }),
            }))}
            onChange={(fontSize) => onUpdateAppearance({ fontSize })}
          />
        </div>
        <div
          data-setting-id="setting-appearance-corner-radius"
          className="flex flex-col gap-1.5"
        >
          <p className="text-xs font-medium text-foreground">
            {t("appearance.cornerRadius.title")}
          </p>
          <SegmentedRadiogroup
            ariaLabel={t("appearance.cornerRadius.title")}
            value={appearance.cornerRadius}
            options={CORNER_RADIUS_IDS.map((id) => ({
              id,
              label: t(`appearance.cornerRadius.${id}`),
              title: t("appearance.cornerRadius.tooltip", {
                radius: CORNER_RADIUS_PRESETS[id],
              }),
            }))}
            onChange={(cornerRadius) => onUpdateAppearance({ cornerRadius })}
          />
        </div>
      </section>
      {editorState && (
        <CustomThemeEditorModal
          mode={editorState.mode}
          initialTheme={editorState.theme}
          committedAppearance={appearance}
          committedCustomThemes={customThemes}
          systemPrefersDark={systemPrefersDark}
          onSave={handleSaveEditorTheme}
          onClose={() => setEditorState(null)}
        />
      )}
      {importDialogOpen &&
        importPreview.length > 0 &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center"
            role="dialog"
            aria-modal="true"
            aria-label={t("appearance.customThemes.importModalTitle")}
            onKeyDown={(e) => {
              if (e.key === "Escape") setImportDialogOpen(false);
            }}
          >
            <div
              className="fixed inset-0 bg-black/40 backdrop-blur-sm"
              onClick={() => setImportDialogOpen(false)}
            />
            <div className="relative mx-4 w-full max-w-md rounded-lg border border-border bg-background p-6 shadow-xl">
              <div className="mb-4 flex items-center justify-between">
                <h3 className="text-sm font-semibold">
                  {t("appearance.customThemes.importModalTitle")}
                </h3>
                <button
                  type="button"
                  onClick={() => setImportDialogOpen(false)}
                  className="rounded-sm p-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="sr-only">{t("footer.close")}</span>
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
              <p className="mb-4 text-xs text-muted-foreground">
                {t("appearance.customThemes.importModalCount", {
                  selected: selectedImportIds.size,
                  total: importPreview.length,
                })}
              </p>
              <div className="mb-4">
                <button
                  type="button"
                  onClick={toggleImportSelectAll}
                  className="flex items-center gap-1.5 text-xs text-primary hover:underline"
                >
                  {selectedImportIds.size >= importPreview.length
                    ? t("appearance.customThemes.deselectAll")
                    : t("appearance.customThemes.selectAll")}
                </button>
              </div>
              <div className="mb-4 max-h-60 space-y-1.5 overflow-y-auto">
                {importPreview.map((theme) => {
                  const isSelected = selectedImportIds.has(theme.id);
                  const resolved = resolveCustomThemeAsPreset(theme);
                  return (
                    <div
                      key={theme.id}
                      role="button"
                      tabIndex={0}
                      className="flex cursor-pointer items-center gap-2 rounded-md border p-1.5 transition-colors hover:bg-accent/50"
                      onClick={() => toggleImportSelection(theme.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleImportSelection(theme.id);
                        }
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleImportSelection(theme.id)}
                        onClick={(e) => e.stopPropagation()}
                        className="h-4 w-4 shrink-0 text-primary"
                        aria-label={`Select ${theme.name}`}
                      />
                      <div className="flex h-6 w-14 shrink-0 items-center gap-1 rounded-sm border px-1">
                        <span
                          className="h-3 w-5 rounded-sm"
                          style={{ background: `hsl(${resolved.tokens.background})` }}
                        />
                        <span
                          className="h-1 w-full rounded-sm"
                          style={{ background: `hsl(${resolved.tokens.card})` }}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium">
                          {theme.name}
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground">
                          custom-{theme.id.slice(7, 11)} · {theme.polarity}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setImportDialogOpen(false)}
                  className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
                >
                  {t("appearance.customThemes.cancel")}
                </button>
                <button
                  type="button"
                  onClick={handleConfirmImport}
                  disabled={selectedImportIds.size === 0 || importing}
                  className="rounded-md bg-primary/10 px-3 py-1.5 text-xs text-primary hover:bg-primary/20 disabled:opacity-50"
                >
                  {importing
                    ? t("appearance.customThemes.importing")
                    : t("appearance.customThemes.importSelected")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

interface PolarityPillSwitchProps {
  value: ThemePolarity;
  onChange: (value: ThemePolarity) => void;
}

/** Dark/Light preset filter shown in System mode (keeps cards to 5–6). */
function PolarityPillSwitch({ value, onChange }: PolarityPillSwitchProps) {
  const { t } = useTranslation("settings");
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const options: ThemePolarity[] = ["dark", "light"];
  const selectedIndex = options.indexOf(value);

  return (
    <div
      role="radiogroup"
      aria-label={t("appearance.theme.polarityAria")}
      onKeyDown={(event) =>
        navigateRadioGroup(event, options.length, selectedIndex, (index) => {
          onChange(options[index]);
          buttonRefs.current[index]?.focus();
        })
      }
      className="inline-flex items-center gap-0.5 rounded-full border border-border bg-muted/40 p-0.5"
    >
      {options.map((polarity, index) => {
        const selected = polarity === value;
        return (
          <button
            key={polarity}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(polarity)}
            className={cn(
              "h-6 cursor-pointer rounded-full border px-2.5 text-[11px] font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-primary bg-primary/10 text-primary"
                : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {polarity === "dark"
              ? t("appearance.theme.darkTheme")
              : t("appearance.theme.lightTheme")}
          </button>
        );
      })}
    </div>
  );
}