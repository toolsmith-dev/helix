import { openExternalBrowserUrl } from "../api";
import { isTauriEnv } from "../backend";

/**
 * Open an external HTTP(S) URL reliably in both Tauri Desktop (via the native
 * opener command, regardless of local vs. remote backend) and Web/Mobile
 * browsers (via `window.open`).
 */
export function openExternalUrl(url: string): void {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (isTauriEnv()) {
    void openExternalBrowserUrl(trimmed).catch((err) => {
      console.error("Failed to open external URL:", err);
      window.open(trimmed, "_blank", "noopener,noreferrer");
    });
  } else {
    window.open(trimmed, "_blank", "noopener,noreferrer");
  }
}
