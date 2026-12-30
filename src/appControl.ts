import type { LayoutMode } from "./components/TitleBar";
import type { SettingsTab } from "./components/SettingsModal";
import type { AppSettings } from "./settings";
import type {
  AppControlErrorCode,
  AppControlRequestEvent,
  Project,
  Session,
} from "./types";
import {
  ACCENT_COLOR_IDS,
  ALL_PRESET_IDS,
  CORNER_RADIUS_IDS,
  FONT_SIZE_SCALE_IDS,
  isCustomThemeId,
  isDarkPresetId,
  resolvePolarity,
  type AccentColorId,
  type AppearanceSettings,
  type CornerRadiusPreset,
  type CustomTheme,
  type FontSizeScale,
  type LightThemePresetId,
  type ThemePresetId,
} from "./themes";

export const APP_CONTROL_REQUEST_EVENT = "app-control-request";
export const APP_CONTROL_CHANGED_EVENT = "app-control-changed";

export type OpenableSidePanelTab =
  | "files"
  | "changes"
  | "browser"
  | "terminal"
  | "screen"
  | "console"
  | "log"
  | "captain-log"
  | "subagents";

export type SidePanelTab = OpenableSidePanelTab | "launcher";

export type TeamworkDrawerTab = "board" | "workers" | "feed";
export type TeamworkCanvasTab = "chat" | "dag";

export type AppModalName =
  | "settings"
  | "command_palette"
  | "memory"
  | "usage_report"
  | "mcp_servers"
  | "create_project"
  | "backends"
  | "none";

export interface SessionSidePanelSnapshot {
  sessionId: string;
  open: boolean;
  activeTab: SidePanelTab;
  openTabs: OpenableSidePanelTab[];
  width: number;
}

export interface SetSidePanelParams {
  open?: boolean;
  toggle?: boolean;
  tab?: SidePanelTab;
  closeTab?: OpenableSidePanelTab;
  width?: number;
}

export interface OpenFileParams {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface OpenDiffParams {
  path?: string;
}

export interface SetTeamworkViewParams {
  drawerOpen?: boolean;
  drawerTab?: TeamworkDrawerTab;
  canvasTab?: TeamworkCanvasTab;
}

export interface SessionControlHandle {
  getSidePanelState: () => SessionSidePanelSnapshot;
  setSidePanel: (params: SetSidePanelParams) => SessionSidePanelSnapshot;
  openFile: (params: OpenFileParams) =>
    | Promise<{
        sessionId: string;
        path: string;
        startLine?: number;
        endLine?: number;
      }>
    | {
        sessionId: string;
        path: string;
        startLine?: number;
        endLine?: number;
      };
  openDiff: (params: OpenDiffParams) => {
    sessionId: string;
    path?: string;
  };
  setTeamworkView: (params: SetTeamworkViewParams) => {
    sessionId: string;
    drawerOpen: boolean;
    drawerTab: TeamworkDrawerTab;
    canvasTab: TeamworkCanvasTab;
  };
}

export class SessionControlRegistry {
  private readonly handles = new Map<string, SessionControlHandle>();

  register(sessionId: string, handle: SessionControlHandle): () => void {
    this.handles.set(sessionId, handle);
    return () => {
      if (this.handles.get(sessionId) === handle) {
        this.handles.delete(sessionId);
      }
    };
  }

  get(sessionId: string): SessionControlHandle | undefined {
    return this.handles.get(sessionId);
  }

  listIds(): string[] {
    return Array.from(this.handles.keys());
  }
}

export interface AppShellControlContext {
  getDarkMode: () => boolean;
  getAppearance: () => AppearanceSettings;
  getCustomThemes?: () => CustomTheme[];
  reloadCustomThemes?: () => Promise<CustomTheme[]>;
  getSidebarOpen: () => boolean;
  getSidebarWidth: () => number;
  getLayoutMode: () => LayoutMode;
  getSplitColRatio: () => number;
  getSplitRowRatio: () => number;
  getActiveModal: () => AppModalName;
  getSelectedProjectId: () => string | null;
  getFocusedSessionId: () => string | null;
  getOpenSessions: () => Session[];
  getAllSessions: () => Session[];
  getProjects: () => Project[];
  getSettings: () => AppSettings;
  getSessionHandle: (sessionId: string) => SessionControlHandle | undefined;

  setDarkMode: (dark: boolean) => void;
  setAppearance: (patch: Partial<AppearanceSettings>) => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setLayoutMode: (mode: LayoutMode) => void;
  setSplitColRatio: (ratio: number) => void;
  setSplitRowRatio: (ratio: number) => void;
  openModal: (modal: AppModalName, settingsTab?: SettingsTab) => void;
  updateSettings: (patch: Partial<AppSettings>) => AppSettings;
  resetSettings: (patch?: Partial<AppSettings>) => AppSettings;
  focusSession: (session: Session) => void;
  tileSession: (session: Session) => void;
  closeSession: (sessionId: string) => void;
  selectProject: (projectId: string) => void;
  createQuickChat: (title?: string) => Promise<Session>;
  createProjectSession: (projectId: string, title?: string) => Promise<Session>;
  renameSession: (sessionId: string, title: string) => Promise<Session>;
}

export class AppControlActionError extends Error {
  readonly code: AppControlErrorCode;

  constructor(code: AppControlErrorCode, message: string) {
    super(message);
    this.name = "AppControlActionError";
    this.code = code;
  }
}

export interface AppControlDispatchResult {
  ok: boolean;
  result: unknown | null;
  errorCode: AppControlErrorCode | null;
  errorMessage: string | null;
}

export type AppControlRespondFn = (
  requestId: string,
  ok: boolean,
  result?: unknown,
  errorCode?: string | null,
  errorMessage?: string | null,
) => Promise<void>;

export type AppControlActionHandler = (
  params: Record<string, unknown>,
  ctx: AppShellControlContext,
  request: AppControlRequestEvent,
) => unknown | Promise<unknown>;

const VALID_THEMES = new Set(["light", "dark", "system", "toggle"]);
const VALID_LAYOUT_MODES = new Set<LayoutMode>(["single", "split", "grid"]);
const VALID_OPENABLE_TABS = new Set<OpenableSidePanelTab>([
  "files",
  "changes",
  "browser",
  "terminal",
  "screen",
  "console",
  "log",
  "captain-log",
  "subagents",
]);
const VALID_SIDE_PANEL_TABS = new Set<SidePanelTab>([
  "launcher",
  ...VALID_OPENABLE_TABS,
]);
const VALID_DRAWER_TABS = new Set<TeamworkDrawerTab>([
  "board",
  "workers",
  "feed",
]);
const VALID_CANVAS_TABS = new Set<TeamworkCanvasTab>(["chat", "dag"]);
const VALID_NAVIGATE_ACTIONS = new Set([
  "focus_session",
  "tile_session",
  "close_session",
  "select_project",
  "new_quick_chat",
  "new_project_session",
  "rename_session",
]);
const VALID_MODALS = new Set<AppModalName>([
  "settings",
  "command_palette",
  "memory",
  "usage_report",
  "mcp_servers",
  "create_project",
  "backends",
  "none",
]);
const VALID_SETTINGS_TABS = new Set<SettingsTab>([
  "chat",
  "agents",
  "secrets",
  "memory",
  "browser",
  "appearance",
  "navigation",
  "shortcuts",
  "about",
]);
type BooleanSettingKey = {
  [K in keyof AppSettings]: AppSettings[K] extends boolean ? K : never;
}[keyof AppSettings];

const ALLOWED_SETTING_KEYS: ReadonlyArray<BooleanSettingKey> = [
  "showThinking",
  "showToolCalls",
  "showFileDiffs",
  "expandFileDiffsByDefault",
  "autoScrollChat",
  "compactMessages",
  "autoOpenBrowserPanel",
  "rememberOpenSessions",
];
const ALLOWED_SETTING_KEY_SET = new Set<string>(ALLOWED_SETTING_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalBoolean(
  params: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${key}' must be a boolean.`,
    );
  }
  return val;
}

function optionalNonEmptyString(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = params[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${key}' must be a non-empty string.`,
    );
  }
  return val.trim();
}

function optionalIntRange(
  params: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${key}' must be an integer between ${min} and ${max}.`,
    );
  }
  return val;
}

function optionalNumberRange(
  params: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const val = params[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${key}' must be a number between ${min} and ${max}.`,
    );
  }
  return val;
}

export function validateSafeWorkspacePath(raw: unknown, fieldName = "path"): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${fieldName}' must be a non-empty string.`,
    );
  }
  const path = raw.trim();
  if (/[\0-\x1f\x7f]/.test(path)) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${fieldName}' contains disallowed control characters.`,
    );
  }
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${fieldName}' must not be a UNC or network path.`,
    );
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(path)) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${fieldName}' must be a workspace file path, not a URI.`,
    );
  }
  const segments = path.split(/[\\/]+/);
  if (segments.some((seg) => seg === "..")) {
    throw new AppControlActionError(
      "INVALID_PARAMS",
      `Parameter '${fieldName}' must not contain parent directory traversal ('..').`,
    );
  }
  return path;
}

function resolveTargetSessionHandle(
  params: Record<string, unknown>,
  request: AppControlRequestEvent,
  ctx: AppShellControlContext,
): { sessionId: string; handle: SessionControlHandle } {
  const explicitId = optionalNonEmptyString(params, "sessionId");
  const candidateId =
    explicitId ??
    (request.sessionId && request.sessionId.trim().length > 0
      ? request.sessionId.trim()
      : null) ??
    ctx.getFocusedSessionId();

  if (!candidateId) {
    throw new AppControlActionError(
      "NOT_FOUND",
      "No active or target session is currently open.",
    );
  }

  const handle = ctx.getSessionHandle(candidateId);
  if (!handle) {
    throw new AppControlActionError(
      "NOT_FOUND",
      `Session '${candidateId}' is not currently open in the shell.`,
    );
  }

  return { sessionId: candidateId, handle };
}

function findSessionById(ctx: AppShellControlContext, sessionId: string): Session | undefined {
  return (
    ctx.getOpenSessions().find((s) => s.id === sessionId) ??
    ctx.getAllSessions().find((s) => s.id === sessionId)
  );
}


export class AppControlDispatcher {
  private readonly handlers = new Map<string, AppControlActionHandler>();

  register(action: string, handler: AppControlActionHandler): this {
    this.handlers.set(action, handler);
    return this;
  }

  has(action: string): boolean {
    return this.handlers.has(action);
  }

  listActions(): string[] {
    return Array.from(this.handlers.keys());
  }

  async execute(
    request: AppControlRequestEvent,
    ctx: AppShellControlContext,
  ): Promise<AppControlDispatchResult> {
    if (!request || typeof request.action !== "string" || !request.action.trim()) {
      return {
        ok: false,
        result: null,
        errorCode: "INVALID_PARAMS",
        errorMessage: "App control request is missing a valid action name.",
      };
    }

    const handler = this.handlers.get(request.action);
    if (!handler) {
      return {
        ok: false,
        result: null,
        errorCode: "UNKNOWN_TOOL",
        errorMessage: `Unknown app control action: ${request.action}`,
      };
    }

    const params = request.params === undefined || request.params === null
      ? {}
      : request.params;
    if (!isPlainObject(params)) {
      return {
        ok: false,
        result: null,
        errorCode: "INVALID_PARAMS",
        errorMessage: "App control request params must be a JSON object.",
      };
    }

    try {
      const data = await handler(params, ctx, request);
      return {
        ok: true,
        result: data ?? {},
        errorCode: null,
        errorMessage: null,
      };
    } catch (err) {
      if (err instanceof AppControlActionError) {
        return {
          ok: false,
          result: null,
          errorCode: err.code,
          errorMessage: err.message,
        };
      }
      return {
        ok: false,
        result: null,
        errorCode: "ACTION_FAILED",
        errorMessage:
          err instanceof Error ? err.message : String(err || "Action failed."),
      };
    }
  }

  async handleEvent(
    request: AppControlRequestEvent,
    ctx: AppShellControlContext,
    respond: AppControlRespondFn,
  ): Promise<AppControlDispatchResult> {
    const outcome = await this.execute(request, ctx);
    if (request?.requestId) {
      try {
        await respond(
          request.requestId,
          outcome.ok,
          outcome.result,
          outcome.errorCode,
          outcome.errorMessage,
        );
      } catch {
        // Ignore transport errors when replying so shell never crashes
      }
    }
    return outcome;
  }
}

export function createDefaultAppControlDispatcher(): AppControlDispatcher {
  const dispatcher = new AppControlDispatcher();

  dispatcher.register("app_get_state", (_params, ctx, request) => {
    const focusedSessionId = ctx.getFocusedSessionId();
    const sidePanelTargetId =
      (request.sessionId && ctx.getSessionHandle(request.sessionId)
        ? request.sessionId
        : null) ?? focusedSessionId;
    const sidePanel = sidePanelTargetId
      ? ctx.getSessionHandle(sidePanelTargetId)?.getSidePanelState() ?? null
      : null;

    return {
      theme: ctx.getDarkMode() ? "dark" : "light",
      appearance: ctx.getAppearance(),
      sidebarOpen: ctx.getSidebarOpen(),
      sidebarWidth: ctx.getSidebarWidth(),
      layoutMode: ctx.getLayoutMode(),
      splitColRatio: ctx.getSplitColRatio(),
      splitRowRatio: ctx.getSplitRowRatio(),
      activeModal: ctx.getActiveModal(),
      selectedProjectId: ctx.getSelectedProjectId(),
      focusedSessionId,
      openSessions: ctx.getOpenSessions().map((s) => ({
        id: s.id,
        title: s.title,
        projectId: s.project_id,
      })),
      projects: ctx.getProjects().map((p) => ({
        id: p.id,
        name: p.name,
        workingDir: p.working_dir,
      })),
      sidePanel,
    };
  });

  dispatcher.register("app_set_theme", async (params, ctx) => {
    const hasCustomThemeId = params.customThemeId !== undefined;
    const requested = params.theme;

    if (requested !== undefined) {
      if (typeof requested !== "string" || !VALID_THEMES.has(requested)) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'theme' must be one of: 'light', 'dark', 'system', 'toggle'.",
        );
      }
    } else if (!hasCustomThemeId) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "Parameter 'theme' must be one of: 'light', 'dark', 'system', 'toggle'.",
      );
    }

    const patch: Partial<AppearanceSettings> = {};
    if (requested === "dark") {
      patch.colorMode = "dark";
    } else if (requested === "light") {
      patch.colorMode = "light";
    } else if (requested === "system") {
      patch.colorMode = "system";
    } else if (requested === "toggle") {
      patch.colorMode = ctx.getDarkMode() ? "light" : "dark";
    }

    if (params.preset !== undefined) {
      if (
        typeof params.preset !== "string" ||
        !ALL_PRESET_IDS.includes(params.preset as ThemePresetId)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Parameter 'preset' must be one of: ${ALL_PRESET_IDS.join(", ")}.`,
        );
      }
      if (isDarkPresetId(params.preset)) {
        patch.darkPreset = params.preset;
        patch.colorMode = "dark";
      } else {
        patch.lightPreset = params.preset as LightThemePresetId;
        patch.colorMode = "light";
      }
    }

    let appliedCustomTheme: CustomTheme | null = null;
    if (hasCustomThemeId) {
      if (
        typeof params.customThemeId !== "string" ||
        !isCustomThemeId(params.customThemeId)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'customThemeId' must be a valid custom theme ID (e.g., 'custom-...').",
        );
      }
      const targetId = params.customThemeId;
      let themes = ctx.getCustomThemes?.() ?? [];
      appliedCustomTheme = themes.find((t) => t.id === targetId) ?? null;
      if (!appliedCustomTheme && ctx.reloadCustomThemes) {
        themes = await ctx.reloadCustomThemes();
        appliedCustomTheme = themes.find((t) => t.id === targetId) ?? null;
      }
      if (!appliedCustomTheme) {
        throw new AppControlActionError(
          "NOT_FOUND",
          `Custom theme '${targetId}' was not found.`,
        );
      }
      if (appliedCustomTheme.polarity === "dark") {
        patch.darkPreset = appliedCustomTheme.id;
        patch.colorMode = "dark";
      } else {
        patch.lightPreset = appliedCustomTheme.id;
        patch.colorMode = "light";
      }
    }

    if (params.accentColor !== undefined) {
      if (
        typeof params.accentColor !== "string" ||
        !ACCENT_COLOR_IDS.includes(params.accentColor as AccentColorId)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Parameter 'accentColor' must be one of: ${ACCENT_COLOR_IDS.join(", ")}.`,
        );
      }
      patch.accentColor = params.accentColor as AccentColorId;
    }

    if (params.fontSize !== undefined) {
      if (
        typeof params.fontSize !== "string" ||
        !FONT_SIZE_SCALE_IDS.includes(params.fontSize as FontSizeScale)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Parameter 'fontSize' must be one of: ${FONT_SIZE_SCALE_IDS.join(", ")}.`,
        );
      }
      patch.fontSize = params.fontSize as FontSizeScale;
    }

    if (params.cornerRadius !== undefined) {
      if (
        typeof params.cornerRadius !== "string" ||
        !CORNER_RADIUS_IDS.includes(params.cornerRadius as CornerRadiusPreset)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Parameter 'cornerRadius' must be one of: ${CORNER_RADIUS_IDS.join(", ")}.`,
        );
      }
      patch.cornerRadius = params.cornerRadius as CornerRadiusPreset;
    }

    ctx.setAppearance(patch);
    const next: AppearanceSettings = { ...ctx.getAppearance(), ...patch };
    return appliedCustomTheme
      ? {
          theme: resolvePolarity(next),
          requested: requested ?? appliedCustomTheme.polarity,
          colorMode: next.colorMode,
          customThemeId: appliedCustomTheme.id,
        }
      : {
          theme: resolvePolarity(next),
          requested,
          colorMode: next.colorMode,
        };
  });

  dispatcher.register("app_set_sidebar", (params, ctx) => {
    const open = optionalBoolean(params, "open");
    const toggle = optionalBoolean(params, "toggle");
    const width = optionalIntRange(params, "width", 200, 480);

    if (open === undefined && toggle === undefined && width === undefined) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "At least one of 'open', 'toggle', or 'width' must be provided.",
      );
    }

    let nextOpen = ctx.getSidebarOpen();
    if (open !== undefined) {
      nextOpen = open;
      ctx.setSidebarOpen(nextOpen);
    } else if (toggle === true) {
      nextOpen = !nextOpen;
      ctx.setSidebarOpen(nextOpen);
    }

    let nextWidth = ctx.getSidebarWidth();
    if (width !== undefined) {
      nextWidth = width;
      ctx.setSidebarWidth(nextWidth);
    }

    return {
      open: nextOpen,
      width: nextWidth,
    };
  });

  dispatcher.register("app_set_layout", (params, ctx) => {
    const layoutModeRaw = params.layoutMode;
    let layoutMode: LayoutMode | undefined;
    if (layoutModeRaw !== undefined) {
      if (
        typeof layoutModeRaw !== "string" ||
        !VALID_LAYOUT_MODES.has(layoutModeRaw as LayoutMode)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'layoutMode' must be one of: 'single', 'split', 'grid'.",
        );
      }
      layoutMode = layoutModeRaw as LayoutMode;
    }

    const splitColRatio = optionalNumberRange(params, "splitColRatio", 20, 80);
    const splitRowRatio = optionalNumberRange(params, "splitRowRatio", 20, 80);

    if (
      layoutMode === undefined &&
      splitColRatio === undefined &&
      splitRowRatio === undefined
    ) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "At least one of 'layoutMode', 'splitColRatio', or 'splitRowRatio' must be provided.",
      );
    }

    const nextLayoutMode = layoutMode ?? ctx.getLayoutMode();
    const nextSplitColRatio = splitColRatio ?? ctx.getSplitColRatio();
    const nextSplitRowRatio = splitRowRatio ?? ctx.getSplitRowRatio();

    if (layoutMode !== undefined) ctx.setLayoutMode(layoutMode);
    if (splitColRatio !== undefined) ctx.setSplitColRatio(splitColRatio);
    if (splitRowRatio !== undefined) ctx.setSplitRowRatio(splitRowRatio);

    return {
      layoutMode: nextLayoutMode,
      splitColRatio: nextSplitColRatio,
      splitRowRatio: nextSplitRowRatio,
    };
  });

  dispatcher.register("app_set_side_panel", (params, ctx, request) => {
    const open = optionalBoolean(params, "open");
    const toggle = optionalBoolean(params, "toggle");
    const width = optionalIntRange(params, "width", 300, 960);

    let tab: SidePanelTab | undefined;
    if (params.tab !== undefined) {
      if (
        typeof params.tab !== "string" ||
        !VALID_SIDE_PANEL_TABS.has(params.tab as SidePanelTab)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'tab' must be a valid side panel tab.",
        );
      }
      tab = params.tab as SidePanelTab;
    }

    let closeTab: OpenableSidePanelTab | undefined;
    if (params.closeTab !== undefined) {
      if (
        typeof params.closeTab !== "string" ||
        !VALID_OPENABLE_TABS.has(params.closeTab as OpenableSidePanelTab)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'closeTab' must be a valid closeable side panel tab.",
        );
      }
      closeTab = params.closeTab as OpenableSidePanelTab;
    }

    if (
      open === undefined &&
      toggle === undefined &&
      tab === undefined &&
      closeTab === undefined &&
      width === undefined
    ) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "At least one of 'open', 'toggle', 'tab', 'closeTab', or 'width' must be provided.",
      );
    }

    const { handle } = resolveTargetSessionHandle(params, request, ctx);
    return handle.setSidePanel({ open, toggle, tab, closeTab, width });
  });

  dispatcher.register("app_open_file", async (params, ctx, request) => {
    const path = validateSafeWorkspacePath(params.path, "path");
    const startLine = optionalIntRange(
      params,
      "startLine",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    const endLine = optionalIntRange(
      params,
      "endLine",
      1,
      Number.MAX_SAFE_INTEGER,
    );

    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "Parameter 'endLine' must be greater than or equal to 'startLine'.",
      );
    }

    const { handle } = resolveTargetSessionHandle(params, request, ctx);
    return await handle.openFile({ path, startLine, endLine });
  });

  dispatcher.register("app_open_diff", (params, ctx, request) => {
    const path =
      params.path !== undefined && params.path !== null
        ? validateSafeWorkspacePath(params.path, "path")
        : undefined;
    const { handle } = resolveTargetSessionHandle(params, request, ctx);
    return handle.openDiff({ path });
  });

  dispatcher.register("app_set_teamwork_view", (params, ctx, request) => {
    const drawerOpen = optionalBoolean(params, "drawerOpen");

    let drawerTab: TeamworkDrawerTab | undefined;
    if (params.drawerTab !== undefined) {
      if (
        typeof params.drawerTab !== "string" ||
        !VALID_DRAWER_TABS.has(params.drawerTab as TeamworkDrawerTab)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'drawerTab' must be one of: 'board', 'workers', 'feed'.",
        );
      }
      drawerTab = params.drawerTab as TeamworkDrawerTab;
    }

    let canvasTab: TeamworkCanvasTab | undefined;
    if (params.canvasTab !== undefined) {
      if (
        typeof params.canvasTab !== "string" ||
        !VALID_CANVAS_TABS.has(params.canvasTab as TeamworkCanvasTab)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'canvasTab' must be one of: 'chat', 'dag'.",
        );
      }
      canvasTab = params.canvasTab as TeamworkCanvasTab;
    }

    if (
      drawerOpen === undefined &&
      drawerTab === undefined &&
      canvasTab === undefined
    ) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "At least one of 'drawerOpen', 'drawerTab', or 'canvasTab' must be provided.",
      );
    }

    const { handle } = resolveTargetSessionHandle(params, request, ctx);
    return handle.setTeamworkView({ drawerOpen, drawerTab, canvasTab });
  });

  dispatcher.register("app_navigate", async (params, ctx, request) => {
    const action = params.action;
    if (typeof action !== "string" || !VALID_NAVIGATE_ACTIONS.has(action)) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "Parameter 'action' must be a valid navigation action.",
      );
    }

    if (action === "focus_session" || action === "tile_session") {
      const sessionId = optionalNonEmptyString(params, "sessionId");
      if (!sessionId) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Navigation action '${action}' requires 'sessionId'.`,
        );
      }
      const session = findSessionById(ctx, sessionId);
      if (!session) {
        throw new AppControlActionError(
          "NOT_FOUND",
          `Session '${sessionId}' was not found.`,
        );
      }
      if (action === "focus_session") {
        ctx.focusSession(session);
      } else {
        ctx.tileSession(session);
      }
      return {
        action,
        focusedSessionId: session.id,
        selectedProjectId: session.project_id,
        session: {
          id: session.id,
          title: session.title,
          projectId: session.project_id,
        },
      };
    }

    if (action === "close_session") {
      const sessionId = optionalNonEmptyString(params, "sessionId");
      if (!sessionId) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Navigation action 'close_session' requires 'sessionId'.",
        );
      }
      const openSessions = ctx.getOpenSessions();
      const target = openSessions.find((s) => s.id === sessionId);
      if (!target) {
        throw new AppControlActionError(
          "NOT_FOUND",
          `Session '${sessionId}' is not currently open.`,
        );
      }
      ctx.closeSession(sessionId);
      const remaining = openSessions.filter((s) => s.id !== sessionId);
      const nextFocused =
        ctx.getFocusedSessionId() === sessionId
          ? remaining[remaining.length - 1]?.id ?? null
          : ctx.getFocusedSessionId();
      return {
        action,
        focusedSessionId: nextFocused,
        selectedProjectId: ctx.getSelectedProjectId(),
      };
    }

    if (action === "select_project") {
      const projectId = optionalNonEmptyString(params, "projectId");
      if (!projectId) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Navigation action 'select_project' requires 'projectId'.",
        );
      }
      const project = ctx.getProjects().find((p) => p.id === projectId);
      if (!project) {
        throw new AppControlActionError(
          "NOT_FOUND",
          `Project '${projectId}' was not found.`,
        );
      }
      ctx.selectProject(projectId);
      return {
        action,
        focusedSessionId: null,
        selectedProjectId: projectId,
      };
    }

    if (action === "new_quick_chat") {
      const title = optionalNonEmptyString(params, "title");
      const created = await ctx.createQuickChat(title);
      return {
        action,
        focusedSessionId: created.id,
        selectedProjectId: created.project_id,
        session: {
          id: created.id,
          title: created.title,
          projectId: created.project_id,
        },
      };
    }

    if (action === "new_project_session") {
      const projectId = optionalNonEmptyString(params, "projectId");
      if (!projectId) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Navigation action 'new_project_session' requires 'projectId'.",
        );
      }
      const project = ctx.getProjects().find((p) => p.id === projectId);
      if (!project) {
        throw new AppControlActionError(
          "NOT_FOUND",
          `Project '${projectId}' was not found.`,
        );
      }
      const title = optionalNonEmptyString(params, "title");
      const created = await ctx.createProjectSession(projectId, title);
      return {
        action,
        focusedSessionId: created.id,
        selectedProjectId: projectId,
        session: {
          id: created.id,
          title: created.title,
          projectId: created.project_id,
        },
      };
    }

    // rename_session
    const title = optionalNonEmptyString(params, "title");
    if (!title) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "Navigation action 'rename_session' requires a non-empty 'title'.",
      );
    }
    const targetSessionId =
      optionalNonEmptyString(params, "sessionId") ??
      (request.sessionId && request.sessionId.trim().length > 0
        ? request.sessionId.trim()
        : null) ??
      ctx.getFocusedSessionId();
    if (!targetSessionId) {
      throw new AppControlActionError(
        "NOT_FOUND",
        "No target session available to rename.",
      );
    }
    const existing = findSessionById(ctx, targetSessionId);
    if (!existing) {
      throw new AppControlActionError(
        "NOT_FOUND",
        `Session '${targetSessionId}' was not found.`,
      );
    }
    const updated = await ctx.renameSession(targetSessionId, title);
    return {
      action,
      focusedSessionId: ctx.getFocusedSessionId(),
      selectedProjectId: ctx.getSelectedProjectId(),
      session: {
        id: updated.id,
        title: updated.title,
        projectId: updated.project_id,
      },
    };
  });

  dispatcher.register("app_open_modal", (params, ctx) => {
    const modal = params.modal;
    if (typeof modal !== "string" || !VALID_MODALS.has(modal as AppModalName)) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "Parameter 'modal' must be a valid modal identifier.",
      );
    }

    let settingsTab: SettingsTab | undefined;
    if (params.settingsTab !== undefined) {
      if (
        typeof params.settingsTab !== "string" ||
        !VALID_SETTINGS_TABS.has(params.settingsTab as SettingsTab)
      ) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          "Parameter 'settingsTab' must be a valid Settings tab.",
        );
      }
      settingsTab = params.settingsTab as SettingsTab;
    }

    ctx.openModal(modal as AppModalName, settingsTab);
    return settingsTab !== undefined
      ? { modal, settingsTab }
      : { modal };
  });

  dispatcher.register("app_get_settings", (_params, ctx) => {
    return {
      theme: ctx.getDarkMode() ? "dark" : "light",
      settings: { ...ctx.getSettings() },
    };
  });

  dispatcher.register("app_update_settings", (params, ctx) => {
    const keys = Object.keys(params);
    if (keys.length === 0) {
      throw new AppControlActionError(
        "INVALID_PARAMS",
        "At least one setting key or 'resetToDefaults' must be provided.",
      );
    }

    for (const key of keys) {
      if (key !== "resetToDefaults" && !ALLOWED_SETTING_KEY_SET.has(key)) {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Setting '${key}' is not a valid or agent-mutable setting.`,
        );
      }
      if (typeof params[key] !== "boolean") {
        throw new AppControlActionError(
          "INVALID_PARAMS",
          `Setting '${key}' must be a boolean.`,
        );
      }
    }

    const resetToDefaults = params.resetToDefaults === true;

    const patch: Partial<AppSettings> = {};
    let hasPatch = false;
    for (const key of ALLOWED_SETTING_KEYS) {
      if (typeof params[key] === "boolean") {
        patch[key] = params[key] as boolean;
        hasPatch = true;
      }
    }

    let nextSettings: AppSettings;
    if (resetToDefaults) {
      nextSettings = ctx.resetSettings(hasPatch ? patch : undefined);
    } else if (hasPatch) {
      nextSettings = ctx.updateSettings(patch);
    } else {
      nextSettings = ctx.getSettings();
    }

    return { settings: { ...nextSettings } };
  });

  return dispatcher;
}
