import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { FolderKanban, Loader2, Minus, X } from "lucide-react";
import {
  getCustomThemes,
  getProject,
  getSession,
  reattachSessionWindow,
} from "../api";
import { backendListen, isTauriEnv } from "../backend";
import { loadSettings, type AppSettings } from "../settings";
import {
  applyThemeToDocument,
  loadAppearance,
  loadCustomThemes,
  sanitizeCustomThemes,
  saveCustomThemesToStorage,
  subscribeToSystemTheme,
} from "../themes";
import type { Session } from "../types";
import { closeDetachedWindowReliably } from "../utils/detachedWindowActions";
import { useWindowMaximized } from "../utils/useWindowMaximized";
import AppContextMenu from "./AppContextMenu";
import AppTooltipLayer from "./AppTooltipLayer";
import SessionView from "./SessionView";
import { WindowMaximizeIcon } from "./WindowMaximizeIcon";

interface DetachedSessionWindowProps {
  sessionId: string;
}

export default function DetachedSessionWindow({
  sessionId,
}: DetachedSessionWindowProps) {
  const isTauri = isTauriEnv();
  const { isMaximized, syncMaximized } = useWindowMaximized(isTauri);
  const [session, setSession] = useState<Session | null>(null);
  const [projectName, setProjectName] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [settings] = useState<AppSettings>(() => loadSettings());
  const dockingRef = useRef(false);
  const [isDocking, setIsDocking] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    getSession(sessionId)
      .then(async (loaded) => {
        if (!active) return;
        setSession(loaded);
        if (loaded.project_id) {
          try {
            const proj = await getProject(loaded.project_id);
            if (active && proj) setProjectName(proj.name);
          } catch {
            // ignore project lookup errors
          }
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!session) return;
    document.title = `${session.title} — Helix`;
  }, [session]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void backendListen<Session>("session-updated", ({ payload }) => {
      if (!active || payload.id !== sessionId) return;
      setSession(payload);
    }).then((fn) => {
      if (!active) fn();
      else unlisten = fn;
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [sessionId]);

  useEffect(() => {
    let active = true;

    const applyFromStorage = (prefersDark?: boolean) => {
      const customThemes = loadCustomThemes();
      const appearance = loadAppearance(customThemes);
      applyThemeToDocument(appearance, {
        ...(prefersDark !== undefined ? { prefersDark } : {}),
        customThemes,
      });
    };

    applyFromStorage();

    // Also hydrate custom themes from backend in case localStorage was stale or empty
    Promise.resolve()
      .then(() => getCustomThemes())
      .then((remote) => {
        if (!active || !Array.isArray(remote) || remote.length === 0) return;
        const sanitized = sanitizeCustomThemes(remote);
        saveCustomThemesToStorage(sanitized);
        applyThemeToDocument(loadAppearance(sanitized), {
          customThemes: sanitized,
        });
      })
      .catch(() => {
        // localStorage fallback already applied above
      });

    const onStorage = () => {
      applyFromStorage();
    };
    window.addEventListener("storage", onStorage);
    const unsubSystem = subscribeToSystemTheme((prefersDark) => {
      applyFromStorage(prefersDark);
    });
    return () => {
      active = false;
      window.removeEventListener("storage", onStorage);
      unsubSystem();
    };
  }, []);

  const runWindowAction = (action: "minimize" | "maximize" | "close") => {
    if (action === "close") {
      void closeDetachedWindowReliably(isTauri);
      return;
    }
    try {
      const win = getCurrentWindow();
      if (action === "minimize") {
        void win.minimize();
      } else if (action === "maximize") {
        void Promise.resolve(win.toggleMaximize()).finally(() => {
          void syncMaximized();
        });
      }
    } catch {
      // ignore in non-Tauri / test environments
    }
  };

  const handleDock = async () => {
    if (dockingRef.current) return;
    dockingRef.current = true;
    setIsDocking(true);
    try {
      if (isTauri) {
        await reattachSessionWindow(sessionId);
      }
    } catch (err) {
      console.error("Failed to reattach detached session window:", err);
    } finally {
      await closeDetachedWindowReliably(isTauri);
      dockingRef.current = false;
      setIsDocking(false);
    }
  };

  return (
    <div className="fixed inset-0 flex flex-col h-dvh w-full overflow-hidden bg-background helix-glass-canvas text-foreground">
      <AppTooltipLayer />
      <div
        data-tauri-drag-region="deep"
        className="sticky top-0 z-30 h-9 px-2.5 border-b border-border bg-card/95 backdrop-blur-sm flex items-center justify-between gap-2 shrink-0 select-none"
      >
        <div className="flex items-center gap-2 min-w-0">
          <img
            src="/icon-192.png"
            alt="Helix"
            draggable={false}
            className="h-4 w-4 object-contain shrink-0"
          />
          {projectName ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground truncate max-w-[200px]">
              <FolderKanban className="h-3 w-3 shrink-0 opacity-75" />
              <span className="truncate">{projectName}</span>
            </span>
          ) : (
            <span className="text-[11px] font-medium text-muted-foreground">
              Helix
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {isTauri && (
            <>
              <button
                type="button"
                aria-label="Minimize window"
                title="Minimize"
                onClick={() => runWindowAction("minimize")}
                className="h-7 w-8 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={isMaximized ? "Restore window" : "Maximize window"}
                title={isMaximized ? "Restore" : "Maximize"}
                onClick={() => runWindowAction("maximize")}
                className="h-7 w-8 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                <WindowMaximizeIcon maximized={isMaximized} />
              </button>
              <button
                type="button"
                aria-label="Close window"
                title="Close"
                onClick={() => runWindowAction("close")}
                className="h-7 w-8 inline-flex items-center justify-center rounded hover:bg-destructive hover:text-destructive-foreground text-muted-foreground transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>
      </div>

      <main className="flex-1 min-h-0 overflow-hidden flex flex-col">
        {loading ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Loading chat…</span>
          </div>
        ) : error || !session ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-destructive">
              {error ?? "Session not found."}
            </p>
            <button
              type="button"
              disabled={isDocking}
              onClick={() => void handleDock()}
              className="px-3 py-1.5 rounded-md border border-border bg-card hover:bg-accent text-xs font-medium disabled:opacity-50"
            >
              Dock to main window
            </button>
          </div>
        ) : (
          <SessionView
            session={session}
            onSessionUpdated={setSession}
            onDockToMainWindow={() => handleDock()}
            isFocused={true}
            settings={settings}
          />
        )}
      </main>
      <AppContextMenu />
    </div>
  );
}
