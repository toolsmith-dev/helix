import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import AppErrorBoundary from "./components/AppErrorBoundary";
import DetachedSessionWindow from "./components/DetachedSessionWindow";
import DetachedWorkspaceWindow, {
  parseDetachedWorkspaceParams,
} from "./components/DetachedWorkspaceWindow";
import "./index.css";
import "./i18n";
import { applyThemeToDocument, loadAppearance, loadCustomThemes } from "./themes";
import { registerPwaServiceWorker } from "./pwa";
import { startPerfMonitor } from "./utils/perfMonitor";
import { installWindowFileDropGuard } from "./utils/fileDrop";

// Apply the persisted theme (including custom themes) synchronously before first paint (FOUC prevention).
const initialCustomThemes = loadCustomThemes();
applyThemeToDocument(loadAppearance(initialCustomThemes), {
  customThemes: initialCustomThemes,
});

startPerfMonitor();
registerPwaServiceWorker();
installWindowFileDropGuard();

const detachedSessionId =
  typeof window !== "undefined"
    ? new URLSearchParams(window.location.search).get("detachedSession")?.trim()
    : null;
const detachedWorkspace =
  typeof window !== "undefined"
    ? parseDetachedWorkspaceParams(window.location.search)
    : null;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <AppErrorBoundary>
      {detachedSessionId ? (
        <DetachedSessionWindow sessionId={detachedSessionId} />
      ) : detachedWorkspace ? (
        <DetachedWorkspaceWindow workspace={detachedWorkspace} />
      ) : (
        <App />
      )}
    </AppErrorBoundary>
  </React.StrictMode>,
);
