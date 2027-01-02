import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Bell,
  Bot,
  ChevronDown,
  Download,
  FileSearch,
  FolderInput,
  FolderKanban,
  FolderPlus,
  Loader2,
  MessageSquare,
  Palette,
  Plus,
  Search,
  Server,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type {
  Project,
  ProjectLifecycleStatus,
  Session,
  SessionSearchHit,
} from "../types";
import { searchSessions } from "../api";
import {
  DARK_PRESET_IDS,
  DARK_THEME_PRESETS,
  LIGHT_PRESET_IDS,
  LIGHT_THEME_PRESETS,
  resolveActivePreset,
  type AppearanceSettings,
  type ColorMode,
  type CustomTheme,
  type ThemePolarity,
  type ThemePresetId,
} from "../themes";
import { cn } from "../lib/utils";
import type { UiMode } from "../settings";
import { Input } from "./ui/input";

interface CommandPaletteProps {
  projects: Project[];
  sessionsByProject: Record<string, Session[]>;
  standaloneSessions: Session[];
  activeSession?: Session | null;
  onSelectProject: (projectId: string) => void;
  onSelectSession: (session: Session) => void;
  onSelectSearchHit?: (hit: SessionSearchHit) => void;
  onMoveSessionToProject?: (
    session: Session,
    projectId: string | null,
  ) => Promise<void> | void;
  onNewProject?: () => void;
  onNewQuickChat: () => void;
  onOpenAgents: () => void;
  onOpenBackends: () => void;
  onOpenImportSessions?: () => void;
  onOpenMemory?: () => void;
  onOpenMissionControl?: () => void;
  onOpenWorkflowLibrary?: () => void;
  onNewWorkflow?: () => void;
  onOpenInbox?: () => void;
  onOpenPullRequests?: () => void;
  onOpenIssues?: () => void;
  onTogglePinProject?: (project: Project) => Promise<void> | void;
  onSetProjectLifecycle?: (
    project: Project,
    status: ProjectLifecycleStatus,
  ) => Promise<void> | void;
  onSetProjectGroup?: (
    project: Project,
    groupName: string | null,
  ) => Promise<void> | void;
  onOpenSettings?: () => void;
  uiMode?: UiMode;
  onChangeUiMode?: (mode: UiMode) => void;
  /** When provided, quick theme/mode switching commands are searchable. */
  appearance?: AppearanceSettings;
  customThemes?: CustomTheme[];
  systemPrefersDark?: boolean;
  onUpdateAppearance?: (patch: Partial<AppearanceSettings>) => void;
  onOpenAppearanceSettings?: () => void;
  onOpenMcpServers?: () => void;
  onJumpToNextAttentionTab?: () => void;
  attentionTabCount?: number;
  attentionShortcutLabel?: string;
  onClose: () => void;
}

interface PaletteItem {
  id: string;
  group:
    | "Actions"
    | "Projects"
    | "Project Actions"
    | "Quick Chats"
    | "Project Chats"
    | "Message Matches"
    | "Appearance"
    | "Move to";
  label: string;
  subtitle?: string;
  snippet?: string;
  badge?: string;
  icon:
    | "action"
    | "new-project"
    | "project"
    | "chat"
    | "theme"
    | "move"
    | "attention"
    | "search-hit";
  keywords?: string[];
  onSelect: () => void;
}

function renderHighlightedSnippet(snippet: string) {
  const parts = snippet.split(/(<<HL>>[\s\S]*?<<\/HL>>)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("<<HL>>") && part.endsWith("<</HL>>")) {
      const text = part.slice(6, -7);
      return (
        <mark
          key={idx}
          className="bg-primary/20 text-foreground rounded-xs px-0.5 font-medium"
        >
          {text}
        </mark>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

/** Narrow/touch viewports (mobile) get shorter copy and no keyboard-hint chrome. */
function useIsNarrowCommandPaletteViewport(): boolean {
  const [isNarrow, setIsNarrow] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 639px)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(max-width: 639px)");
    const update = () => setIsNarrow(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  return isNarrow;
}

export default function CommandPalette({
  projects,
  sessionsByProject,
  standaloneSessions,
  activeSession,
  onSelectProject,
  onSelectSession,
  onSelectSearchHit,
  onMoveSessionToProject,
  onNewProject,
  onNewQuickChat,
  onOpenAgents,
  onOpenBackends,
  onOpenImportSessions,
  onOpenMemory,
  onOpenMissionControl,
  onOpenWorkflowLibrary,
  onNewWorkflow,
  onOpenInbox,
  onOpenPullRequests,
  onOpenIssues,
  onTogglePinProject,
  onSetProjectLifecycle,
  onSetProjectGroup,
  onOpenSettings,
  uiMode = "advanced",
  onChangeUiMode,
  appearance,
  customThemes = [],
  systemPrefersDark,
  onUpdateAppearance,
  onOpenAppearanceSettings,
  onOpenMcpServers,
  onJumpToNextAttentionTab,
  attentionTabCount,
  attentionShortcutLabel,
  onClose,
}: CommandPaletteProps) {
  const { t } = useTranslation("navigation");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [mode, setMode] = useState<"default" | "move-session" | "move-project-group">("default");
  const [groupTargetProject, setGroupTargetProject] = useState<Project | null>(null);
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([]);
  const [isSearchingMessages, setIsSearchingMessages] = useState(false);
  const latestSearchSeqRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const [showListScrollCue, setShowListScrollCue] = useState(false);
  const isNarrowViewport = useIsNarrowCommandPaletteViewport();

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) return;
    const update = () => {
      setShowListScrollCue(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(update)
        : null;
    mutationObserver?.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", update);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [mode, query, isNarrowViewport]);

  useEffect(() => {
    const trimmed = query.trim();
    if (mode !== "default" || trimmed.length < 2) {
      latestSearchSeqRef.current += 1;
      setSearchHits([]);
      setIsSearchingMessages(false);
      return;
    }

    const seq = ++latestSearchSeqRef.current;
    setIsSearchingMessages(true);
    const timer = window.setTimeout(() => {
      void searchSessions(trimmed, 20)
        .then((hits) => {
          if (latestSearchSeqRef.current !== seq) return;
          setSearchHits(Array.isArray(hits) ? hits : []);
        })
        .catch(() => {
          if (latestSearchSeqRef.current !== seq) return;
          setSearchHits([]);
        })
        .finally(() => {
          if (latestSearchSeqRef.current === seq) {
            setIsSearchingMessages(false);
          }
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query, mode]);

  const canMoveActiveSession = Boolean(
    activeSession && !activeSession.parent_session_id && onMoveSessionToProject,
  );

  const items = useMemo<PaletteItem[]>(() => {
    if (
      mode === "move-project-group" &&
      groupTargetProject &&
      onSetProjectGroup
    ) {
      const destinations: PaletteItem[] = [];
      const existingGroups = Array.from(
        new Set(
          projects
            .map((p) => p.group_name?.trim())
            .filter((g): g is string => Boolean(g)),
        ),
      ).sort((a, b) => a.localeCompare(b));
      const trimmedQ = query.trim();

      if (trimmedQ && !existingGroups.includes(trimmedQ)) {
        destinations.push({
          id: `create-group-${trimmedQ}`,
          group: "Move to",
          label: `Create and move to "${trimmedQ}"`,
          subtitle: groupTargetProject.name,
          icon: "project",
          onSelect: () => {
            void onSetProjectGroup(groupTargetProject, trimmedQ);
            onClose();
          },
        });
      }

      if (groupTargetProject.group_name) {
        destinations.push({
          id: "remove-project-group",
          group: "Move to",
          label: "Remove from group",
          subtitle: `Currently in ${groupTargetProject.group_name}`,
          icon: "action",
          keywords: ["ungroup", "remove", "clear", "none"],
          onSelect: () => {
            void onSetProjectGroup(groupTargetProject, null);
            onClose();
          },
        });
      }

      for (const g of existingGroups) {
        if (g === groupTargetProject.group_name) continue;
        destinations.push({
          id: `move-project-group-${g}`,
          group: "Move to",
          label: g,
          subtitle: `Move ${groupTargetProject.name} to ${g}`,
          icon: "project",
          keywords: ["group", "folder", g.toLowerCase()],
          onSelect: () => {
            void onSetProjectGroup(groupTargetProject, g);
            onClose();
          },
        });
      }

      const q = trimmedQ.toLowerCase();
      if (!q) return destinations;
      return destinations.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.subtitle?.toLowerCase().includes(q) ?? false) ||
          (item.keywords ?? []).some((keyword) => keyword.includes(q)),
      );
    }

    if (mode === "move-session" && activeSession && onMoveSessionToProject) {
      const destinations: PaletteItem[] = [];
      if (activeSession.project_id !== null) {
        destinations.push({
          id: "move-to-quick-chats",
          group: "Move to",
          label: "Quick Chats",
          subtitle: "Detach from project",
          icon: "chat",
          keywords: ["quick", "standalone", "detach", "no project"],
          onSelect: () => {
            void onMoveSessionToProject(activeSession, null);
            onClose();
          },
        });
      }
      for (const project of projects) {
        if (project.id === activeSession.project_id) continue;
        destinations.push({
          id: `move-to-project-${project.id}`,
          group: "Move to",
          label: project.name,
          subtitle: project.working_dir || project.description || undefined,
          icon: "project",
          keywords: ["project", "folder", project.name.toLowerCase()],
          onSelect: () => {
            void onMoveSessionToProject(activeSession, project.id);
            onClose();
          },
        });
      }
      const q = query.trim().toLowerCase();
      if (!q) return destinations;
      return destinations.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.subtitle?.toLowerCase().includes(q) ?? false) ||
          (item.keywords ?? []).some((keyword) => keyword.includes(q)),
      );
    }

    const list: PaletteItem[] = [
      ...(onJumpToNextAttentionTab
        ? [
            {
              id: "action-jump-attention",
              group: "Actions" as const,
              label: "Jump to next tab needing attention",
              subtitle: (() => {
                const parts: string[] = [];
                if (typeof attentionTabCount === "number" && attentionTabCount > 0) {
                  parts.push(
                    `${attentionTabCount} ${attentionTabCount === 1 ? "tab" : "tabs"}`,
                  );
                }
                if (attentionShortcutLabel && !isNarrowViewport) {
                  parts.push(attentionShortcutLabel);
                }
                return parts.length > 0
                  ? parts.join(" · ")
                  : "Switch to next waiting, errored, or finished tab";
              })(),
              icon: "attention" as const,
              keywords: [
                "attention",
                "next",
                "tab",
                "jump",
                "permission",
                "approval",
                "finished",
                "error",
                "alert",
                "notification",
              ],
              onSelect: () => {
                onJumpToNextAttentionTab();
                onClose();
              },
            },
          ]
        : []),
      ...(canMoveActiveSession && activeSession
        ? [
            {
              id: "action-move-session",
              group: "Actions" as const,
              label: t("commandPalette.actions.moveCurrentChat"),
              subtitle: activeSession.title,
              icon: "move" as const,
              keywords: [
                "move",
                "project",
                "folder",
                "quick chat",
                "transfer",
                "change project",
              ],
              onSelect: () => {
                setMode("move-session");
                setQuery("");
                setActiveIndex(0);
              },
            },
          ]
        : []),
      ...(onNewProject
        ? [
            {
              id: "action-new-project",
              group: "Actions" as const,
              label: t("titleBar.newProject"),
              subtitle: t("commandPalette.actions.newProjectSubtitle"),
              icon: "new-project" as const,
              keywords: [
                "new project",
                "create project",
                "add project",
                "workspace",
                "folder",
              ],
              onSelect: () => {
                onNewProject();
                onClose();
              },
            },
          ]
        : []),
      {
        id: "action-quick-chat",
        group: "Actions",
        label: t("commandPalette.actions.newQuickChat"),
        subtitle: t("commandPalette.actions.newQuickChatSubtitle"),
        icon: "action",
        onSelect: () => {
          onNewQuickChat();
          onClose();
        },
      },
      ...(onOpenMissionControl
        ? [
            {
              id: "action-mission-control",
              group: "Actions" as const,
              label: t("commandPalette.actions.openMissionControl"),
              subtitle: t("commandPalette.actions.openMissionControlSubtitle"),
              icon: "action" as const,
              keywords: ["mission", "control", "home", "dashboard", "queue", "overview"],
              onSelect: () => {
                onOpenMissionControl();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenWorkflowLibrary
        ? [
            {
              id: "action-workflow-library",
              group: "Actions" as const,
              label: t("commandPalette.actions.openWorkflowLibrary"),
              subtitle: t("commandPalette.actions.openWorkflowLibrarySubtitle"),
              icon: "action" as const,
              keywords: [
                "workflow",
                "workflows",
                "library",
                "pipeline",
                "dag",
                "yaml",
                "template",
                "blueprint",
              ],
              onSelect: () => {
                onOpenWorkflowLibrary();
                onClose();
              },
            },
          ]
        : []),
      ...(onNewWorkflow
        ? [
            {
              id: "action-new-workflow",
              group: "Actions" as const,
              label: t("commandPalette.actions.newWorkflow"),
              subtitle: t("commandPalette.actions.newWorkflowSubtitle"),
              icon: "action" as const,
              keywords: [
                "new",
                "create",
                "workflow",
                "pipeline",
                "dag",
                "yaml",
                "stage",
              ],
              onSelect: () => {
                onNewWorkflow();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenInbox
        ? [
            {
              id: "action-inbox",
              group: "Actions" as const,
              label: t("commandPalette.actions.openInbox"),
              subtitle: t("commandPalette.actions.openInboxSubtitle"),
              icon: "attention" as const,
              keywords: ["inbox", "notifications", "action", "needed", "alerts", "snooze"],
              onSelect: () => {
                onOpenInbox();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenPullRequests
        ? [
            {
              id: "action-pull-requests",
              group: "Actions" as const,
              label: t("commandPalette.actions.openPullRequests"),
              subtitle: t("commandPalette.actions.openPullRequestsSubtitle"),
              icon: "action" as const,
              keywords: ["pr", "prs", "pull", "request", "review", "github", "devops", "ado"],
              onSelect: () => {
                onOpenPullRequests();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenIssues
        ? [
            {
              id: "action-issues",
              group: "Actions" as const,
              label: t("commandPalette.actions.openIssues"),
              subtitle: t("commandPalette.actions.openIssuesSubtitle"),
              icon: "action" as const,
              keywords: ["issue", "issues", "work", "item", "bug", "ticket", "triage", "github", "devops", "ado", "gitlab"],
              onSelect: () => {
                onOpenIssues();
                onClose();
              },
            },
          ]
        : []),
      {
        id: "action-agents",
        group: "Actions",
        label: t("commandPalette.actions.configureAgents"),
        subtitle: t("commandPalette.actions.configureAgentsSubtitle"),
        icon: "action",
        onSelect: () => {
          onOpenAgents();
          onClose();
        },
      },
      {
        id: "action-backends",
        group: "Actions",
        label: t("commandPalette.actions.switchBackend"),
        subtitle: t("commandPalette.actions.switchBackendSubtitle"),
        icon: "action",
        onSelect: () => {
          onOpenBackends();
          onClose();
        },
      },
      ...(onOpenImportSessions
        ? [
            {
              id: "action-import-sessions",
              group: "Actions" as const,
              label: t("commandPalette.actions.importExternalSessions"),
              subtitle: t("commandPalette.actions.importExternalSessionsSubtitle"),
              icon: "action" as const,
              keywords: [
                "import",
                "claude",
                "claude code",
                "codex",
                "gemini",
                "gemini cli",
                "history",
                "transcripts",
                "sessions",
                "external",
              ],
              onSelect: () => {
                onOpenImportSessions();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenMemory
        ? [
            {
              id: "action-memory",
              group: "Actions" as const,
              label: t("commandPalette.actions.openMemory"),
              subtitle: t("commandPalette.actions.openMemorySubtitle"),
              icon: "action" as const,
              onSelect: () => {
                onOpenMemory();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenMcpServers
        ? [
            {
              id: "action-mcp",
              group: "Actions" as const,
              label: t("commandPalette.actions.configureMcp"),
              subtitle: t("commandPalette.actions.configureMcpSubtitle"),
              icon: "action" as const,
              onSelect: () => {
                onOpenMcpServers();
                onClose();
              },
            },
          ]
        : []),
      ...(onChangeUiMode
        ? [
            {
              id: "action-switch-ui-mode",
              group: "Actions" as const,
              label:
                uiMode === "simple"
                  ? t("commandPalette.actions.switchToAdvanced")
                  : t("commandPalette.actions.switchToSimple"),
              subtitle:
                uiMode === "simple"
                  ? t("commandPalette.actions.switchToAdvancedSubtitle")
                  : t("commandPalette.actions.switchToSimpleSubtitle"),
              icon: "action" as const,
              keywords: [
                "simple mode",
                "advanced mode",
                "workspace mode",
                "switch mode",
              ],
              onSelect: () => {
                onChangeUiMode(uiMode === "simple" ? "advanced" : "simple");
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenSettings
        ? [
            {
              id: "action-settings",
              group: "Actions" as const,
              label: t("commandPalette.actions.openSettings"),
              subtitle: t("commandPalette.actions.openSettingsSubtitle"),
              icon: "action" as const,
              onSelect: () => {
                onOpenSettings();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenAppearanceSettings
        ? [
            {
              id: "action-appearance",
              group: "Actions" as const,
              label: t("commandPalette.actions.openAppearance"),
              subtitle: t("commandPalette.actions.openAppearanceSubtitle"),
              icon: "theme" as const,
              keywords: ["theme", "appearance"],
              onSelect: () => {
                onOpenAppearanceSettings();
                onClose();
              },
            },
          ]
        : []),
    ];

    // Project lifecycle/pin/group commands (revealed when searching so empty Ctrl+K stays calm)
    if (
      query.trim() &&
      (onTogglePinProject || onSetProjectLifecycle || onSetProjectGroup)
    ) {
      for (const project of projects) {
        const lifecycle = project.lifecycle_status ?? "active";
        if (onTogglePinProject) {
          list.push({
            id: `project-pin-${project.id}`,
            group: "Project Actions",
            label: project.pinned
              ? `Unpin project: ${project.name}`
              : `Pin project: ${project.name}`,
            subtitle: project.group_name ? `Group: ${project.group_name}` : undefined,
            icon: "project",
            keywords: ["pin", "unpin", "project", project.name.toLowerCase()],
            onSelect: () => {
              void onTogglePinProject(project);
              onClose();
            },
          });
        }
        if (onSetProjectLifecycle && lifecycle !== "archived") {
          const isPaused = lifecycle === "paused";
          list.push({
            id: `project-pause-${project.id}`,
            group: "Project Actions",
            label: isPaused
              ? `Resume project: ${project.name}`
              : `Pause project: ${project.name}`,
            subtitle: isPaused
              ? "Restore task queue auto-start & automations"
              : "Non-destructively pause queue auto-start & automations",
            icon: "project",
            keywords: ["pause", "resume", "lifecycle", "project", project.name.toLowerCase()],
            onSelect: () => {
              void onSetProjectLifecycle(project, isPaused ? "active" : "paused");
              onClose();
            },
          });
        }
        if (onSetProjectLifecycle) {
          const isArchived = lifecycle === "archived";
          list.push({
            id: `project-archive-${project.id}`,
            group: "Project Actions",
            label: isArchived
              ? `Restore project: ${project.name}`
              : `Archive project: ${project.name}`,
            subtitle: isArchived
              ? "Return project to active list"
              : "Hide in collapsible Archived section",
            icon: "project",
            keywords: ["archive", "restore", "lifecycle", "project", project.name.toLowerCase()],
            onSelect: () => {
              void onSetProjectLifecycle(project, isArchived ? "active" : "archived");
              onClose();
            },
          });
        }
        if (onSetProjectGroup) {
          list.push({
            id: `project-group-${project.id}`,
            group: "Project Actions",
            label: `Move project to group: ${project.name}`,
            subtitle: project.group_name
              ? `Current group: ${project.group_name}`
              : "No group assigned",
            icon: "move",
            keywords: ["group", "folder", "move", "project", project.name.toLowerCase()],
            onSelect: () => {
              setGroupTargetProject(project);
              setMode("move-project-group");
              setQuery("");
              setActiveIndex(0);
            },
          });
        }
      }
    }

    // Quick theme switching: revealed only while searching, so the empty
    // Ctrl+K stays calm (T1 spec §3.3 progressive disclosure).
    if (query.trim() && appearance && onUpdateAppearance) {
      const activePresetId = resolveActivePreset(
        appearance,
        systemPrefersDark ?? true,
        customThemes,
      ).id;
      const colorModes: Array<{ id: ColorMode; label: string }> = [
        { id: "system", label: "System" },
        { id: "dark", label: "Dark" },
        { id: "light", label: "Light" },
      ];
      for (const mode of colorModes) {
        list.push({
          id: `theme-mode-${mode.id}`,
          group: "Appearance",
          label: `Color Mode: ${mode.label}`,
          subtitle: appearance.colorMode === mode.id ? "Active" : undefined,
          icon: "theme",
          keywords: ["theme", "appearance", "color mode", mode.id],
          onSelect: () => {
            onUpdateAppearance({ colorMode: mode.id });
            onClose();
          },
        });
      }
      const addPresetItem = (
        id: ThemePresetId,
        presetLabel: string,
        polarity: ThemePolarity,
        patch: Partial<AppearanceSettings>,
      ) => {
        list.push({
          id: `theme-preset-${id}`,
          group: "Appearance",
          label: `Theme: ${presetLabel}`,
          subtitle:
            activePresetId === id
              ? "Active"
              : polarity === "dark"
                ? "Dark"
                : "Light",
          icon: "theme",
          keywords: ["theme", "appearance", polarity, presetLabel.toLowerCase()],
          onSelect: () => {
            onUpdateAppearance(patch);
            onClose();
          },
        });
      };
      for (const id of DARK_PRESET_IDS) {
        addPresetItem(id, DARK_THEME_PRESETS[id].label, "dark", {
          colorMode: "dark",
          darkPreset: id,
        });
      }
      for (const id of LIGHT_PRESET_IDS) {
        addPresetItem(id, LIGHT_THEME_PRESETS[id].label, "light", {
          colorMode: "light",
          lightPreset: id,
        });
      }
      for (const theme of customThemes) {
        list.push({
          id: `theme-custom-${theme.id}`,
          group: "Appearance",
          label: `Theme: ${theme.name}`,
          subtitle:
            activePresetId === theme.id
              ? "Active"
              : theme.polarity === "dark"
                ? "Custom · Dark"
                : "Custom · Light",
          icon: "theme",
          keywords: [
            "theme",
            "appearance",
            "custom",
            theme.polarity,
            theme.name.toLowerCase(),
          ],
          onSelect: () => {
            onUpdateAppearance(
              theme.polarity === "dark"
                ? {
                    colorMode: "dark",
                    darkPreset: theme.id,
                    accentColor: "preset",
                  }
                : {
                    colorMode: "light",
                    lightPreset: theme.id,
                    accentColor: "preset",
                  },
            );
            onClose();
          },
        });
      }
    }

    for (const project of projects) {
      list.push({
        id: `project-${project.id}`,
        group: "Projects",
        label: project.name,
        subtitle: project.working_dir || project.description || undefined,
        icon: "project",
        onSelect: () => {
          onSelectProject(project.id);
          onClose();
        },
      });
    }

    for (const s of standaloneSessions) {
      list.push({
        id: `quick-${s.id}`,
        group: "Quick Chats",
        label: s.title,
        icon: "chat",
        onSelect: () => {
          onSelectSession(s);
          onClose();
        },
      });
    }

    for (const project of projects) {
      const sessions = sessionsByProject[project.id] ?? [];
      for (const s of sessions) {
        list.push({
          id: `session-${s.id}`,
          group: "Project Chats",
          label: s.title,
          subtitle: project.name,
          icon: "chat",
          onSelect: () => {
            onSelectSession(s);
            onClose();
          },
        });
      }
    }

    const q = query.trim().toLowerCase();
    if (!q) return list;
    const localFiltered = list.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false) ||
        item.group.toLowerCase().includes(q) ||
        (item.keywords ?? []).some((keyword) => keyword.includes(q)),
    );

    const allKnownSessions = new Map<string, Session>();
    for (const s of standaloneSessions) allKnownSessions.set(s.id, s);
    for (const project of projects) {
      for (const s of sessionsByProject[project.id] ?? []) {
        allKnownSessions.set(s.id, s);
      }
    }

    const hitItems: PaletteItem[] = searchHits.map((hit, hitIdx) => {
      const roleBadge =
        hit.matchKind === "message"
          ? hit.messageRole === "user"
            ? "You"
            : "Assistant"
          : "Title";
      return {
        id: `fts-${hit.sessionId}-${hit.messageId ?? "title"}-${hitIdx}`,
        group: "Message Matches",
        label: hit.sessionTitle,
        subtitle: hit.projectName ?? "Quick Chat",
        snippet: hit.snippet,
        badge: roleBadge,
        icon: "search-hit",
        onSelect: () => {
          if (onSelectSearchHit) {
            onSelectSearchHit(hit);
          } else {
            const known = allKnownSessions.get(hit.sessionId);
            if (known) {
              onSelectSession(known);
            }
          }
          onClose();
        },
      };
    });

    return [...localFiltered, ...hitItems];
  }, [
    mode,
    activeSession,
    canMoveActiveSession,
    onMoveSessionToProject,
    projects,
    sessionsByProject,
    standaloneSessions,
    query,
    searchHits,
    onSelectProject,
    onSelectSession,
    onSelectSearchHit,
    onNewProject,
    onNewQuickChat,
    onOpenAgents,
    onOpenBackends,
    onOpenImportSessions,
    onClose,
    appearance,
    customThemes,
    systemPrefersDark,
    onUpdateAppearance,
    onOpenAppearanceSettings,
    onOpenMcpServers,
    onOpenMemory,
    onOpenMissionControl,
    onOpenInbox,
    onOpenPullRequests,
  onOpenIssues,
    onTogglePinProject,
    onSetProjectLifecycle,
    onSetProjectGroup,
    groupTargetProject,
    onOpenSettings,
    uiMode,
    onChangeUiMode,
    onJumpToNextAttentionTab,
    attentionTabCount,
    attentionShortcutLabel,
    isNarrowViewport,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, mode]);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, [mode]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (mode !== "default") {
        setMode("default");
        setGroupTargetProject(null);
        setQuery("");
      } else {
        onClose();
      }
    } else if (e.key === "Backspace" && mode !== "default" && !query) {
      e.preventDefault();
      setMode("default");
      setGroupTargetProject(null);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) =>
        items.length ? (i - 1 + items.length) % items.length : 0,
      );
    } else if (e.key === "Enter" && items[activeIndex]) {
      e.preventDefault();
      items[activeIndex].onSelect();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-4 sm:pt-[14vh] bg-black/50 backdrop-blur-xs p-2 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("commandPalette.ariaLabel")}
        className="w-full max-w-lg max-h-[90dvh] rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden flex flex-col"
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border shrink-0">
          {mode !== "default" ? (
            <button
              type="button"
              aria-label={t("commandPalette.backToCommands")}
              onClick={() => {
                setMode("default");
                setGroupTargetProject(null);
                setQuery("");
              }}
              className="p-1 -ml-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0 cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          ) : (
            <Search className="h-4 w-4 text-muted-foreground shrink-0" />
          )}
          <Input
            ref={searchInputRef}
            autoFocus
            aria-label={
              mode === "move-session"
                ? t("commandPalette.moveSessionAriaLabel")
                : t("commandPalette.searchAriaLabel")
            }
            placeholder={
              mode === "move-session" && activeSession
                ? t("commandPalette.moveSessionPlaceholder", {
                    title: activeSession.title,
                  })
                : isNarrowViewport
                  ? t("commandPalette.searchPlaceholderShort")
                  : t("commandPalette.searchPlaceholder")
            }
            className="border-0 shadow-none focus-visible:ring-0 h-9 sm:h-8 px-1 text-base sm:text-sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {isSearchingMessages && (
            <Loader2
              aria-label={t("commandPalette.searchingMessages")}
              className="h-3.5 w-3.5 animate-spin text-muted-foreground shrink-0"
            />
          )}
          <kbd className="hidden sm:inline-block text-[10px] px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground shrink-0">
            Esc
          </kbd>
          <button
            type="button"
            aria-label={t("commandPalette.closeAria")}
            onClick={onClose}
            className="sm:hidden h-9 w-9 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="relative">
          <div
            ref={listScrollRef}
            data-testid="command-palette-list"
            className="max-h-[70dvh] sm:max-h-80 overflow-auto p-1.5 pb-3 space-y-0.5"
          >
          {items.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {mode === "move-session"
                ? t("commandPalette.noOtherProjects")
                : t("commandPalette.noMatches")}
            </p>
          ) : (
            items.map((item, idx) => {
              const prevGroup = idx > 0 ? items[idx - 1]?.group : null;
              const showGroup = item.group !== prevGroup;
              const groupLabel = t(`commandPalette.groups.${item.group}`, {
                defaultValue: item.group,
              });
              return (
                <div key={item.id}>
                  {showGroup && (
                    <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {groupLabel}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={item.onSelect}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={cn(
                      "w-full flex flex-col gap-1 px-2.5 py-2 rounded-md text-left text-xs transition-colors",
                      idx === activeIndex
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <div className="w-full flex flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-2">
                      <span className="flex items-center gap-2 min-w-0">
                        {item.icon === "new-project" ? (
                          <FolderPlus className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.icon === "project" ? (
                          <FolderKanban className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.icon === "chat" ? (
                          <MessageSquare className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.icon === "search-hit" ? (
                          <FileSearch className="h-3.5 w-3.5 text-primary shrink-0" />
                        ) : item.icon === "theme" ? (
                          <Palette className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.icon === "move" ? (
                          <FolderInput className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.icon === "attention" ? (
                          <Bell className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.id === "action-agents" ? (
                          <Bot className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.id === "action-backends" ? (
                          <Server className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.id === "action-import-sessions" ? (
                          <Download className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : item.id === "action-switch-ui-mode" ? (
                          <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : (
                          <Plus className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        )}
                        <span className="font-medium min-w-0 break-words">
                          {item.label}
                        </span>
                        {item.badge && (
                          <span className="text-[10px] px-1.5 py-0.2 rounded bg-muted text-muted-foreground shrink-0">
                            {item.badge}
                          </span>
                        )}
                      </span>
                      {item.subtitle && (
                        <span
                          title={item.subtitle}
                          className="text-[11px] text-muted-foreground min-w-0 truncate sm:max-w-[180px] sm:shrink-0"
                        >
                          {item.subtitle}
                        </span>
                      )}
                    </div>
                    {item.snippet && (
                      <p className="pl-5.5 text-[11px] leading-relaxed text-muted-foreground line-clamp-2 break-words">
                        {renderHighlightedSnippet(item.snippet)}
                      </p>
                    )}
                  </button>
                </div>
              );
            })
          )}
          </div>
          {showListScrollCue && (
            <div
              aria-hidden="true"
              data-testid="command-palette-scroll-fade"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-6 helix-scroll-fade-bottom"
            />
          )}
        </div>
        {showListScrollCue && (
          <div
            data-testid="command-palette-scroll-cue"
            aria-hidden="true"
            className="shrink-0 flex items-center justify-center gap-1 py-1 border-t border-border/60 bg-muted/30 text-[10px] font-medium text-muted-foreground"
          >
            <ChevronDown className="h-3 w-3 shrink-0" />
            <span>{t("commandPalette.scrollMore")}</span>
          </div>
        )}
      </div>
    </div>
  );
}
