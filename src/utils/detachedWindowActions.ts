import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Reliably closes the current detached window.
 * In Tauri, attempts graceful `close()` first and falls back to `destroy()`
 * (and finally `window.close()`) so an orphaned or errored pop-out window
 * can never become uncloseable.
 */
export async function closeDetachedWindowReliably(
  isTauri: boolean,
): Promise<void> {
  if (isTauri) {
    try {
      const win = getCurrentWindow();
      try {
        await win.close();
        return;
      } catch {
        if (typeof win.destroy === "function") {
          try {
            await win.destroy();
            return;
          } catch {
            // Fall through to browser window.close()
          }
        }
      }
    } catch {
      // Fall through to browser window.close()
    }
  }
  try {
    if (typeof window !== "undefined" && typeof window.close === "function") {
      window.close();
    }
  } catch {
    // Ignore in non-browser / test environments
  }
}
