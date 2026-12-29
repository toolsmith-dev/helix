import { useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  CircleDot,
  CornerDownLeft,
  GitPullRequest,
  Inbox,
  LayoutDashboard,
  Loader2,
  Minus,
  X,
} from "lucide-react";
import {
  getCustomThemes,
  listAgentConnections,
  listProjects,
  listStandaloneSessions,
  listSessionsForProject,
  openSessionWindow,
  openWorkspaceWindow,
  reattachWorkspaceWindow,
} from "../api";
import { isTauriEnv } from "../backend";
import {
  applyThemeToDocument,
  loadAppearance,
  loadCustomThemes,
  sanitizeCustomThemes,
  saveCustomThemesToStorage,
  subscribeToSystemTheme,
} from "../themes";
import type { AgentConnection, Project, Session } from "../types";
import { closeDetachedWindowReliably } from "../utils/detachedWindowActions";
import { useWindowMaximized } from "../utils/useWindowMaximized";
import AppContextMenu from "./AppContextMenu";
import AppTooltipLayer from "./AppTooltipLayer";
import MissionControlView from "./MissionControlView";
import UnifiedInboxView from "./UnifiedInboxView";
import AllPullRequestsView from "./sourceControl/AllPullRequestsView";
import PullRequestDetailView from "./sourceControl/PullRequestDetailView";
import AllIssuesView from "./sourceControl/AllIssuesView";
import IssueDetailView from "./sourceControl/IssueDetailView";
import { WindowMaximizeIcon } from "./WindowMaximizeIcon";

export type DetachedWorkspaceKind =
  | "mission-control"
  | "inbox"
  | "pull-requests"
  | "issues"
  | "pr-detail"
  | "issue-detail";

export interface DetachedWorkspaceParams {
  kind: DetachedWorkspaceKind;
  title?: string;
  projectId?: string;
  projectName?: string;
  repoPath?: string;
  prNumber?: number;
  issueScope?: string;
  issueKey?: string;
}

const VALID_KINDS: ReadonlySet<string> = new Set<DetachedWorkspaceKind>([
  "mission-control",
  "inbox",
  "pull-requests",
  "issues",
  "pr-detail",
  "issue-detail",
]);

export function parseDetachedWorkspaceParams(
  search: string,
): DetachedWorkspaceParams | null {
  const params = new URLSearchParams(search);
  const rawKind = params.get("detachedWorkspace")?.trim();
  if (!rawKind || !VALID_KINDS.has(rawKind)) return null;
  const kind = rawKind as DetachedWorkspaceKind;
  const prNumberRaw = params.get("prNumber")?.trim();
  const prNumber =
    prNumberRaw && /^\d+$/.test(prNumberRaw) ? Number(prNumberRaw) : undefined;
  return {
    kind,
    title: params.get("title")?.trim() || undefined,
    projectId: params.get("projectId")?.trim() || undefined,
    projectName: params.get("projectName")?.trim() || undefined,
    repoPath: params.get("repoPath")?.trim() || undefined,
    prNumber,
    issueScope: params.get("issueScope")?.trim() || undefined,
    issueKey: params.get("issueKey")?.trim() || undefined,
  };
}

export function buildWorkspaceWindowDescriptor(
  params: DetachedWorkspaceParams,
): { windowKey: string; queryParams: Record<string, string>; title: string } {
  const queryParams: Record<string, string> = {
    detachedWorkspace: params.kind,
  };
  if (params.title) queryParams.title = params.title;
  if (params.projectId) queryParams.projectId = params.projectId;
  if (params.projectName) queryParams.projectName = params.projectName;
  if (params.repoPath) queryParams.repoPath = params.repoPath;
  if (params.prNumber != null) queryParams.prNumber = String(params.prNumber);
  if (params.issueScope) queryParams.issueScope = params.issueScope;
  if (params.issueKey) queryParams.issueKey = params.issueKey;

  let windowKey: string = params.kind;
  let defaultTitle = "Helix";
  if (params.kind === "mission-control") {
    defaultTitle = "Mission Control";
  } else if (params.kind === "inbox") {
    defaultTitle = "Inbox";
  } else if (params.kind === "pull-requests") {
    defaultTitle = "Pull Requests";
  } else if (params.kind === "issues") {
    defaultTitle = "Issues & Work Items";
  } else if (params.kind === "pr-detail") {
    windowKey = `pr-${params.projectId ?? "p"}-${params.prNumber ?? "0"}`;
    defaultTitle =
      params.prNumber != null ? `PR #${params.prNumber}` : "Pull Request";
  } else if (params.kind === "issue-detail") {
    windowKey = `issue-${params.projectId ?? "p"}-${params.issueKey ?? "0"}`;
    defaultTitle = params.issueKey ? `Issue #${params.issueKey}` : "Issue";
  }

  return {
    windowKey,
    queryParams,
    title: params.title?.trim() || defaultTitle,
  };
}

interface DetachedWorkspaceWindowProps {
  workspace: DetachedWorkspaceParams;
}

export default function DetachedWorkspaceWindow({
  workspace,
}: DetachedWorkspaceWindowProps) {
  const isTauri = isTauriEnv();
  const { isMaximized, syncMaximized } = useWindowMaximized(isTauri);
  const [projects, setProjects] = useState<Project[]>([]);
  const [agentConnections, setAgentConnections] = useState<AgentConnection[]>(
    [],
  );
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const dockingRef = useRef(false);
  const [isDocking, setIsDocking] = useState(false);

  const descriptor = useMemo(
    () => buildWorkspaceWindowDescriptor(workspace),
    [workspace],
  );
  const [windowTitle, setWindowTitle] = useState(descriptor.title);

  useEffect(() => {
    setWindowTitle(descriptor.title);
  }, [descriptor.title]);

  useEffect(() => {
    document.title = `${windowTitle} — Helix`;
  }, [windowTitle]);

  useEffect(() => {
    let active = true;
    const needsProjects =
      workspace.kind === "mission-control" ||
      workspace.kind === "inbox" ||
      workspace.kind === "pull-requests" ||
      workspace.kind === "issues";

    if (!needsProjects) {
      setLoading(false);
      return;
    }

    setLoading(true);
    Promise.all([
      listProjects().catch(() => [] as Project[]),
      workspace.kind === "mission-control"
        ? listAgentConnections().catch(() => [] as AgentConnection[])
        : Promise.resolve([] as AgentConnection[]),
      workspace.kind === "inbox"
        ? listStandaloneSessions().catch(() => [] as Session[])
        : Promise.resolve([] as Session[]),
    ])
      .then(async ([loadedProjects, loadedAgents, loadedStandalone]) => {
        if (!active) return;
        setProjects(loadedProjects);
        setAgentConnections(loadedAgents);
        if (workspace.kind === "inbox") {
          const perProject = await Promise.all(
            loadedProjects.map((p) =>
              listSessionsForProject(p.id).catch(() => [] as Session[]),
            ),
          );
          if (!active) return;
          const byId = new Map<string, Session>();
          for (const s of [...loadedStandalone, ...perProject.flat()]) {
            byId.set(s.id, s);
          }
          setSessions(Array.from(byId.values()));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [workspace.kind]);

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
      .catch(() => {});

    const onStorage = () => applyFromStorage();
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
        await reattachWorkspaceWindow(
          descriptor.windowKey,
          descriptor.queryParams,
        );
      }
    } catch (err) {
      console.error("Failed to reattach detached workspace window:", err);
    } finally {
      await closeDetachedWindowReliably(isTauri);
      dockingRef.current = false;
      setIsDocking(false);
    }
  };

  const openDetachedWorkspace = (next: DetachedWorkspaceParams) => {
    const desc = buildWorkspaceWindowDescriptor(next);
    void openWorkspaceWindow(desc.windowKey, desc.queryParams, desc.title);
  };

  const renderIcon = () => {
    if (workspace.kind === "mission-control") {
      return <LayoutDashboard className="h-3.5 w-3.5 text-primary shrink-0" />;
    }
    if (workspace.kind === "inbox") {
      return <Inbox className="h-3.5 w-3.5 text-primary shrink-0" />;
    }
    if (
      workspace.kind === "pull-requests" ||
      workspace.kind === "pr-detail"
    ) {
      return <GitPullRequest className="h-3.5 w-3.5 text-primary shrink-0" />;
    }
    return <CircleDot className="h-3.5 w-3.5 text-primary shrink-0" />;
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
          {renderIcon()}
          <span className="text-xs font-medium text-foreground truncate">
            {windowTitle}
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            disabled={isDocking}
            aria-label="Dock to main window"
            title="Dock to main window"
            onClick={() => void handleDock()}
            className="h-7 px-2 inline-flex items-center gap-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
          >
            <CornerDownLeft className="h-3 w-3 shrink-0" />
            <span className="hidden sm:inline">Dock</span>
          </button>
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
            <span>Loading {windowTitle}…</span>
          </div>
        ) : workspace.kind === "mission-control" ? (
          <MissionControlView
            projects={projects}
            agentConnections={agentConnections}
            onOpenProject={() => void handleDock()}
            onOpenSession={(sid) => void openSessionWindow(sid)}
            onCreateSession={() => void handleDock()}
            onOpenInbox={() => openDetachedWorkspace({ kind: "inbox" })}
            onOpenPullRequests={() =>
              openDetachedWorkspace({ kind: "pull-requests" })
            }
            onOpenProjectIssues={() =>
              openDetachedWorkspace({ kind: "issues" })
            }
          />
        ) : workspace.kind === "inbox" ? (
          <UnifiedInboxView
            projects={projects}
            sessions={sessions}
            onOpenSession={(sid) => void openSessionWindow(sid)}
            onOpenMissionControlTaskQueue={() =>
              openDetachedWorkspace({ kind: "mission-control" })
            }
          />
        ) : workspace.kind === "pull-requests" ? (
          <AllPullRequestsView
            projects={projects}
            onOpenPullRequestTab={(target) =>
              openDetachedWorkspace({
                kind: "pr-detail",
                title: `#${target.pr.number} ${target.pr.title}`,
                projectId: target.projectId,
                projectName: target.projectName,
                repoPath: target.repoPath,
                prNumber: target.pr.number,
              })
            }
            onSessionCreated={(sid) => void openSessionWindow(sid)}
          />
        ) : workspace.kind === "issues" ? (
          <AllIssuesView
            projects={projects}
            onOpenIssueTab={(target) =>
              openDetachedWorkspace({
                kind: "issue-detail",
                title: `${target.issue.displayKey || `#${target.issue.key}`} ${target.issue.title}`,
                projectId: target.projectId,
                projectName: target.projectName,
                issueScope: target.issueScope,
                issueKey: target.issue.key,
              })
            }
            onOpenPullRequest={(pid, pname, pr) =>
              openDetachedWorkspace({
                kind: "pr-detail",
                title: `#${pr.number} ${pr.title || `PR #${pr.number}`}`,
                projectId: pid,
                projectName: pname,
                prNumber: pr.number,
              })
            }
            onSessionCreated={(sid) => void openSessionWindow(sid)}
          />
        ) : workspace.kind === "pr-detail" &&
          workspace.projectId &&
          workspace.prNumber != null ? (
          <PullRequestDetailView
            fullHeight
            projectId={workspace.projectId}
            projectName={workspace.projectName}
            repoPath={workspace.repoPath}
            prNumber={workspace.prNumber}
            onSessionCreated={(sid) => void openSessionWindow(sid)}
            onPrUpdated={(detail) => {
              setWindowTitle(`#${detail.summary.number} ${detail.summary.title}`);
            }}
          />
        ) : workspace.kind === "issue-detail" &&
          workspace.projectId &&
          workspace.issueKey ? (
          <IssueDetailView
            fullHeight
            projectId={workspace.projectId}
            projectName={workspace.projectName}
            issueScope={workspace.issueScope}
            issueKey={workspace.issueKey}
            onSessionCreated={(sid) => void openSessionWindow(sid)}
            onOpenLinkedPr={(pr) =>
              openDetachedWorkspace({
                kind: "pr-detail",
                title: `#${pr.number} ${pr.title || `PR #${pr.number}`}`,
                projectId: workspace.projectId,
                projectName: workspace.projectName,
                prNumber: pr.number,
              })
            }
            onIssueUpdated={(detail) => {
              setWindowTitle(
                `${detail.summary.displayKey || `#${detail.summary.key}`} ${detail.summary.title}`,
              );
            }}
          />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-destructive">
              Workspace view parameters are missing or invalid.
            </p>
            <button
              type="button"
              onClick={() => void handleDock()}
              className="px-3 py-1.5 rounded-md border border-border bg-card hover:bg-accent text-xs font-medium"
            >
              Dock to main window
            </button>
          </div>
        )}
      </main>
      <AppContextMenu />
    </div>
  );
}
