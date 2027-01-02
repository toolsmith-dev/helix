use std::sync::{Arc, Weak};

use serde_json::{json, Map, Value};
use tokio::sync::Mutex as TokioMutex;

use crate::db::Db;
use crate::events::EventSink;
use crate::internal_mcp_http::InternalMcpHttpServer;
use crate::service::AcpSessionManager;
use crate::theme_ai;

use super::workspace::{self, WorkspaceContext};
use super::{load_app_control_config, AppControlError, AppControlManager};

pub const WORKSPACE_TOOL_NAMES: &[&str] = &[
    "app_list_sessions",
    "app_get_session_status",
    "app_get_session_config_options",
    "app_set_session_config_option",
    "app_create_session",
    "app_send_prompt",
    "app_answer_question",
    "app_cancel_session",
    "app_delete_sessions",
    "app_list_projects",
    "app_manage_project",
    "app_list_custom_themes",
    "app_manage_custom_theme",
    "app_get_backend_settings",
    "app_update_backend_settings",
    "app_list_macros_and_skills",
    "app_manage_macro_or_skill",
    "app_list_mcp_servers",
    "app_manage_mcp_server",
    "app_list_agents",
    "app_manage_agent",
    "app_enqueue_task",
    "app_list_tasks",
    "app_cancel_task",
    "app_start_teamwork",
    "app_get_teamwork_status",
    "app_manage_teamwork",
    "app_get_inbox",
    "app_manage_inbox",
    "app_list_automations",
    "app_manage_automation",
    "app_get_session_git",
    "app_manage_session_git",
    "app_manage_task_queue",
    "app_search_sessions",
    "app_manage_session",
    "app_get_usage_and_quotas",
    "app_list_team_presets",
    "app_manage_team_preset",
    "app_list_workflows",
    "app_get_workflow",
    "app_validate_workflow",
    "app_manage_workflow",
    "app_start_workflow",
    "app_resolve_workflow_gate",
    "app_manage_workflow_webhooks",
    "app_sync_project_worker",
    "app_check_for_update",
    "app_install_update_and_restart",
    "app_get_update_job",
    "app_schedule_wakeup",
    "app_list_wakeups",
    "app_cancel_wakeup",
];

pub const SESSION_WAKEUP_TOOL_NAMES: &[&str] = &[
    "app_schedule_wakeup",
    "app_list_wakeups",
    "app_cancel_wakeup",
];

pub fn is_workspace_tool(name: &str) -> bool {
    WORKSPACE_TOOL_NAMES.contains(&name)
}

const VALID_ACCENT_COLORS: &[&str] = &[
    "preset", "blue", "violet", "emerald", "amber", "rose", "cyan", "orange", "custom",
];
const VALID_FONT_SIZES: &[&str] = &["compact", "default", "comfortable", "large"];
const VALID_CORNER_RADII: &[&str] = &["sharp", "default", "rounded"];

pub fn extract_session_id_from_request_target(target: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k.trim() == "session_id" {
                let decoded = v.trim();
                if !decoded.is_empty() {
                    return Some(decoded.to_string());
                }
            }
        }
    }
    None
}

pub struct AppControlMcpServer {
    pub port: u16,
    http: InternalMcpHttpServer,
    event_sink: Arc<TokioMutex<Option<Arc<dyn EventSink>>>>,
}

impl AppControlMcpServer {
    pub async fn start(
        db: Db,
        manager: Arc<AppControlManager>,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<Arc<Self>, String> {
        Self::start_with_acp(db, manager, Weak::new(), sink).await
    }

    pub async fn start_with_acp(
        db: Db,
        manager: Arc<AppControlManager>,
        acp_manager: Weak<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<Arc<Self>, String> {
        let event_sink = Arc::new(TokioMutex::new(sink));
        let sink_slot = Arc::clone(&event_sink);

        let http = InternalMcpHttpServer::start("App Control", move |target, body| {
            let db_clone = db.clone();
            let mgr_clone = Arc::clone(&manager);
            let acp_clone = Weak::clone(&acp_manager);
            let sink_clone = Arc::clone(&sink_slot);
            async move {
                let session_id = extract_session_id_from_request_target(&target);
                let sink = sink_clone.lock().await.clone();
                Some(
                    handle_jsonrpc(
                        &db_clone,
                        &mgr_clone,
                        &acp_clone,
                        sink.as_ref(),
                        session_id,
                        &body,
                    )
                    .await,
                )
            }
        })
        .await?;
        let port = http.port();

        Ok(Arc::new(Self {
            port,
            http,
            event_sink,
        }))
    }

    pub fn bearer_token(&self) -> &str {
        self.http.bearer_token()
    }

    pub async fn set_event_sink(&self, sink: Option<Arc<dyn EventSink>>) {
        let mut guard = self.event_sink.lock().await;
        *guard = sink;
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port)
    }

    pub fn url_for_session(&self, session_id: &str) -> String {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            self.url()
        } else {
            format!("http://127.0.0.1:{}/mcp?session_id={}", self.port, trimmed)
        }
    }
}

pub fn app_control_tool_definitions() -> Value {
    json!([
        {
            "name": "app_get_state",
            "description": "Read the current Helix UI shell state (theme, sidebar, layout, open sessions, projects, active modal, and active side panel).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "app_set_theme",
            "description": "Set or toggle the application color theme, built-in preset, custom theme, accent color, font size, or corner radius.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "theme": {
                        "type": "string",
                        "enum": ["light", "dark", "system", "toggle"],
                        "description": "Target color theme. 'system' follows OS prefers-color-scheme. Required unless 'customThemeId' is provided."
                    },
                    "preset": {
                        "type": "string",
                        "enum": [
                            "tron-grid",
                            "helix-oled",
                            "midnight-slate",
                            "tokyo-night",
                            "catppuccin-mocha",
                            "nord",
                            "high-contrast-dark",
                            "helix-paper",
                            "warm-alabaster",
                            "catppuccin-latte",
                            "rose-pine-dawn",
                            "high-contrast-light"
                        ],
                        "description": "Built-in theme preset ID."
                    },
                    "accentColor": {
                        "type": "string",
                        "enum": ["preset", "blue", "violet", "emerald", "amber", "rose", "cyan", "orange", "custom"],
                        "description": "Accent color swatch."
                    },
                    "fontSize": {
                        "type": "string",
                        "enum": ["compact", "default", "comfortable", "large"],
                        "description": "UI font size scale."
                    },
                    "cornerRadius": {
                        "type": "string",
                        "enum": ["sharp", "default", "rounded"],
                        "description": "UI corner radius preset."
                    },
                    "customThemeId": {
                        "type": "string",
                        "description": "Saved custom theme ID (e.g. 'custom-...')."
                    }
                }
            }
        },
        {
            "name": "app_set_sidebar",
            "description": "Open, close, toggle, or resize the left workspace sidebar.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "open": { "type": "boolean" },
                    "toggle": { "type": "boolean" },
                    "width": { "type": "integer", "minimum": 200, "maximum": 480 }
                }
            }
        },
        {
            "name": "app_set_layout",
            "description": "Change workspace pane layout mode and/or split ratios.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "layoutMode": { "type": "string", "enum": ["single", "split", "grid"] },
                    "splitColRatio": { "type": "number", "minimum": 20, "maximum": 80 },
                    "splitRowRatio": { "type": "number", "minimum": 20, "maximum": 80 }
                }
            }
        },
        {
            "name": "app_set_side_panel",
            "description": "Control the right-hand session side panel (open, close, toggle, switch/close tab, resize).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": {
                        "type": "string",
                        "description": "Target session ID (defaults to calling session, then focused session)."
                    },
                    "open": { "type": "boolean" },
                    "toggle": { "type": "boolean" },
                    "tab": {
                        "type": "string",
                        "enum": ["launcher", "files", "changes", "browser", "console", "log", "subagents"]
                    },
                    "closeTab": {
                        "type": "string",
                        "enum": ["files", "changes", "browser", "console", "log", "subagents"]
                    },
                    "width": { "type": "integer", "minimum": 300, "maximum": 960 }
                }
            }
        },
        {
            "name": "app_open_file",
            "description": "Open a workspace file in the session's Files side panel, optionally jumping to and highlighting a line range.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Relative or workspace file path to open."
                    },
                    "startLine": { "type": "integer", "minimum": 1 },
                    "endLine": { "type": "integer", "minimum": 1 },
                    "sessionId": { "type": "string" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "app_open_diff",
            "description": "Open the Changes (Diff Review) side panel and optionally scroll to/expand a specific file path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional file path to focus in the diff view."
                    },
                    "sessionId": { "type": "string" }
                }
            }
        },
        {
            "name": "app_set_teamwork_view",
            "description": "Control the teamwork drawer and chat/DAG canvas tab in a session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "drawerOpen": { "type": "boolean" },
                    "drawerTab": { "type": "string", "enum": ["board", "workers", "feed"] },
                    "canvasTab": { "type": "string", "enum": ["chat", "dag"] }
                }
            }
        },
        {
            "name": "app_navigate",
            "description": "Navigate between projects and sessions, open/tile/close session tabs, create a new chat, or rename a session. Supports fuzzy projectName and session title resolution.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "focus_session",
                            "tile_session",
                            "close_session",
                            "select_project",
                            "new_quick_chat",
                            "new_project_session",
                            "rename_session"
                        ]
                    },
                    "sessionId": { "type": "string", "description": "Session ID or fuzzy session title." },
                    "projectId": { "type": "string", "description": "Project ID or fuzzy project name." },
                    "projectName": { "type": "string", "description": "Optional fuzzy project name (for selecting a project or disambiguating a session title)." },
                    "title": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_open_modal",
            "description": "Open or dismiss a safe top-level modal dialog.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "modal": {
                        "type": "string",
                        "enum": [
                            "settings",
                            "command_palette",
                            "memory",
                            "usage_report",
                            "mcp_servers",
                            "create_project",
                            "backends",
                            "none"
                        ]
                    },
                    "settingsTab": {
                        "type": "string",
                        "enum": [
                            "chat",
                            "agents",
                            "secrets",
                            "memory",
                            "browser",
                            "appearance",
                            "navigation",
                            "shortcuts",
                            "about"
                        ]
                    }
                },
                "required": ["modal"]
            }
        },
        {
            "name": "app_get_settings",
            "description": "Read current frontend AppSettings and safe read-only shell preferences.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "app_update_settings",
            "description": "Update one or more safe frontend AppSettings boolean flags, or reset them to defaults.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "showThinking": { "type": "boolean" },
                    "showToolCalls": { "type": "boolean" },
                    "showFileDiffs": { "type": "boolean" },
                    "expandFileDiffsByDefault": { "type": "boolean" },
                    "autoScrollChat": { "type": "boolean" },
                    "compactMessages": { "type": "boolean" },
                    "autoOpenBrowserPanel": { "type": "boolean" },
                    "rememberOpenSessions": { "type": "boolean" },
                    "resetToDefaults": { "type": "boolean" }
                }
            }
        }
    ])
}

fn attachment_input_schema() -> Value {
    json!({
        "type": "array",
        "maxItems": 10,
        "description": "Optional files to attach (max 10, max 10 MiB per file). Each item must provide either 'path' (absolute local file path; the server reads and stores it) or 'id' (existing attachment store id). Optional 'name' and 'mimeType' override inferred values.",
        "items": {
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Absolute local file path to read and attach." },
                "id": { "type": "string", "description": "Existing attachment id to link." },
                "name": { "type": "string", "description": "Optional display/file name; defaults to the file name." },
                "mimeType": { "type": "string", "description": "Optional MIME type; inferred from the file extension when omitted." }
            }
        }
    })
}

pub fn app_control_workspace_tool_definitions() -> Value {
    let attachments_schema = attachment_input_schema();
    let mut tools = json!([
        {
            "name": "app_list_sessions",
            "description": "List Helix chat sessions with live running state and pending permission counts. Supports filtering by project, standalone/quick-chat, parent session, Captain children, search query, and age.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string", "description": "Project name or 'standalone' / 'quick chat'." },
                    "standalone": { "type": "boolean" },
                    "parentSessionId": { "type": "string", "description": "Filter to child sessions of a specific parent session ID." },
                    "childrenOnly": { "type": "boolean", "description": "When true, filter to child sessions created by the calling session." },
                    "query": { "type": "string" },
                    "olderThanDays": { "type": "integer", "minimum": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }
            }
        },
        {
            "name": "app_get_session_status",
            "description": "Inspect a session's live running state, resolved config (configOptions when includeConfigOptions=true, resolvedModel, activeModel, fallbackUsed, fallbackReason, originalModel, originalAgentConnectionId, fallbackDisabled, fallbackSkippedReason, fallbackSkippedDetail, resolvedMode, thoughtLevel/effortLevel, contextMode, contextPercent, permissionPolicy), completion state (completionState, completionError, failureCategory), pending action (pendingActionType, pendingActionId, pendingPermissions, pendingQuestions), streaming preview, lastAssistantMessage (up to 4,000 chars from the conclusion by default, or up to 24,000 chars untruncated when fullLastMessage=true), and compact recentMessages (default 10; set recentMessageLimit=0 to skip recent messages; omits role='changes' diffs and truncates verbose tool outputs by default; set includeChanges or includeToolOutputs to opt in). For remote-worker-bound sessions, live-state and config-catalog probes are best-effort with short timeouts and may add latency (up to ~5s each) when the worker is unreachable; persisted resolved values are used as fallback.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "query": { "type": "string" },
                    "title": { "type": "string" },
                    "projectName": { "type": "string" },
                    "messageLimit": { "type": "integer", "minimum": 0, "maximum": 50 },
                    "recentMessageLimit": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 50,
                        "description": "Maximum number of recentMessages to return (0 to 50, default 10; takes precedence over messageLimit). Set 0 to return an empty recentMessages list when only lastAssistantMessage is needed."
                    },
                    "includeConfigOptions": {
                        "type": "boolean",
                        "description": "Include the verbose configOptions model/mode/thought catalog array in the response (default true). Set false for leaner responses while still returning resolvedModel, activeModel, resolvedMode, and thoughtLevel."
                    },
                    "fullLastMessage": {
                        "type": "boolean",
                        "description": "When true, return the full untruncated lastAssistantMessage (up to 24,000 chars) instead of the ~4,000-char tail summary (default false)."
                    },
                    "includeChanges": {
                        "type": "boolean",
                        "description": "Include role='changes' git diff messages in recentMessages (default false)."
                    },
                    "includeToolOutputs": {
                        "type": "boolean",
                        "description": "Include verbose tool output payloads in recentMessages instead of compact summaries (default false)."
                    }
                }
            }
        },
        {
            "name": "app_get_session_config_options",
            "description": "Read the effective config option catalog (model choices, mode choices, thought/effort levels, context/compaction options) and resolved config values for a session. Read-only. For local sessions the catalog comes from the live/probed agent; for remote-worker-bound sessions it is probed from the bound worker agent and resolved values fall back to the session's persisted config if the worker is unreachable (the probe can add up to the probe timeout latency when the worker is offline).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "query": { "type": "string" },
                    "title": { "type": "string" },
                    "projectName": { "type": "string" }
                }
            }
        },
        {
            "name": "app_set_session_config_option",
            "description": "Change a Captain child session's model, permission/approval mode, thought/effort level, or context/compaction mode. Captain-scoped: only the calling Captain session may control its child sessions. Validates 'configId' and 'value' against the agent's advertised config options; rejects unknown options or invalid enum values via MCP isError. Applies the change live when connected (or via the bound remote worker when the session is remote-bound), stores an override for idle sessions/next connect only after success, and returns updated configOptions. A rejected live change is not persisted. For an idle remote session, the override is sent when the remote session is next dispatched; a rejection at worker-side dispatch may leave the local override in place. Setting contextMode changes the session's pending context transfer mode; it is consumed by the next non-slash prompt and its resolved value remains reported.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Target child session ID." },
                    "configId": { "type": "string", "description": "Config option selector (e.g. 'model', 'mode', 'thought', 'effort', 'contextMode') or advertised option id." },
                    "value": { "type": "string", "description": "New value (choice value/name or one of recent/full/compacted/fresh for contextMode)." }
                },
                "required": ["sessionId", "configId", "value"]
            }
        },
        {
            "name": "app_create_session",
            "description": "Create a new project or standalone quick-chat session, optionally creating an isolated git worktree, selecting agent/model/mode/thought/context config, linking to a parent Captain session, dispatching an initial prompt, and/or focusing it in the UI. Config arguments are validated up-front against the agent's advertised config options and rejected via MCP isError when invalid. Agent precedence for Captain callers: explicit agentId/agentName > saved Captain child default agent > the Captain session's current agent > project default agent > global default agent. Optional 'attachments' (max 10) attaches files to the initial prompt: items with 'path' (absolute local file path, read and stored by the server, max 10 MiB per file) or 'id' (existing attachment store id), with optional 'name' and 'mimeType' inferred from the file when omitted. Invalid attachments are rejected before the session is created. For remote-worker sessions, create-time config validation currently uses the local/probed agent catalog rather than the remote worker agent.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "standalone": { "type": "boolean" },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "title": { "type": "string" },
                    "agentId": { "type": "string", "description": "Optional agent connection ID. Overrides the saved Captain child default and Captain-agent inheritance." },
                    "agentName": { "type": "string", "description": "Optional agent connection name (same precedence as agentId)." },
                    "model": { "type": "string", "description": "Optional ACP model override for the new session (validated against advertised model choices)." },
                    "mode": { "type": "string", "description": "Optional ACP permission/approval mode override (validated against advertised mode choices)." },
                    "thoughtLevel": { "type": "string", "description": "Optional reasoning/thought level override (validated against advertised choices)." },
                    "effortLevel": { "type": "string", "description": "Alias for thoughtLevel." },
                    "configOptions": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Optional map of additional provider-specific ACP config option overrides (e.g. Devin org_id, repos, playbook_id, snapshot_id, max_acu_limit, or Hermes options)." },
                    "contextMode": { "type": "string", "enum": ["recent", "full", "compacted", "fresh"], "description": "Optional context transfer mode stored on the session and used for the next prompt/session open when context has not yet been sent. For remote-worker sessions, create-time model/mode/thought validation still uses the local/probed agent catalog." },
                    "useWorktree": { "type": "boolean", "description": "When true, create an isolated git worktree for the new session before dispatching the prompt." },
                    "lightweight": { "type": "boolean", "description": "When true, create a lightweight async helper session (session_kind='helper') for quick research, triage, or orchestration. Forces useWorktree=false, does not consume a local coding workstream slot (subject to a separate helper concurrency cap), wakes Captain on completion, and auto-archives out of Active Workstreams when finished." },
                    "branchName": { "type": "string", "description": "Optional git branch name when useWorktree is true." },
                    "workerNodeId": { "type": "string", "description": "Optional remote worker node ID or name to run this session on a remote worker." },
                    "workerNodeName": { "type": "string", "description": "Optional remote worker node name (alias for workerNodeId)." },
                    "parentSessionId": { "type": "string", "description": "Optional parent session ID. Automatically set to the calling Captain session when omitted." },
                    "prompt": { "type": "string" },
                    "attachments": attachments_schema.clone(),
                    "focus": { "type": "boolean" },
                    "includeConfigOptions": {
                        "type": "boolean",
                        "description": "Include the full configOptions catalog array in the response (default true). Set false for leaner responses while still returning resolvedModel, resolvedMode, thoughtLevel, and session."
                    }
                }
            }
        },
        {
            "name": "app_send_prompt",
            "description": "Send a prompt asynchronously to another Helix session (cannot target the calling session itself). By default the prompt waits behind any running turn. Set interrupt=true to cancel the active turn and deliver the prompt immediately. Optional 'attachments' (max 10) attaches files to the prompt: items with 'path' (absolute local file path, read and stored by the server, max 10 MiB per file) or 'id' (existing attachment store id), with optional 'name' and 'mimeType' inferred from the file when omitted. Invalid attachments are rejected before the prompt is persisted or dispatched.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "query": { "type": "string" },
                    "title": { "type": "string" },
                    "projectName": { "type": "string" },
                    "prompt": { "type": "string" },
                    "attachments": attachments_schema,
                    "focus": { "type": "boolean" },
                    "interrupt": {
                        "type": "boolean",
                        "description": "Default false: queue the prompt behind any running turn. true: cancel the active turn and send the prompt immediately (not supported for remote-worker-bound sessions)."
                    }
                },
                "required": ["prompt"]
            }
        },
        {
            "name": "app_answer_question",
            "description": "Answer a pending ask_question prompt in another Helix session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "query": { "type": "string" },
                    "title": { "type": "string" },
                    "projectName": { "type": "string" },
                    "answer": { "type": "string" },
                    "focus": { "type": "boolean" }
                },
                "required": ["answer"]
            }
        },
        {
            "name": "app_cancel_session",
            "description": "Cancel an in-flight turn in another Helix session. Requires explicit user approval via inline permission card.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "query": { "type": "string" },
                    "title": { "type": "string" },
                    "projectName": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }
        },
        {
            "name": "app_delete_sessions",
            "description": "Delete one or multiple Helix sessions (bulk cleanup). Cannot target the calling session; shows a single inline approval card listing all targets.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "sessionIds": {
                        "type": "array",
                        "items": { "type": "string" }
                    },
                    "projectName": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }
        }
    ]);
    let extra_workspace_tools = json!([
        {
            "name": "app_list_projects",
            "description": "List Helix projects with working directory, default agent, MCP server IDs, memory settings, and session counts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" }
                }
            }
        },
        {
            "name": "app_manage_project",
            "description": "Create, update, configure (MCP servers/memory/default agent), or delete a Helix project. Deleting requires inline user approval.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["create", "update", "update_config", "delete"]
                    },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "instructions": { "type": "string" },
                    "workingDir": { "type": "string" },
                    "defaultAgentId": { "type": ["string", "null"] },
                    "defaultAgentName": { "type": "string" },
                    "mcpServerIds": {
                        "type": "array",
                        "items": { "type": "string" }
                    },
                    "memoryEnabled": { "type": "boolean" },
                    "memoryProvider": { "type": ["string", "null"] },
                    "memoryBankId": { "type": ["string", "null"] },
                    "worktreeBaseBranch": {
                        "type": ["string", "null"],
                        "description": "Base Git branch/ref for new session worktrees (e.g. 'main', 'develop', or 'origin/develop'). Empty or null auto-detects origin/HEAD."
                    },
                    "reason": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_list_custom_themes",
            "description": "List saved Helix custom themes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" }
                }
            }
        },
        {
            "name": "app_manage_custom_theme",
            "description": "Save (create/update), delete (with inline approval), or apply a custom theme.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["save", "delete", "apply"]
                    },
                    "themeId": { "type": "string" },
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "polarity": { "type": "string", "enum": ["dark", "light"] },
                    "basePresetId": { "type": "string" },
                    "overrides": { "type": "object" },
                    "glass": { "type": ["object", "null"] },
                    "apply": { "type": "boolean" },
                    "reason": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_get_backend_settings",
            "description": "Read backend terminal shell config (plus detected shells), storage retention config, browser config, and memory config (secrets masked).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "app_update_backend_settings",
            "description": "Update backend terminal, storage retention, browser, or memory settings. Never permitted to modify app_control or secrets_access.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "terminal": { "type": "object" },
                    "storageRetention": { "type": "object" },
                    "browser": { "type": "object" },
                    "memory": { "type": "object" }
                }
            }
        },
        {
            "name": "app_list_macros_and_skills",
            "description": "List chat macros, project skills, and agent SKILL.md skills.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["all", "macro", "project_skill", "agent_skill"]
                    },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "query": { "type": "string" }
                }
            }
        },
        {
            "name": "app_manage_macro_or_skill",
            "description": "Create, update, or delete (with inline approval) a chat macro, project skill, or agent skill.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["macro", "project_skill", "agent_skill"]
                    },
                    "action": {
                        "type": "string",
                        "enum": ["create", "update", "delete"]
                    },
                    "id": { "type": "string" },
                    "trigger": { "type": "string" },
                    "description": { "type": "string" },
                    "template": { "type": "string" },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "name": { "type": "string" },
                    "content": { "type": "string" },
                    "body": { "type": "string" },
                    "scope": { "type": "string", "enum": ["global", "project"] },
                    "license": { "type": "string" },
                    "compatibility": { "type": "string" },
                    "allowedTools": { "type": "string" },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "metadata": { "type": "object" },
                    "disableModelInvocation": { "type": "boolean" },
                    "originalName": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["kind", "action"]
            }
        },
        {
            "name": "app_list_mcp_servers",
            "description": "List configured MCP servers (env var, header, and OAuth client secrets are masked), including OAuth 2.1 connection status for OAuth-enabled HTTP servers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" }
                }
            }
        },
        {
            "name": "app_manage_mcp_server",
            "description": "Create, update, or delete an MCP server (require inline user approval), assign MCP servers to a project, or start/disconnect OAuth 2.1 login for an HTTP MCP server. For stdio, config is { command, args?, env? }. For http, config is { url, headers?, oauth?: { enabled: true, clientId?, clientSecret?, scopes? } } — setting oauth.enabled=true uses automatic OAuth 2.1 discovery & Dynamic Client Registration via Helix's local OAuth proxy.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "create",
                            "update",
                            "delete",
                            "assign_project",
                            "connect_oauth",
                            "disconnect_oauth"
                        ]
                    },
                    "serverId": { "type": "string" },
                    "id": { "type": "string" },
                    "serverName": { "type": "string" },
                    "name": { "type": "string" },
                    "transport": { "type": "string", "enum": ["stdio", "http"] },
                    "config": {
                        "type": ["object", "string"],
                        "description": "MCP server config JSON. stdio: { command, args, env }. http: { url, headers, oauth?: { enabled: true, clientId?, clientSecret?, scopes? } }."
                    },
                    "enabledByDefault": { "type": "boolean" },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "mcpServerIds": { "type": "array", "items": { "type": "string" } },
                    "redirectUri": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_list_agents",
            "description": "List configured agent connections (env var secrets are masked). Each agent includes availableModels and availableModes (choice value lists) plus configOptions from the probed ACP catalog; arrays are empty when the agent has not been probed yet.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" }
                }
            }
        },
        {
            "name": "app_manage_agent",
            "description": "Create, update, or delete an agent connection (all require inline user approval).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["create", "update", "delete"]
                    },
                    "agentId": { "type": "string" },
                    "id": { "type": "string" },
                    "agentName": { "type": "string" },
                    "name": { "type": "string" },
                    "transport": { "type": "string", "enum": ["stdio", "websocket", "http"] },
                    "config": { "type": ["object", "string"] },
                    "defaultConfigOptions": { "type": ["object", "string"] },
                    "setDefault": { "type": "boolean" },
                    "reason": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_check_for_update",
            "description": "Read-only check for a Helix app or server update using the host's configured updater (Tauri desktop updater or helix-server release manifest). Returns currentVersion, latestVersion, updateAvailable, selfUpdateSupported, target ('desktop' or 'server'), platform, installerMechanism, releaseNotes, and releaseDate. Has no side effects; never downloads or installs anything.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "app_install_update_and_restart",
            "description": "Install the pending Helix app/server update and restart/relaunch. Defaults to a dry run when confirm is false/omitted: returns the plan (target, installer mechanism, running version, target version, release notes, and active work — running sessions, Teamwork runs, running/queued tasks, queued workstreams, pending permission sessions — that would be interrupted) without downloading or installing. Confirm semantics: real install requires confirm:true, rejects a mismatched 'version', and refuses to kill active work unless force:true (proceed anyway) or waitForIdle:true (queue the job and wait until active work drains) is set. On success the job is persisted in SQLite with an append-only log (download → verify → install → restart); after relaunch the job is reconciled against the running version and reports old → new plus relaunch outcome. Unsupported builds/hosts return SELF_UPDATE_UNSUPPORTED. Poll job state with app_get_update_job or schedule a wakeup with a checkCommand on the job status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "confirm": {
                        "type": "boolean",
                        "description": "Explicit opt-in to actually download, install, and restart. When false or omitted the call is a dry run that only reports the plan."
                    },
                    "version": {
                        "type": "string",
                        "description": "Optional expected target version (e.g. '0.1.150'). Rejected with VERSION_MISMATCH when it does not match the available update."
                    },
                    "force": {
                        "type": "boolean",
                        "description": "Proceed even if active work (running sessions, Teamwork runs, running tasks, queued workstreams, pending permissions) would be interrupted. Cannot be combined with waitForIdle."
                    },
                    "waitForIdle": {
                        "type": "boolean",
                        "description": "If active work is present, persist the job in waiting_for_idle and install automatically once active work drains instead of refusing or forcing. Cannot be combined with force."
                    }
                }
            }
        },
        {
            "name": "app_get_update_job",
            "description": "Read a persisted app/server update job and its append-only log (plan → running → downloading → verifying → installing → restarting → completed/failed/interrupted). Safe to call after the app relaunches: stale in-progress jobs from the previous process are reconciled against the current version (old → new reported, relaunch outcome verified). Defaults to the most recent job.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "jobId": {
                        "type": "string",
                        "description": "Optional update job ID. Omit to inspect the most recent job."
                    },
                    "includeLog": {
                        "type": "boolean",
                        "description": "Include the append-only log entries (default true)."
                    }
                }
            }
        }
    ]);
    if let (Some(arr), Some(more)) = (tools.as_array_mut(), extra_workspace_tools.as_array()) {
        arr.extend(more.iter().cloned());
    }
    if let (Some(arr), Some(tq)) = (
        tools.as_array_mut(),
        app_control_task_queue_tool_definitions().as_array(),
    ) {
        arr.extend(tq.iter().cloned());
    }
    if let (Some(arr), Some(ext)) = (
        tools.as_array_mut(),
        app_control_extended_tool_definitions().as_array(),
    ) {
        arr.extend(ext.iter().cloned());
    }
    tools
}

pub fn app_control_task_queue_tool_definitions() -> Value {
    let mut items: Vec<Value> = Vec::new();
    items.extend(
        json!([
            {
                "name": "app_enqueue_task",
            "description": "Enqueue a background task in a project's task queue.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Target project ID or fuzzy project name." },
                    "projectName": { "type": "string", "description": "Target project name." },
                    "title": { "type": "string", "description": "Short task title (max 200 chars)." },
                    "prompt": { "type": "string", "description": "Detailed task instructions/prompt for the agent." },
                    "description": { "type": "string", "description": "Optional brief description." },
                    "priority": { "type": "integer", "minimum": -100, "maximum": 100 },
                    "executionMode": { "type": "string", "enum": ["prompt", "teamwork"] },
                    "agentId": { "type": "string" },
                    "agentName": { "type": "string" },
                    "useWorktree": { "type": "boolean" }
                },
                "required": ["title", "prompt"]
            }
        },
        {
            "name": "app_list_tasks",
            "description": "List tasks in project task queues, optionally filtered by project and/or status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "status": {
                        "type": "string",
                        "enum": ["queued", "running", "needs_review", "done", "failed", "cancelled"]
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }
            }
        },
        {
            "name": "app_cancel_task",
            "description": "Cancel a queued or running task by task ID.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "ID of the task to cancel." }
                },
                "required": ["taskId"]
            }
        }
        ])
        .as_array()
        .cloned()
        .unwrap_or_default(),
    );
    items.push(json!({
        "name": "app_start_teamwork",
            "description": "Start a multi-agent Agent Teamwork run on a new or existing child session (automatically linked to the calling Captain session). Supports Auto Team mode (where the Planner designs tailored roles and DAG and can assign specific roles/tasks to remote worker nodes like a Linux worker) or explicit role definitions with per-role targetNodeId. When creating a new session from a Captain, the planner/default agent follows: explicit agentId/agentName > saved Captain child default agent > the Captain session's current agent > project default agent > global default agent (existing-session runs keep the session's agent).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "goal": { "type": "string", "description": "Detailed goal prompt for the Teamwork orchestrator/planner." },
                    "sessionId": { "type": "string", "description": "Optional existing session ID to start Teamwork on. Omit to create a new child session." },
                    "projectId": { "type": "string", "description": "Target project ID when creating a new session." },
                    "projectName": { "type": "string", "description": "Target project name when creating a new session." },
                    "title": { "type": "string", "description": "Optional title for the new Teamwork session." },
                    "agentId": { "type": "string", "description": "Optional agent connection ID for the planner/default roles. Overrides the saved Captain child default and Captain-agent inheritance (new-session runs)." },
                    "agentName": { "type": "string", "description": "Optional agent connection name (same precedence as agentId)." },
                    "model": { "type": "string", "description": "Optional model override." },
                    "mode": { "type": "string", "description": "Optional ACP permission/approval mode override." },
                    "thoughtLevel": { "type": "string", "description": "Optional reasoning/thought level override." },
                    "effortLevel": { "type": "string", "description": "Alias for thoughtLevel." },
                    "configOptions": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Optional map of additional provider-specific ACP config option overrides." },
                    "workerNodeId": { "type": "string", "description": "Optional remote worker node ID or name to run the entire Teamwork session remotely. Omit when only specific roles/tasks should run on a remote worker." },
                    "workerNodeName": { "type": "string", "description": "Optional remote worker node name (alias for workerNodeId)." },
                    "autoTeam": { "type": "boolean", "description": "When true (default), Auto Team designs tailored worker roles and DAG automatically (including assigning remote worker nodes when requested in the goal)." },
                    "autoRunPlan": { "type": "boolean", "description": "When true (default), automatically begin executing the DAG once planning completes; set false to pause in awaiting_approval." },
                    "presetId": { "type": "string", "description": "Optional team preset ID when autoTeam is false." },
                    "roles": {
                        "type": "array",
                        "description": "Optional explicit worker roles (or overrides) with optional targetNodeId per role.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "role": { "type": "string" },
                                "label": { "type": "string" },
                                "instructions": { "type": "string" },
                                "targetNodeId": { "type": "string", "description": "Remote worker node ID or name for this role." },
                                "agentId": { "type": "string" },
                                "model": { "type": "string" },
                                "mode": { "type": "string" },
                                "thoughtLevel": { "type": "string" },
                                "effortLevel": { "type": "string" }
                            },
                            "required": ["role", "label"]
                        }
                    },
                    "maxParallelWorkers": { "type": "integer", "minimum": 1, "maximum": 8 },
                    "maxRetries": { "type": "integer", "minimum": -1, "maximum": 50 },
                    "autoApproveWorkers": { "type": "boolean" },
                    "autoMergeWorktrees": { "type": "boolean" },
                    "parentSessionId": { "type": "string" },
                    "focus": { "type": "boolean" }
                },
                "required": ["goal"]
            }
        }));
    items.extend(
        json!([
        {
            "name": "app_get_teamwork_status",
            "description": "Inspect a Teamwork run's orchestrator status, roles (including remote worker node assignments), topological DAG stages, per-task status/summaries, board notes, and optionally a specific worker's recent messages.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "runId": { "type": "string", "description": "Teamwork run ID." },
                    "sessionId": { "type": "string", "description": "Session ID hosting the Teamwork run (resolves latest run when runId is omitted)." },
                    "includeNotes": { "type": "boolean", "description": "Include recent shared board notes (default true)." },
                    "includeWorkerMessages": { "type": "string", "description": "Optional taskKey (e.g. 'T2') or task ID to also fetch recent messages from that worker session." }
                }
            }
        },
        {
            "name": "app_manage_teamwork",
            "description": "Manage a live Teamwork run: approve an awaiting_approval plan, cancel the run, retry/reassign a task (including changing its targetNodeId), skip a task, post a shared board note, update run config, or steer/query the main Teamwork orchestrator.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "runId": { "type": "string", "description": "Teamwork run ID." },
                    "sessionId": { "type": "string", "description": "Session ID hosting the Teamwork run (resolves latest run when runId is omitted)." },
                    "action": {
                        "type": "string",
                        "enum": ["approve_plan", "cancel", "retry_task", "skip_task", "post_note", "update_config", "steer_orchestrator"]
                    },
                    "taskKey": { "type": "string", "description": "Task key (e.g. 'T2') or task ID for retry_task / skip_task." },
                    "feedback": { "type": "string", "description": "Steering feedback/instructions for retry_task." },
                    "reason": { "type": "string", "description": "Optional reason for skip_task / cancel." },
                    "resetDownstream": { "type": "boolean", "description": "For retry_task: also reset downstream dependent tasks." },
                    "assignedRole": { "type": "string", "description": "For retry_task: optional role override." },
                    "targetNodeId": { "type": "string", "description": "For retry_task: optional remote worker node ID or name override (use 'local' to clear)." },
                    "agentId": { "type": "string", "description": "For retry_task: optional agent override." },
                    "model": { "type": "string", "description": "For retry_task: optional model override." },
                    "content": { "type": "string", "description": "Note body for post_note." },
                    "prompt": { "type": "string", "description": "Prompt/question to send to the main Teamwork orchestrator for steer_orchestrator." },
                    "maxParallelWorkers": { "type": "integer", "minimum": 1, "maximum": 8 },
                    "maxRetries": { "type": "integer", "minimum": -1, "maximum": 50 },
                    "autoMergeWorktrees": { "type": "boolean" }
                },
                "required": ["action"]
            }
        }
        ])
        .as_array()
        .cloned()
        .unwrap_or_default(),
    );
    Value::Array(items)
}

pub fn app_control_extended_tool_definitions() -> Value {
    let mut items: Vec<Value> = Vec::new();
    items.extend(
        json!([
        {
            "name": "app_get_inbox",
            "description": "Inspect the global Inbox & Needs Attention queue across all projects: summary counts, pending permission approvals, unanswered agent questions, and unread notifications.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID filter." },
                    "projectName": { "type": "string", "description": "Optional project name filter." },
                    "includeReadNotifications": { "type": "boolean", "description": "Include already-read notifications (default false)." }
                }
            }
        },
        {
            "name": "app_manage_inbox",
            "description": "Triage Inbox items: snooze/unsnooze a session, mark notifications read, dismiss notifications, or dismiss/restore/clear Needs Attention action items.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "snooze",
                            "unsnooze",
                            "mark_notification_read",
                            "mark_all_notifications_read",
                            "dismiss_notification",
                            "dismiss_all_notifications",
                            "dismiss_action_item",
                            "restore_action_item",
                            "clear_dismissed_action_items"
                        ]
                    },
                    "sessionId": { "type": "string", "description": "Session ID for snooze / unsnooze." },
                    "snoozeMinutes": { "type": "integer", "minimum": 1, "maximum": 43200, "description": "Minutes from now to snooze the session (default 60)." },
                    "snoozeUntil": { "type": "string", "description": "Optional RFC3339 timestamp to snooze until (overrides snoozeMinutes)." },
                    "notificationId": { "type": "string", "description": "Notification ID for mark_notification_read / dismiss_notification." },
                    "itemId": { "type": "string", "description": "Action item ID (e.g. 'question:<sessionId>:<messageId>', 'teamwork:<taskId>', 'task_review:<taskId>', 'perm:<requestId>', 'notif:<notificationId>') for dismiss_action_item / restore_action_item." },
                    "projectId": { "type": "string", "description": "Optional project filter for mark_all_notifications_read / dismiss_all_notifications." }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_list_automations",
            "description": "List scheduled/webhook Automations (optionally filtered by project) and optionally recent execution runs for a specific automation.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "automationId": { "type": "string", "description": "Optional automation ID to include recent runs." },
                    "runsLimit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }
        },
        {
            "name": "app_manage_automation",
            "description": "Create, update, enable/disable, delete, or immediately trigger an Automation (scheduled cron job or webhook, running locally or on a remote worker, in prompt, teamwork, or enqueue_task mode).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["create", "update", "toggle", "delete", "trigger_now"] },
                    "automationId": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "prompt": { "type": "string", "description": "Prompt template to run when triggered." },
                    "cronExpression": { "type": "string", "description": "5-field cron expression (e.g. '0 9 * * 1-5')." },
                    "timezone": { "type": "string", "description": "IANA timezone (default 'UTC')." },
                    "executionMode": { "type": "string", "enum": ["prompt", "teamwork", "enqueue_task"] },
                    "teamPresetId": { "type": "string" },
                    "agentId": { "type": "string" },
                    "agentName": { "type": "string" },
                    "configOptions": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "Optional map of ACP config option overrides for the run (e.g. model, thought/effort level, provider-specific options). For executionMode 'enqueue_task', queuedTaskExecutionMode ('prompt' or 'teamwork') selects the queued task's execution mode."
                    },
                    "targetNodeId": { "type": "string", "description": "Optional remote worker node ID or name (use 'local' to clear)." },
                    "useWorktree": { "type": "boolean" },
                    "permissionPolicy": {
                        "type": "string",
                        "enum": ["allow-all", "read-only", "deny-all"],
                        "description": "Headless permission policy enforced during automation runs ('allow-all', 'read-only', or 'deny-all'; defaults to 'read-only' on create)."
                    },
                    "enabled": { "type": "boolean" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_get_session_git",
            "description": "Inspect git state for a session: current branch, changed files/diff, and optionally project git branches.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "includeDiff": { "type": "boolean", "description": "Include file diff entries (default true)." },
                    "includeBranches": { "type": "boolean", "description": "Include project git branches (default false)." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "app_manage_session_git",
            "description": "Perform git/worktree operations on a session or teamwork task: commit changes, push branch, remove worktree, or merge a teamwork task's worktree branch.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["commit", "push", "remove_worktree", "merge_teamwork_worktree"] },
                    "sessionId": { "type": "string" },
                    "taskId": { "type": "string", "description": "Teamwork task ID for merge_teamwork_worktree." },
                    "message": { "type": "string", "description": "Commit message for commit." },
                    "branch": { "type": "string", "description": "Optional branch name for push." }
                },
                "required": ["action"]
            }
        }
        ])
        .as_array()
        .cloned()
        .unwrap_or_default(),
    );
    items.extend(
        json!([
        {
            "name": "app_manage_task_queue",
            "description": "Manage project Task Queues: approve a needs_review task (optionally merging its worktree), retry a failed/cancelled task, or pause/resume all task queues.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["approve", "retry", "pause_all", "resume_all"] },
                    "taskId": { "type": "string" },
                    "mergeWorktree": { "type": "boolean", "description": "For approve: merge the task's worktree branch (default true)." }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_search_sessions",
            "description": "Full-text search across past Helix sessions/messages and list available session tags.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query across session titles and messages." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "includeTags": { "type": "boolean", "description": "Also return all workspace tags (default true)." }
                },
                "required": ["query"]
            }
        },
        {
            "name": "app_manage_session",
            "description": "Organize or transform an existing session: fork from here (or a message), pin/unpin, add/remove a tag, hand off the session to a different remote worker node (or back to local), trigger /compact on a session whose agent advertises it, or switch the session to a different agent connection in place (keeping its worktree and taking over via handoff context). 'compact' and 'switch_agent' are Captain-scoped (calling Captain, child target only) and local-only (remote-worker-bound sessions are not supported and return an actionable error naming the worker); compact blocks/awaits the full /compact prompt turn inside the MCP call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["fork", "pin", "unpin", "add_tag", "remove_tag", "handoff_worker", "compact", "switch_agent"] },
                    "sessionId": { "type": "string" },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate session lookup." },
                    "upToMessageId": { "type": "string", "description": "Optional message ID for fork." },
                    "tagName": { "type": "string", "description": "Tag name (created if missing on add_tag)." },
                    "tagColor": { "type": "string", "description": "Optional hex/named color when creating a new tag." },
                    "workerNodeId": { "type": "string", "description": "Target remote worker node ID or name for handoff_worker (use 'local' to move back to local)." },
                    "workerNodeName": { "type": "string", "description": "Alias for workerNodeId." },
                    "agentConnectionId": { "type": "string", "description": "Target agent connection ID for switch_agent." },
                    "agentName": { "type": "string", "description": "Target agent connection name for switch_agent." },
                    "contextMode": { "type": "string", "enum": ["recent", "full", "compacted", "fresh"], "description": "Optional handoff context mode for switch_agent (default 'recent')." }
                },
                "required": ["action", "sessionId"]
            }
        },
        {
            "name": "app_get_usage_and_quotas",
            "description": "Fetch Helix token/cost usage report and live provider quotas (Claude, Codex, Gemini, etc.).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "timeframe": { "type": "string", "enum": ["24h", "7d", "30d", "all"], "description": "Usage report timeframe (default '7d')." },
                    "includeQuotas": { "type": "boolean", "description": "Include provider quota snapshots (default true)." },
                    "forceRefreshQuotas": { "type": "boolean", "description": "Bypass quota cache (default false)." }
                }
            }
        },
        {
            "name": "app_list_team_presets",
            "description": "List saved Teamwork team presets (global and/or project-scoped).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" }
                }
            }
        },
        {
            "name": "app_manage_team_preset",
            "description": "Create or delete a reusable Teamwork team preset (including per-role remote worker node targets).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["create", "delete"] },
                    "presetId": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "roles": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "role": { "type": "string" },
                                "label": { "type": "string" },
                                "instructions": { "type": "string" },
                                "targetNodeId": { "type": "string" },
                                "agentId": { "type": "string" },
                                "model": { "type": "string" },
                                "mode": { "type": "string" },
                                "thoughtLevel": { "type": "string" },
                                "effortLevel": { "type": "string" }
                            },
                            "required": ["role", "label"]
                        }
                    },
                    "maxParallelWorkers": { "type": "integer", "minimum": 1, "maximum": 8 },
                    "maxRetries": { "type": "integer", "minimum": -1, "maximum": 50 },
                    "autoRunPlan": { "type": "boolean" },
                    "autoApproveWorkers": { "type": "boolean" },
                    "autoMergeWorktrees": { "type": "boolean" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_list_workflows",
            "description": "List available Helix Workflows with precedence (Repo > Workspace > Built-in Blueprints) and optional project, sourceKind, category, or search query filtering. Set allProjects to true to list repo workflows from every non-archived project with a working directory plus workspace and built-in workflows; allProjects cannot be combined with projectId or projectName.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "allProjects": { "type": "boolean", "description": "List repo workflows from all non-archived projects with a working directory plus workspace and built-in workflows. Cannot be combined with projectId or projectName." },
                    "sourceKind": { "type": "string", "enum": ["repo", "workspace", "builtin"] },
                    "category": { "type": "string" },
                    "query": { "type": "string" },
                    "includeShadowed": { "type": "boolean", "description": "Include lower-precedence shadowed workflows (default true)." }
                }
            }
        },
        {
            "name": "app_get_workflow",
            "description": "Fetch a single Helix Workflow record (summary, raw YAML/Markdown content, and parsed WorkflowDefinition) by workflowId (e.g. 'repo:feature-ship', 'workspace:<uuid>', 'builtin:feature-ship') or bare slug.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workflowId": { "type": "string" },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" }
                },
                "required": ["workflowId"]
            }
        },
        {
            "name": "app_validate_workflow",
            "description": "Validate raw Helix Workflow YAML or Markdown content and return structured schema, DAG, check, loop, and input/output diagnostics plus persisted agent-catalog checks for explicit agent/model bindings (pass projectId/projectName to resolve project default agent context).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rawContent": { "type": "string" },
                    "format": { "type": "string", "enum": ["yaml", "yml", "markdown", "md"] },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" }
                },
                "required": ["rawContent"]
            }
        },
        {
            "name": "app_manage_workflow",
            "description": "Save (create/update), delete, or fork a Helix Workflow in Repo (.helix/workflows/) or Workspace scope.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["save", "delete", "fork"] },
                    "targetScope": { "type": "string", "enum": ["repo", "workspace"] },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "workflowId": { "type": "string" },
                    "sourceWorkflowId": { "type": "string" },
                    "slug": { "type": "string" },
                    "format": { "type": "string", "enum": ["yaml", "yml", "markdown", "md"] },
                    "rawContent": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "app_start_workflow",
            "description": "Start a declarative Helix Workflow run directly on top of the Teamwork DAG runtime (compiling stages and deterministic shell checks without a planner turn) on a new or existing child session (automatically linked to the calling Captain session).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workflowId": { "type": "string", "description": "Workflow ID (e.g. 'repo:feature-ship', 'workspace:<uuid>', 'builtin:feature-ship') or bare slug." },
                    "inputs": { "type": "object", "description": "Optional workflow launch input values keyed by input name." },
                    "sessionId": { "type": "string", "description": "Optional existing session ID to start the workflow on. Omit to create a new child session." },
                    "projectId": { "type": "string", "description": "Optional target project ID (also used to resolve repo-scoped workflows)." },
                    "projectName": { "type": "string", "description": "Optional target project name when creating a new session or resolving repo-scoped workflows." },
                    "presetId": { "type": "string", "description": "Optional Team Preset ID, name, or slug override for agent role bindings." },
                    "workerNodeId": { "type": "string", "description": "Optional remote worker node ID or name override (use 'local' to force local execution)." },
                    "workerNodeName": { "type": "string", "description": "Optional remote worker node name (alias for workerNodeId)." },
                    "goalOverride": { "type": "string", "description": "Optional goal override applied to the workflow's primary input or synthesized goal prompt." },
                    "agentConnectionId": { "type": "string", "description": "Optional agent connection ID (or name) override for agent steps." },
                    "agentId": { "type": "string", "description": "Alias for agentConnectionId." },
                    "agentName": { "type": "string", "description": "Optional agent connection name override." },
                    "model": { "type": "string", "description": "Optional model override merged into configOptions." },
                    "mode": { "type": "string", "description": "Optional ACP permission/approval mode override merged into configOptions." },
                    "thoughtLevel": { "type": "string", "description": "Optional reasoning/thought level override merged into configOptions." },
                    "effortLevel": { "type": "string", "description": "Alias for thoughtLevel." },
                    "configOptions": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Optional map of ACP config option overrides." },
                    "title": { "type": "string", "description": "Optional title for the new workflow session when sessionId is omitted." },
                    "parentSessionId": { "type": "string", "description": "Optional parent session ID when creating a new child session." },
                    "focus": { "type": "boolean", "description": "When true, focus the workflow session in the UI." }
                },
                "required": ["workflowId"]
            }
        },
        {
            "name": "app_resolve_workflow_gate",
            "description": "Resolve a paused durable workflow human_gate step atomically and idempotently (approve to continue, request_changes/rework with optional steering note and routeTo target, or abort to cancel the run).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "runId": { "type": "string", "description": "Teamwork/workflow run ID containing the paused human_gate task." },
                    "taskId": { "type": "string", "description": "Task ID of the paused human_gate step." },
                    "decision": { "type": "string", "enum": ["approve", "request_changes", "rework", "abort"], "description": "Human gate resolution decision." },
                    "note": { "type": "string", "description": "Optional steering note or approval/abort comment." },
                    "routeTo": { "type": "string", "description": "Optional upstream step ID (taskKey) override when decision is request_changes/rework." }
                },
                "required": ["runId", "taskId", "decision"]
            }
        },
        {
            "name": "app_sync_project_worker",
            "description": "Inspect project-to-remote-worker mappings or preview/push/pull a project workspace to/from a remote worker node.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list_mappings", "preview", "push", "pull"] },
                    "projectId": { "type": "string" },
                    "projectName": { "type": "string" },
                    "workerNodeId": { "type": "string" },
                    "workerNodeName": { "type": "string" },
                    "direction": { "type": "string", "enum": ["push", "pull"], "description": "Sync direction for preview (default 'push')." },
                    "remoteWorkingDir": { "type": "string" }
                },
                "required": ["action"]
            }
        }
        ])
        .as_array()
        .cloned()
        .unwrap_or_default(),
    );
    items.push(json!({
        "name": "app_manage_workflow_webhooks",
        "description": "Create, list, update, delete, rotate secrets, inspect deliveries, or replay deliveries for inbound and outbound Helix Workflow webhooks.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "create_inbound",
                        "list_inbound",
                        "update_inbound",
                        "delete_inbound",
                        "rotate_inbound_secret",
                        "list_inbound_deliveries",
                        "get_inbound_delivery",
                        "replay_delivery",
                        "create_outbound",
                        "list_outbound",
                        "update_outbound",
                        "delete_outbound",
                        "rotate_outbound_secret",
                        "list_outbound_deliveries"
                    ]
                },
                "id": { "type": "string", "description": "Endpoint ID, outbound webhook ID, or delivery ID depending on action." },
                "projectId": { "type": "string" },
                "projectName": { "type": "string" },
                "workflowId": { "type": "string", "description": "Workflow ID or slug for create_inbound." },
                "workflowSlug": { "type": "string", "description": "Inbound endpoint slug override or filter." },
                "enabled": { "type": "boolean" },
                "authMode": { "type": "string", "enum": ["hmac_sha256", "bearer", "either"] },
                "secretRef": { "type": "string", "description": "Optional SecretStore secret name." },
                "customSecret": { "type": "string", "description": "Optional explicit signing secret stored encrypted in SecretStore." },
                "replayWindowSeconds": { "type": "integer", "minimum": 1, "maximum": 86400 },
                "inputMapping": { "type": "object", "additionalProperties": { "type": "string" } },
                "inputMappingJson": { "type": "string" },
                "filterRules": { "type": "object" },
                "filterRulesJson": { "type": "string" },
                "endpointId": { "type": "string", "description": "Inbound endpoint ID filter for list_inbound_deliveries." },
                "deliveryId": { "type": "string", "description": "Persisted inbound delivery record ID for replay_delivery or get_inbound_delivery." },
                "name": { "type": "string", "description": "Display name for outbound workflow webhook." },
                "url": { "type": "string", "description": "HTTP(S) target URL for outbound workflow webhook." },
                "events": {
                    "type": "array",
                    "items": {
                        "type": "string",
                        "enum": [
                            "*",
                            "workflow.run.started",
                            "workflow.gate.awaiting",
                            "workflow.gate.resolved",
                            "workflow.run.completed",
                            "workflow.run.failed"
                        ]
                    }
                },
                "maxRetries": { "type": "integer", "minimum": 0, "maximum": 10 },
                "webhookId": { "type": "string", "description": "Outbound webhook ID filter for list_outbound_deliveries." },
                "runId": { "type": "string", "description": "Workflow run ID filter for list_outbound_deliveries." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
            },
            "required": ["action"]
        }
    }));
    if let Some(wakeups) = session_wakeup_tool_definitions().as_array() {
        items.extend(wakeups.iter().cloned());
    }
    Value::Array(items)
}

pub fn session_wakeup_tool_definitions() -> Value {
    json!([
        {
            "name": "app_schedule_wakeup",
            "description": "Schedule a Helix-native non-blocking wakeup for the current session and end your turn cleanly while waiting. When polling external state (PR CI checks, builds, deploys, file changes), ALWAYS prefer app_schedule_wakeup with checkCommand + wakeOn ('exit_0' | 'exit_nonzero' | 'output_changed') + intervalSeconds + maxChecks over repeated LLM polling timers: Helix evaluates checkCommand locally at 0 LLM token cost and only wakes this session when the condition flips or maxChecks is exhausted.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "delaySeconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 86400,
                        "description": "Delay in seconds until the first check or wakeup (5 to 86400)."
                    },
                    "reason": {
                        "type": "string",
                        "description": "Short explanation of what to check or do when woken (max 2000 chars)."
                    },
                    "dedupeKey": {
                        "type": "string",
                        "description": "Optional deduplication key (max 128 chars). Replaces any existing pending wakeup for this session with the same key."
                    },
                    "intervalSeconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 86400,
                        "description": "Optional recurring interval in seconds (5 to 86400). Used as the silent poll cadence when checkCommand is set, or to reschedule recurring unconditional wakeups."
                    },
                    "maxFires": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "Optional maximum number of times a recurring wakeup may fire (1 to 100)."
                    },
                    "checkCommand": {
                        "type": "string",
                        "description": if cfg!(windows) {
                            "Optional local shell command to evaluate before waking this session (max 2000 chars). Host shell on this machine: Windows PowerShell (`powershell.exe -NoProfile -NonInteractive -Command <checkCommand>`) — write valid PowerShell syntax (do not use POSIX `&&` chaining or bash-only syntax). Evaluates at 0 LLM token cost and only wakes you when wakeOn matches or maxChecks is exhausted."
                        } else {
                            "Optional local shell command to evaluate before waking this session (max 2000 chars). Host shell on this machine: POSIX `sh` (`sh -c <checkCommand>`). Evaluates at 0 LLM token cost and only wakes you when wakeOn matches or maxChecks is exhausted."
                        }
                    },
                    "checkCwd": {
                        "type": "string",
                        "description": "Optional working directory for checkCommand (defaults to this session's worktree path or project working directory)."
                    },
                    "wakeOn": {
                        "type": "string",
                        "enum": ["exit_0", "exit_nonzero", "output_changed"],
                        "description": "Condition that wakes this session when checkCommand is set: 'exit_0' (default, exit code 0), 'exit_nonzero' (non-zero exit or timeout), or 'output_changed' (stdout/stderr hash differs from baseline check)."
                    },
                    "maxChecks": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1000,
                        "description": "Optional cap on silent pre-checks before waking with an exhausted notice (1 to 1000, default 60 when checkCommand is set)."
                    },
                    "checkTimeoutSeconds": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 30,
                        "description": "Optional per-check command timeout in seconds (1 to 30, default 15)."
                    },
                    "validate": {
                        "type": "boolean",
                        "description": "When checkCommand is set, run a one-shot dry-run check immediately on schedule (default true) and return initialCheck ({ exitCode, timedOut, stdoutPreview, stderrPreview, matched }) so shell/syntax errors are caught right away. Set false to skip immediate validation."
                    }
                },
                "required": ["delaySeconds", "reason"]
            }
        },
        {
            "name": "app_list_wakeups",
            "description": "List active pending scheduled wakeups, ordered soonest-first. Defaults to the current session; pass sessionId to inspect another session's pending wakeups, or includeChildren=true to include direct child sessions' pending wakeups.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": {
                        "type": "string",
                        "description": "Optional target session ID to inspect pending wakeups for (e.g. check a child workstream's pending wakeups without waking it)."
                    },
                    "includeChildren": {
                        "type": "boolean",
                        "description": "When true (and sessionId is omitted), return active pending wakeups for both the calling session and its direct child sessions (including sessionId and sessionTitle on each entry). Default false."
                    }
                }
            }
        },
        {
            "name": "app_cancel_wakeup",
            "description": "Cancel pending scheduled wakeup(s) for the current session by wakeupId or dedupeKey.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "wakeupId": {
                        "type": "string",
                        "description": "ID of the pending wakeup to cancel (provide either wakeupId or dedupeKey)."
                    },
                    "dedupeKey": {
                        "type": "string",
                        "description": "Deduplication key of pending wakeup(s) to cancel (provide either wakeupId or dedupeKey)."
                    }
                }
            }
        }
    ])
}

pub fn captain_tool_definitions() -> Value {
    json!([
        {
            "name": "captain_post_message",
            "description": "Post a clean, user-visible message to the Captain thread. The user ONLY sees messages sent through this tool or captain_ask_user; your regular text output stays hidden in the internal log.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "content": {
                        "type": "string",
                        "description": "Markdown message body shown to the user (max 32000 chars)."
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["update", "summary", "alert", "milestone"],
                        "description": "Visual presentation style. Default: 'update'."
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional short heading for the message card (max 160 chars)."
                    },
                    "relatedSessionIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional child workstream session IDs referenced by this update."
                    },
                    "needsAttention": {
                        "type": "boolean",
                        "description": "For kind='milestone': set true when user action, review, or a merge/PR decision is needed (routes to Inbox Action Needed); set false for FYI milestones."
                    },
                    "suggestedActions": {
                        "type": "array",
                        "maxItems": 6,
                        "description": "Optional quick-action reply buttons displayed on milestone cards and Inbox notifications.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": {
                                    "type": "string",
                                    "description": "Short button label (max 80 chars)."
                                },
                                "prompt": {
                                    "type": "string",
                                    "description": "Prompt text sent back to Captain when clicked (max 2000 chars)."
                                }
                            },
                            "required": ["label", "prompt"]
                        }
                    },
                    "workstreamStatus": {
                        "type": "string",
                        "enum": ["ready", "merged", "failed"],
                        "description": "Optional lifecycle status to persist onto the child workstreams listed in relatedSessionIds."
                    }
                },
                "required": ["content"]
            }
        },
        {
            "name": "captain_ask_user",
            "description": "Ask the user a structured question in the Captain thread (and surface it in the Unified Inbox). Use this when you need a decision, clarification, or approval before proceeding.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": {
                        "type": "string",
                        "description": "Clear, concise question for the user (max 4000 chars)."
                    },
                    "header": {
                        "type": "string",
                        "description": "Optional short topic label (e.g. 'Auth Strategy', max 80 chars)."
                    },
                    "options": {
                        "type": "array",
                        "maxItems": 8,
                        "description": "Optional quick-reply choices.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": { "type": "string" },
                                "description": { "type": "string" }
                            },
                            "required": ["label"]
                        }
                    },
                    "multiSelect": {
                        "type": "boolean",
                        "description": "Whether the user may choose multiple options. Default: false."
                    },
                    "relatedSessionId": {
                        "type": "string",
                        "description": "Optional child workstream session ID blocked on this decision."
                    }
                },
                "required": ["question"]
            }
        },
        {
            "name": "captain_manage_workstream",
            "description": "Non-destructively manage child workstreams of the current Captain session without ever deleting sessions or chat history: dismiss single or multiple completed/landed workstreams from Active Workstreams, restore a dismissed workstream back to Active, or update a workstream's lifecycle status ('ready', 'merged', or 'failed').",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["dismiss_workstream", "restore_workstream", "set_workstream_status"],
                        "description": "Workstream lifecycle action to perform."
                    },
                    "sessionId": {
                        "type": "string",
                        "description": "Single child workstream session ID."
                    },
                    "sessionIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "maxItems": 100,
                        "description": "Batch of child workstream session IDs (supported for dismiss_workstream, restore_workstream, and set_workstream_status)."
                    },
                    "status": {
                        "type": "string",
                        "enum": ["ready", "merged", "failed"],
                        "description": "Target workstream lifecycle status (required when action is 'set_workstream_status')."
                    }
                },
                "required": ["action"]
            }
        },
        {
            "name": "captain_delegate_to_project",
            "description": "Delegate a project-scoped goal or task from a Workspace-Wide Captain to a target project's Captain session. Finds or lazily creates the Project Captain, records the delegation link, and dispatches the goal. Strictly 1-level: only Workspace-Wide Captains (project_id IS NULL) may call this tool.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": {
                        "type": "string",
                        "description": "Target project ID (provide either projectId or projectName)."
                    },
                    "projectName": {
                        "type": "string",
                        "description": "Target project name (provide either projectId or projectName)."
                    },
                    "goal": {
                        "type": "string",
                        "description": "Self-contained goal or task description for the Project Captain (provide either goal or task, max 32000 chars)."
                    },
                    "task": {
                        "type": "string",
                        "description": "Alias for 'goal': self-contained task description for the Project Captain (max 32000 chars)."
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional short title for this delegation (max 160 chars)."
                    },
                    "focus": {
                        "type": "string",
                        "description": "Optional focus area or constraints for the Project Captain (max 1000 chars)."
                    }
                }
            }
        },
        {
            "name": "captain_schedule_wakeup",
            "description": "Schedule a Helix-native non-blocking wakeup timer for this Captain session. Persists to SQLite and returns immediately so you can end your turn right away while the user chat remains idle and responsive. Optionally specify `checkCommand` + `wakeOn` so Helix polls an external condition locally at 0 LLM token cost and only wakes you via `[Captain Event Batch]` when the condition matches or `maxChecks` is exhausted. Always use this instead of blocking ACP `schedule` timers or shell sleep when waiting on external events (PR CI, auto-merge, deployments, follow-up checks). For PR watching, never poll only `--json state` or `--json state,mergeable,mergeStateStatus` (a failed CI check leaves them unchanged as `OPEN`/`MERGEABLE`/`BLOCKED`); always include sorted `FAILURE`/`CANCELLED`/`TIMED_OUT` check names from `statusCheckRollup` with `wakeOn: \"output_changed\"` and `validate: true` (see `checkCommand`). For built-in child liveness monitoring without a shell command, use `wakeOn: \"child_state_changed\"` and omit `checkCommand`: Helix fingerprints this Captain's child sessions locally each `intervalSeconds` (0 LLM tokens when unchanged) and wakes you only on child-state delta, a hung running child past `staleAfterSeconds`, or an error/failed completion, with per-condition suppression (`cooldownSeconds`) so a stuck child does not re-wake every interval.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "delaySeconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 86400,
                        "description": "Seconds from now before the first wakeup or pre-check runs (5 to 86400)."
                    },
                    "reason": {
                        "type": "string",
                        "description": "What to check or do when the wakeup fires (max 2000 chars)."
                    },
                    "dedupeKey": {
                        "type": "string",
                        "description": "Optional deduplication key (max 128 chars). Replaces any existing pending wakeup with the same dedupeKey for this Captain session."
                    },
                    "intervalSeconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 86400,
                        "description": "Optional recurring interval in seconds (5 to 86400). Used as the silent poll cadence when checkCommand is set, the heartbeat check cadence for wakeOn 'child_state_changed' (default 300s or the Settings heartbeat interval), or to reschedule recurring unconditional wakeups."
                    },
                    "maxFires": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "Optional maximum number of times a recurring wakeup may fire (1 to 100)."
                    },
                    "checkCommand": {
                        "type": "string",
                        "description": if cfg!(windows) {
                            "Optional local shell command to evaluate before waking ACP (max 2000 chars). Host shell on this machine: Windows PowerShell (`powershell.exe -NoProfile -NonInteractive -Command <checkCommand>`) — write valid PowerShell syntax (do not use POSIX `&&` chaining or bash-only syntax). Evaluates at 0 LLM token cost and only wakes you when wakeOn matches or maxChecks is exhausted. For PR watching, do NOT poll only `--json state` or `--json state,mergeable,mergeStateStatus` (CI failures stay `OPEN`/`MERGEABLE`/`BLOCKED`) and avoid `--jq` double-quote stripping; use `wakeOn: \"output_changed\"`, `validate: true`, and include sorted failed/cancelled/timed-out `statusCheckRollup` checks: `$p = gh pr view <PR> --repo <OWNER/REPO> --json state,mergeable,mergeStateStatus,statusCheckRollup | ConvertFrom-Json; $f = @($p.statusCheckRollup | Where-Object { $_.conclusion -in 'FAILURE','CANCELLED','TIMED_OUT' } | ForEach-Object { $_.name } | Sort-Object) -join ','; \"$($p.state)|$($p.mergeable)|$($p.mergeStateStatus)|failed=$f\"`."
                        } else {
                            "Optional local shell command to evaluate before waking ACP (max 2000 chars). Host shell on this machine: POSIX `sh` (`sh -c <checkCommand>`). Evaluates at 0 LLM token cost and only wakes you when wakeOn matches or maxChecks is exhausted. For PR watching, do NOT poll only `--json state` or `--json state,mergeable,mergeStateStatus` (CI failures stay `OPEN`/`MERGEABLE`/`BLOCKED`); use `wakeOn: \"output_changed\"`, `validate: true`, and include sorted failed/cancelled/timed-out `statusCheckRollup` checks: `gh pr view <PR> --repo <OWNER/REPO> --json state,mergeable,mergeStateStatus,statusCheckRollup --jq '{state,mergeable,mergeStateStatus,failed:[.statusCheckRollup[]|select(.conclusion==\"FAILURE\" or .conclusion==\"CANCELLED\" or .conclusion==\"TIMED_OUT\")|.name]|sort}'`."
                        }
                    },
                    "checkCwd": {
                        "type": "string",
                        "description": "Optional working directory for checkCommand (defaults to the project working directory)."
                    },
                    "wakeOn": {
                        "type": "string",
                        "enum": ["exit_0", "exit_nonzero", "output_changed", "child_state_changed"],
                        "description": "Condition that wakes you: with checkCommand, 'exit_0' (default, exit code 0), 'exit_nonzero' (non-zero exit or timeout), or 'output_changed' (stdout/stderr hash differs from baseline check). Or 'child_state_changed' (no checkCommand allowed) for the built-in child-liveness heartbeat: wakes only when a child's fingerprint changes or a stale/error condition fires."
                    },
                    "maxChecks": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1000,
                        "description": "Optional cap on silent pre-checks before waking you with an exhausted notice (1 to 1000, default 60 when checkCommand is set)."
                    },
                    "checkTimeoutSeconds": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 30,
                        "description": "Optional per-check command timeout in seconds (1 to 30, default 15)."
                    },
                    "staleAfterSeconds": {
                        "type": "integer",
                        "minimum": 60,
                        "maximum": 86400,
                        "description": "Heartbeat only (wakeOn 'child_state_changed'): a running child with no progress for longer than this many seconds triggers a stale wake (60 to 86400, default 1800 = 30 min)."
                    },
                    "cooldownSeconds": {
                        "type": "integer",
                        "minimum": 60,
                        "maximum": 86400,
                        "description": "Heartbeat only (wakeOn 'child_state_changed'): suppress repeat wakes for the same unchanged stale/error state for this many seconds (60 to 86400, default 1800 = 30 min)."
                    },
                    "validate": {
                        "type": "boolean",
                        "description": "When checkCommand is set, run a one-shot dry-run check immediately on schedule (default true) and return initialCheck ({ exitCode, timedOut, stdoutPreview, stderrPreview, matched }) so shell/syntax errors are caught right away. Set false to skip immediate validation."
                    }
                },
                "required": ["delaySeconds", "reason"]
            }
        },
        {
            "name": "captain_list_wakeups",
            "description": "List active pending scheduled wakeups, ordered soonest-first. Defaults to the current Captain session; pass sessionId to inspect a specific session's pending wakeups, or includeChildren=true to include direct child sessions' pending wakeups.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": {
                        "type": "string",
                        "description": "Optional target session ID to inspect pending wakeups for (e.g. check a child workstream's pending wakeups without waking it)."
                    },
                    "includeChildren": {
                        "type": "boolean",
                        "description": "When true (and sessionId is omitted), return active pending wakeups for both the calling Captain session and its direct child sessions (including sessionId and sessionTitle on each entry). Default false."
                    }
                }
            }
        },
        {
            "name": "captain_cancel_wakeup",
            "description": "Cancel pending scheduled wakeup(s) for the current Captain session by wakeupId or dedupeKey.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "wakeupId": {
                        "type": "string",
                        "description": "ID of the pending wakeup to cancel (provide either wakeupId or dedupeKey)."
                    },
                    "dedupeKey": {
                        "type": "string",
                        "description": "Deduplication key of pending wakeup(s) to cancel (provide either wakeupId or dedupeKey)."
                    }
                }
            }
        }
    ])
}

pub fn planning_tool_definitions() -> Value {
    json!([
        {
            "name": crate::captain::ASK_USER_TOOL_NAME,
            "description": "Ask the user a structured question with clickable options and a custom-answer fallback. MUST be used for planning decisions instead of markdown tables or plain-text question lists.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": {
                        "type": "string",
                        "description": "Clear, concise question for the user (max 4000 chars)."
                    },
                    "header": {
                        "type": "string",
                        "description": "Optional short topic label (e.g. 'Auth Strategy', max 80 chars)."
                    },
                    "options": {
                        "type": "array",
                        "maxItems": 8,
                        "description": "2-5 concrete quick-reply choices. A Custom answer option is always provided automatically.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": { "type": "string" },
                                "description": { "type": "string" }
                            },
                            "required": ["label"]
                        }
                    },
                    "multiSelect": {
                        "type": "boolean",
                        "description": "Whether the user may choose multiple options. Default: false."
                    }
                },
                "required": ["question"]
            }
        }
    ])
}

pub fn app_control_tool_definitions_for_config(workspace_actions_enabled: bool) -> Value {
    app_control_tool_definitions_for_session(true, workspace_actions_enabled, false, false)
}

pub fn app_control_tool_definitions_for_session(
    app_control_enabled: bool,
    workspace_actions_enabled: bool,
    is_captain: bool,
    is_planning: bool,
) -> Value {
    if is_planning {
        let mut tools = Vec::new();
        if let Some(plan) = planning_tool_definitions().as_array() {
            tools.extend(plan.iter().cloned());
        }
        return Value::Array(tools);
    }
    let mut tools = Vec::new();
    // Preserve UI tool listing for standard sessions (call_tool enforces cfg.enabled),
    // while Captain sessions with global App Control off only expose
    // workspace + Captain comms tools.
    if app_control_enabled || !is_captain {
        if let Some(ui) = app_control_tool_definitions().as_array() {
            tools.extend(ui.iter().cloned());
        }
    }
    if workspace_actions_enabled || is_captain {
        if let Some(ws) = app_control_workspace_tool_definitions().as_array() {
            tools.extend(ws.iter().cloned());
        }
    }
    if is_captain {
        if let Some(cap) = captain_tool_definitions().as_array() {
            tools.extend(cap.iter().cloned());
        }
    }
    Value::Array(tools)
}

async fn handle_jsonrpc(
    db: &Db,
    manager: &AppControlManager,
    acp_manager: &Weak<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: Option<String>,
    body: &[u8],
) -> String {
    let Ok(req) = serde_json::from_slice::<Value>(body) else {
        return json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32700, "message": "Parse error" }
        })
        .to_string();
    };

    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(Value::Null);

    match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "helix-app", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Helix application and workspace control MCP server. Use UI shell tools to adjust theme, presets, custom themes, layout, side panels, navigation, and workspace files. When workspace actions are enabled in Settings -> Chat -> Shell Control, you can also inspect/manage sessions, projects, custom themes, backend settings, chat macros/skills, MCP servers, and agent connections (destructive and executable-config actions require explicit user approval)."
            }
        })
        .to_string(),
        "notifications/initialized" => {
            json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string()
        }
        "tools/list" => {
            let cfg = load_app_control_config(db).await;
            let (is_captain, is_planning) = match session_id.as_deref() {
                Some(sid) => (
                    crate::captain::is_captain_session(db, sid).await,
                    crate::captain::is_planning_session(db, sid).await,
                ),
                None => (false, false),
            };
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": app_control_tool_definitions_for_session(
                        cfg.enabled,
                        cfg.workspace_actions_enabled,
                        is_captain,
                        is_planning,
                    )
                }
            })
            .to_string()
        }
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let is_captain = match session_id.as_deref() {
                Some(sid) => crate::captain::is_captain_session(db, sid).await,
                None => false,
            };
            let call_result = call_tool(
                db,
                manager,
                acp_manager,
                sink,
                session_id.clone(),
                is_captain,
                name,
                &args,
            )
            .await;
            let mut guardrail_note: Option<String> = None;
            let mut hard_interrupt_tool_calls: Option<usize> = None;
            let acp_upgraded = acp_manager.upgrade();
            if is_captain {
                if let (Some(sid), Some(acp)) = (session_id.as_deref(), acp_upgraded.as_ref()) {
                    let succeeded_reset = call_result.is_ok()
                        && crate::captain::is_captain_thin_router_reset_tool(name);
                    if succeeded_reset {
                        acp.captain_manager.reset_captain_thin_router_after_tool(sid);
                    } else {
                        let tick = acp.captain_manager.note_captain_tool_call(sid);
                        if tick.hard_interrupt {
                            hard_interrupt_tool_calls = Some(tick.tool_calls);
                        }
                    }
                    if let Some(count) =
                        acp.captain_manager.take_captain_thin_router_soft_nudge(sid)
                    {
                        guardrail_note =
                            Some(crate::captain::build_captain_thin_router_soft_nudge(count));
                    }
                }
                if let (Some(tool_calls), Some(sid), Some(acp)) = (
                    hard_interrupt_tool_calls,
                    session_id.clone(),
                    acp_upgraded,
                ) {
                    crate::service::trigger_captain_thin_router_interrupt(
                        sink.cloned(),
                        db,
                        &acp,
                        &sid,
                        tool_calls,
                    )
                    .await;
                }
            }
            match call_result {
                Ok(data) => {
                    let payload = json!({ "ok": true, "data": data });
                    let text =
                        serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": mcp_tool_content_blocks(text, guardrail_note.as_deref())
                        }
                    })
                    .to_string()
                }
                Err(err) => {
                    let payload = err.to_json_value();
                    let text =
                        serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "isError": true,
                            "content": mcp_tool_content_blocks(text, guardrail_note.as_deref())
                        }
                    })
                    .to_string()
                }
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {}", method) }
        })
        .to_string(),
    }
}

async fn resolve_navigate_params(db: &Db, validated: &mut Value) -> Result<(), AppControlError> {
    let Some(obj) = validated.as_object_mut() else {
        return Ok(());
    };
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let project_name = obj
        .get("projectName")
        .and_then(Value::as_str)
        .map(str::to_string);

    match action.as_str() {
        "select_project" | "new_project_session" => {
            let query = obj
                .get("projectId")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| project_name.clone());
            if let Some(q) = query {
                let proj = workspace::resolve_project(db, &q).await?;
                obj.insert("projectId".to_string(), json!(proj.id));
            }
            obj.remove("projectName");
        }
        "focus_session" | "tile_session" | "close_session" | "rename_session" => {
            if let Some(sid_query) = obj
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string)
            {
                let sess =
                    workspace::resolve_session(db, &sid_query, project_name.as_deref()).await?;
                obj.insert("sessionId".to_string(), json!(sess.id));
            }
            obj.remove("projectName");
        }
        _ => {
            obj.remove("projectName");
        }
    }

    Ok(())
}

async fn call_tool(
    db: &Db,
    manager: &AppControlManager,
    acp_manager: &Weak<AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: Option<String>,
    is_captain: bool,
    name: &str,
    args: &Value,
) -> Result<Value, AppControlError> {
    let cfg = load_app_control_config(db).await;
    let is_planning = match session_id.as_deref() {
        Some(sid) => crate::captain::is_planning_session(db, sid).await,
        None => false,
    };

    if name == crate::captain::ASK_USER_TOOL_NAME {
        if !is_planning {
            return Err(AppControlError::permission_denied(
                "Structured questions are only available in planning sessions.",
            ));
        }
        let sid = session_id.as_deref().ok_or_else(|| {
            AppControlError::permission_denied(
                "Structured questions require an active planning session context.",
            )
        })?;
        let validated = validate_tool_params(name, args)?;
        let obj = as_object(&validated)?;
        return crate::captain::handle_planning_ask_user(db, sid, obj).await;
    }

    if crate::captain::is_captain_tool(name) {
        if !is_captain {
            return Err(AppControlError::permission_denied(
                "Captain tools are only available in Captain sessions.",
            ));
        }
        let sid = session_id.as_deref().ok_or_else(|| {
            AppControlError::permission_denied(
                "Captain tools require an active Captain session context.",
            )
        })?;
        let validated = validate_tool_params(name, args)?;
        let obj = as_object(&validated)?;
        return match name {
            "captain_schedule_wakeup" => {
                crate::captain_wakeups::handle_captain_schedule_wakeup(db, sink, sid, obj).await
            }
            "captain_list_wakeups" => {
                crate::captain_wakeups::handle_session_list_wakeups(db, sid, obj, true).await
            }
            "captain_cancel_wakeup" => {
                crate::captain_wakeups::handle_captain_cancel_wakeup(db, sink, sid, obj).await
            }
            _ => {
                let acp = workspace::upgrade_acp_manager(acp_manager)?;
                match name {
                    "captain_post_message" => {
                        crate::captain::handle_captain_post_message_with_arc(
                            db, &acp, sink, sid, obj,
                        )
                        .await
                    }
                    "captain_ask_user" => {
                        crate::captain::handle_captain_ask_user_with_arc(db, &acp, sink, sid, obj)
                            .await
                    }
                    "captain_delegate_to_project" => {
                        crate::captain::handle_captain_delegate_to_project(db, &acp, sink, sid, obj)
                            .await
                    }
                    "captain_manage_workstream" => {
                        crate::captain::handle_captain_manage_workstream(db, &acp, sink, sid, obj)
                            .await
                    }
                    _ => Err(AppControlError::unknown_tool(name)),
                }
            }
        };
    }

    if is_workspace_tool(name) {
        if !is_captain {
            if !cfg.enabled {
                return Err(AppControlError::disabled());
            }
            if !cfg.workspace_actions_enabled {
                return Err(AppControlError::workspace_actions_disabled());
            }
        }
        let validated = validate_tool_params(name, args)?;
        let acp = workspace::upgrade_acp_manager(acp_manager)?;
        let ctx = WorkspaceContext {
            db,
            acp_manager: acp,
            app_control: manager,
            sink,
            calling_session_id: session_id.as_deref(),
        };
        let obj = as_object(&validated)?;
        return workspace::call_workspace_tool(&ctx, name, obj).await;
    }

    if !cfg.enabled {
        return Err(AppControlError::disabled());
    }

    let mut validated = validate_tool_params(name, args)?;

    if name == "app_navigate" {
        resolve_navigate_params(db, &mut validated).await?;
    }

    let Some(sink) = sink else {
        return Err(AppControlError::no_frontend());
    };

    let mut data = manager.dispatch(sink, session_id, name, validated).await?;

    if name == "app_get_settings" {
        if let Some(obj) = data.as_object_mut() {
            let term_cfg = crate::terminal::load_terminal_config(db).await;
            obj.insert("appControlEnabled".to_string(), json!(cfg.enabled));
            obj.insert(
                "workspaceActionsEnabled".to_string(),
                json!(cfg.workspace_actions_enabled),
            );
            obj.insert(
                "preferredShell".to_string(),
                json!(term_cfg.preferred_shell),
            );
        }
    }

    Ok(data)
}

fn mcp_tool_content_blocks(text: String, guardrail_note: Option<&str>) -> Value {
    let mut content = vec![json!({ "type": "text", "text": text })];
    if let Some(note) = guardrail_note {
        content.push(json!({ "type": "text", "text": note }));
    }
    Value::Array(content)
}

fn as_object(args: &Value) -> Result<&Map<String, Value>, AppControlError> {
    if args.is_null() {
        static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
        return Ok(EMPTY.get_or_init(Map::new));
    }
    args.as_object()
        .ok_or_else(|| AppControlError::invalid_params("Tool arguments must be a JSON object."))
}

fn reject_unknown_keys(
    obj: &Map<String, Value>,
    allowed: &[&str],
) -> Result<(), AppControlError> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(AppControlError::invalid_params(format!(
                "Unknown or disallowed parameter '{}'.",
                key
            )));
        }
    }
    Ok(())
}

fn opt_bool(obj: &Map<String, Value>, key: &str) -> Result<Option<bool>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| AppControlError::invalid_params(format!("'{}' must be a boolean.", key))),
    }
}

fn opt_non_empty_str(obj: &Map<String, Value>, key: &str) -> Result<Option<String>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let s = v.as_str().ok_or_else(|| {
                AppControlError::invalid_params(format!("'{}' must be a string.", key))
            })?;
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be a non-empty string.",
                    key
                )));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn opt_int_in_range(
    obj: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<Option<i64>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v.as_i64().ok_or_else(|| {
                AppControlError::invalid_params(format!("'{}' must be an integer.", key))
            })?;
            if n < min || n > max {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be between {} and {} (got {}).",
                    key, min, max, n
                )));
            }
            Ok(Some(n))
        }
    }
}

fn opt_number_in_range(
    obj: &Map<String, Value>,
    key: &str,
    min: f64,
    max: f64,
) -> Result<Option<f64>, AppControlError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v.as_f64().ok_or_else(|| {
                AppControlError::invalid_params(format!("'{}' must be a number.", key))
            })?;
            if !n.is_finite() || n < min || n > max {
                return Err(AppControlError::invalid_params(format!(
                    "'{}' must be between {} and {} (got {}).",
                    key, min, max, n
                )));
            }
            Ok(Some(n))
        }
    }
}

fn validate_enum(
    value: &str,
    key: &str,
    allowed: &[&str],
) -> Result<(), AppControlError> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(AppControlError::invalid_params(format!(
            "Invalid '{}' value '{}'. Allowed values: {}.",
            key,
            value,
            allowed.join(", ")
        )))
    }
}

fn validate_safe_path(path: &str) -> Result<String, AppControlError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppControlError::invalid_params(
            "'path' must be a non-empty string.",
        ));
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(AppControlError::invalid_params(
            "'path' must not contain null bytes or control characters.",
        ));
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err(AppControlError::invalid_params(
            "'path' must not be a UNC or network path.",
        ));
    }
    if trimmed.contains("://") {
        return Err(AppControlError::invalid_params(
            "'path' must not contain a URI scheme.",
        ));
    }
    if trimmed.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(AppControlError::invalid_params(
            "'path' must not contain parent directory traversal ('..').",
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_ask_user_args(
    obj: &Map<String, Value>,
    allow_related_session: bool,
) -> Result<Value, AppControlError> {
    let mut allowed = vec!["question", "header", "options", "multiSelect"];
    if allow_related_session {
        allowed.push("relatedSessionId");
    }
    reject_unknown_keys(obj, &allowed)?;
    let question = opt_non_empty_str(obj, "question")?
        .ok_or_else(|| AppControlError::invalid_params("Missing required 'question'."))?;
    if question.chars().count() > 4_000 {
        return Err(AppControlError::invalid_params(
            "'question' exceeds maximum length of 4000 characters.",
        ));
    }
    if let Some(header) = opt_non_empty_str(obj, "header")? {
        if header.chars().count() > 80 {
            return Err(AppControlError::invalid_params(
                "'header' exceeds maximum length of 80 characters.",
            ));
        }
    }
    let _ = opt_bool(obj, "multiSelect")?;
    if allow_related_session {
        let _ = opt_non_empty_str(obj, "relatedSessionId")?;
    }
    if let Some(opts_val) = obj.get("options") {
        if !opts_val.is_null() {
            let arr = opts_val.as_array().ok_or_else(|| {
                AppControlError::invalid_params("'options' must be an array.")
            })?;
            if arr.len() > 8 {
                return Err(AppControlError::invalid_params(
                    "'options' may contain at most 8 items.",
                ));
            }
            for item in arr {
                let item_obj = item.as_object().ok_or_else(|| {
                    AppControlError::invalid_params("Each option must be an object.")
                })?;
                reject_unknown_keys(item_obj, &["label", "description"])?;
                let _ = opt_non_empty_str(item_obj, "label")?.ok_or_else(|| {
                    AppControlError::invalid_params(
                        "Each option requires a non-empty 'label'.",
                    )
                })?;
                if let Some(desc) = item_obj.get("description") {
                    if !desc.is_null() && !desc.is_string() {
                        return Err(AppControlError::invalid_params(
                            "Option 'description' must be a string.",
                        ));
                    }
                }
            }
        }
    }
    Ok(Value::Object(obj.clone()))
}

fn validate_attachments_arg(obj: &Map<String, Value>) -> Result<(), AppControlError> {
    let Some(value) = obj.get("attachments") else {
        return Ok(());
    };
    if value.is_null() {
        return Ok(());
    }
    let items = value.as_array().ok_or_else(|| {
        AppControlError::invalid_params("'attachments' must be an array.")
    })?;
    if items.len() > 10 {
        return Err(AppControlError::invalid_params(format!(
            "'attachments' may contain at most 10 items (got {}).",
            items.len()
        )));
    }
    for (idx, item) in items.iter().enumerate() {
        let label = format!("'attachments[{}]'", idx);
        let item_obj = item.as_object().ok_or_else(|| {
            AppControlError::invalid_params(format!("{} must be an object.", label))
        })?;
        for key in item_obj.keys() {
            if !matches!(key.as_str(), "path" | "id" | "name" | "mimeType") {
                return Err(AppControlError::invalid_params(format!(
                    "{} has unknown field '{}'. Allowed fields: path, id, name, mimeType.",
                    label, key
                )));
            }
        }
        let path = opt_non_empty_str(item_obj, "path")?;
        let id = opt_non_empty_str(item_obj, "id")?;
        match (path, id) {
            (Some(_), Some(_)) => {
                return Err(AppControlError::invalid_params(format!(
                    "{} must specify either 'path' or 'id', not both.",
                    label
                )));
            }
            (None, None) => {
                return Err(AppControlError::invalid_params(format!(
                    "{} must specify either 'path' or 'id'.",
                    label
                )));
            }
            _ => {}
        }
        let _ = opt_non_empty_str(item_obj, "name")?;
        let _ = opt_non_empty_str(item_obj, "mimeType")?;
    }
    Ok(())
}

pub fn validate_tool_params(name: &str, args: &Value) -> Result<Value, AppControlError> {
    let obj = as_object(args)?;

    match name {
        "app_get_state" => {
            reject_unknown_keys(obj, &[])?;
            Ok(json!({}))
        }
        "app_set_theme" => {
            reject_unknown_keys(
                obj,
                &[
                    "theme",
                    "preset",
                    "accentColor",
                    "fontSize",
                    "cornerRadius",
                    "customThemeId",
                ],
            )?;
            let theme = opt_non_empty_str(obj, "theme")?;
            if let Some(ref t) = theme {
                validate_enum(t, "theme", &["light", "dark", "system", "toggle"])?;
            }
            let preset = opt_non_empty_str(obj, "preset")?;
            if let Some(ref p) = preset {
                if !theme_ai::is_valid_preset_id(p) {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'preset' value '{}'.",
                        p
                    )));
                }
            }
            let accent_color = opt_non_empty_str(obj, "accentColor")?;
            if let Some(ref a) = accent_color {
                validate_enum(a, "accentColor", VALID_ACCENT_COLORS)?;
            }
            let font_size = opt_non_empty_str(obj, "fontSize")?;
            if let Some(ref f) = font_size {
                validate_enum(f, "fontSize", VALID_FONT_SIZES)?;
            }
            let corner_radius = opt_non_empty_str(obj, "cornerRadius")?;
            if let Some(ref c) = corner_radius {
                validate_enum(c, "cornerRadius", VALID_CORNER_RADII)?;
            }
            let custom_theme_id = opt_non_empty_str(obj, "customThemeId")?;
            if let Some(ref cid) = custom_theme_id {
                if !theme_ai::is_valid_custom_theme_id(cid) {
                    return Err(AppControlError::invalid_params(
                        "Invalid 'customThemeId': must start with 'custom-' followed by 4-64 alphanumeric, '-' or '_' characters.",
                    ));
                }
            }
            if theme.is_none() && custom_theme_id.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'theme' (or 'customThemeId').",
                ));
            }

            let mut out = Map::new();
            if let Some(v) = theme {
                out.insert("theme".to_string(), json!(v));
            }
            if let Some(v) = preset {
                out.insert("preset".to_string(), json!(v));
            }
            if let Some(v) = accent_color {
                out.insert("accentColor".to_string(), json!(v));
            }
            if let Some(v) = font_size {
                out.insert("fontSize".to_string(), json!(v));
            }
            if let Some(v) = corner_radius {
                out.insert("cornerRadius".to_string(), json!(v));
            }
            if let Some(v) = custom_theme_id {
                out.insert("customThemeId".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_sidebar" => {
            reject_unknown_keys(obj, &["open", "toggle", "width"])?;
            let open = opt_bool(obj, "open")?;
            let toggle = opt_bool(obj, "toggle")?;
            let width = opt_int_in_range(obj, "width", 200, 480)?;
            if open.is_none() && toggle.is_none() && width.is_none() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'open', 'toggle', or 'width' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = open {
                out.insert("open".to_string(), json!(v));
            }
            if let Some(v) = toggle {
                out.insert("toggle".to_string(), json!(v));
            }
            if let Some(v) = width {
                out.insert("width".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_layout" => {
            reject_unknown_keys(obj, &["layoutMode", "splitColRatio", "splitRowRatio"])?;
            let layout_mode = opt_non_empty_str(obj, "layoutMode")?;
            if let Some(ref mode) = layout_mode {
                validate_enum(mode, "layoutMode", &["single", "split", "grid"])?;
            }
            let split_col = opt_number_in_range(obj, "splitColRatio", 20.0, 80.0)?;
            let split_row = opt_number_in_range(obj, "splitRowRatio", 20.0, 80.0)?;
            if layout_mode.is_none() && split_col.is_none() && split_row.is_none() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'layoutMode', 'splitColRatio', or 'splitRowRatio' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = layout_mode {
                out.insert("layoutMode".to_string(), json!(v));
            }
            if let Some(v) = split_col {
                out.insert("splitColRatio".to_string(), json!(v));
            }
            if let Some(v) = split_row {
                out.insert("splitRowRatio".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_side_panel" => {
            reject_unknown_keys(
                obj,
                &["sessionId", "open", "toggle", "tab", "closeTab", "width"],
            )?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let open = opt_bool(obj, "open")?;
            let toggle = opt_bool(obj, "toggle")?;
            let tab = opt_non_empty_str(obj, "tab")?;
            if let Some(ref t) = tab {
                validate_enum(
                    t,
                    "tab",
                    &[
                        "launcher",
                        "files",
                        "changes",
                        "browser",
                        "console",
                        "log",
                        "subagents",
                    ],
                )?;
            }
            let close_tab = opt_non_empty_str(obj, "closeTab")?;
            if let Some(ref t) = close_tab {
                validate_enum(
                    t,
                    "closeTab",
                    &["files", "changes", "browser", "console", "log", "subagents"],
                )?;
            }
            let width = opt_int_in_range(obj, "width", 300, 960)?;
            if open.is_none()
                && toggle.is_none()
                && tab.is_none()
                && close_tab.is_none()
                && width.is_none()
            {
                return Err(AppControlError::invalid_params(
                    "At least one of 'open', 'toggle', 'tab', 'closeTab', or 'width' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            if let Some(v) = open {
                out.insert("open".to_string(), json!(v));
            }
            if let Some(v) = toggle {
                out.insert("toggle".to_string(), json!(v));
            }
            if let Some(v) = tab {
                out.insert("tab".to_string(), json!(v));
            }
            if let Some(v) = close_tab {
                out.insert("closeTab".to_string(), json!(v));
            }
            if let Some(v) = width {
                out.insert("width".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_open_file" => {
            reject_unknown_keys(obj, &["path", "startLine", "endLine", "sessionId"])?;
            let raw_path = opt_non_empty_str(obj, "path")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'path'."))?;
            let path = validate_safe_path(&raw_path)?;
            let start_line = opt_int_in_range(obj, "startLine", 1, i64::MAX)?;
            let end_line = opt_int_in_range(obj, "endLine", 1, i64::MAX)?;
            if let (Some(s), Some(e)) = (start_line, end_line) {
                if e < s {
                    return Err(AppControlError::invalid_params(
                        "'endLine' must be greater than or equal to 'startLine'.",
                    ));
                }
            }
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let mut out = Map::new();
            out.insert("path".to_string(), json!(path));
            if let Some(v) = start_line {
                out.insert("startLine".to_string(), json!(v));
            }
            if let Some(v) = end_line {
                out.insert("endLine".to_string(), json!(v));
            }
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_open_diff" => {
            reject_unknown_keys(obj, &["path", "sessionId"])?;
            let path = match opt_non_empty_str(obj, "path")? {
                Some(raw) => Some(validate_safe_path(&raw)?),
                None => None,
            };
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let mut out = Map::new();
            if let Some(v) = path {
                out.insert("path".to_string(), json!(v));
            }
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_set_teamwork_view" => {
            reject_unknown_keys(obj, &["sessionId", "drawerOpen", "drawerTab", "canvasTab"])?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let drawer_open = opt_bool(obj, "drawerOpen")?;
            let drawer_tab = opt_non_empty_str(obj, "drawerTab")?;
            if let Some(ref t) = drawer_tab {
                validate_enum(t, "drawerTab", &["board", "workers", "feed"])?;
            }
            let canvas_tab = opt_non_empty_str(obj, "canvasTab")?;
            if let Some(ref t) = canvas_tab {
                validate_enum(t, "canvasTab", &["chat", "dag"])?;
            }
            if drawer_open.is_none() && drawer_tab.is_none() && canvas_tab.is_none() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'drawerOpen', 'drawerTab', or 'canvasTab' must be provided.",
                ));
            }
            let mut out = Map::new();
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            if let Some(v) = drawer_open {
                out.insert("drawerOpen".to_string(), json!(v));
            }
            if let Some(v) = drawer_tab {
                out.insert("drawerTab".to_string(), json!(v));
            }
            if let Some(v) = canvas_tab {
                out.insert("canvasTab".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_navigate" => {
            reject_unknown_keys(
                obj,
                &["action", "sessionId", "projectId", "projectName", "title"],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "focus_session",
                    "tile_session",
                    "close_session",
                    "select_project",
                    "new_quick_chat",
                    "new_project_session",
                    "rename_session",
                ],
            )?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            let project_id = opt_non_empty_str(obj, "projectId")?;
            let project_name = opt_non_empty_str(obj, "projectName")?;
            let title = opt_non_empty_str(obj, "title")?;
            if let Some(ref t) = title {
                if t.chars().count() > 200 {
                    return Err(AppControlError::invalid_params(
                        "'title' must be at most 200 characters.",
                    ));
                }
            }

            match action.as_str() {
                "focus_session" | "tile_session" | "close_session" => {
                    if session_id.is_none() {
                        return Err(AppControlError::invalid_params(format!(
                            "Action '{}' requires 'sessionId'.",
                            action
                        )));
                    }
                }
                "select_project" | "new_project_session" => {
                    if project_id.is_none() && project_name.is_none() {
                        return Err(AppControlError::invalid_params(format!(
                            "Action '{}' requires 'projectId' or 'projectName'.",
                            action
                        )));
                    }
                }
                "rename_session" => {
                    if title.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'rename_session' requires non-empty 'title'.",
                        ));
                    }
                }
                _ => {}
            }

            let mut out = Map::new();
            out.insert("action".to_string(), json!(action));
            if let Some(v) = session_id {
                out.insert("sessionId".to_string(), json!(v));
            }
            if let Some(v) = project_id {
                out.insert("projectId".to_string(), json!(v));
            }
            if let Some(v) = project_name {
                out.insert("projectName".to_string(), json!(v));
            }
            if let Some(v) = title {
                out.insert("title".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_open_modal" => {
            reject_unknown_keys(obj, &["modal", "settingsTab"])?;
            let modal = opt_non_empty_str(obj, "modal")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'modal'."))?;
            validate_enum(
                &modal,
                "modal",
                &[
                    "settings",
                    "command_palette",
                    "memory",
                    "usage_report",
                    "mcp_servers",
                    "create_project",
                    "backends",
                    "none",
                ],
            )?;
            let settings_tab = opt_non_empty_str(obj, "settingsTab")?;
            if let Some(ref tab) = settings_tab {
                if modal != "settings" {
                    return Err(AppControlError::invalid_params(
                        "'settingsTab' is only valid when 'modal' is 'settings'.",
                    ));
                }
                validate_enum(
                    tab,
                    "settingsTab",
                    &[
                        "chat",
                        "agents",
                        "secrets",
                        "memory",
                        "browser",
                        "appearance",
                        "navigation",
                        "shortcuts",
                        "about",
                    ],
                )?;
            }
            let mut out = Map::new();
            out.insert("modal".to_string(), json!(modal));
            if let Some(v) = settings_tab {
                out.insert("settingsTab".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "app_get_settings" => {
            reject_unknown_keys(obj, &[])?;
            Ok(json!({}))
        }
        "app_update_settings" => {
            const ALLOWED_SETTINGS: &[&str] = &[
                "showThinking",
                "showToolCalls",
                "showFileDiffs",
                "expandFileDiffsByDefault",
                "autoScrollChat",
                "compactMessages",
                "autoOpenBrowserPanel",
                "rememberOpenSessions",
                "resetToDefaults",
            ];
            reject_unknown_keys(obj, ALLOWED_SETTINGS)?;
            let mut out = Map::new();
            for key in ALLOWED_SETTINGS {
                if let Some(val) = opt_bool(obj, key)? {
                    out.insert((*key).to_string(), json!(val));
                }
            }
            if out.is_empty() {
                return Err(AppControlError::invalid_params(
                    "At least one setting flag or 'resetToDefaults' must be provided.",
                ));
            }
            Ok(Value::Object(out))
        }
        // -------------------------------------------------------------------
        // Workspace & Config Tools (19 tools)
        // -------------------------------------------------------------------
        "app_list_sessions" => {
            reject_unknown_keys(
                obj,
                &[
                    "projectId",
                    "projectName",
                    "standalone",
                    "parentSessionId",
                    "childrenOnly",
                    "query",
                    "olderThanDays",
                    "limit",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_bool(obj, "standalone")?;
            let _ = opt_non_empty_str(obj, "parentSessionId")?;
            let _ = opt_bool(obj, "childrenOnly")?;
            let _ = opt_non_empty_str(obj, "query")?;
            let _ = opt_int_in_range(obj, "olderThanDays", 0, 36_500)?;
            let _ = opt_int_in_range(obj, "limit", 1, 100)?;
            Ok(Value::Object(obj.clone()))
        }
        "app_get_session_status" => {
            reject_unknown_keys(
                obj,
                &[
                    "sessionId",
                    "query",
                    "title",
                    "projectName",
                    "messageLimit",
                    "recentMessageLimit",
                    "includeConfigOptions",
                    "fullLastMessage",
                    "includeChanges",
                    "includeToolOutputs",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_non_empty_str(obj, "query")?;
            let _ = opt_non_empty_str(obj, "title")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_int_in_range(obj, "messageLimit", 0, 50)?;
            let _ = opt_int_in_range(obj, "recentMessageLimit", 0, 50)?;
            let _ = opt_bool(obj, "includeConfigOptions")?;
            let _ = opt_bool(obj, "fullLastMessage")?;
            let _ = opt_bool(obj, "includeChanges")?;
            let _ = opt_bool(obj, "includeToolOutputs")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_get_session_config_options" => {
            reject_unknown_keys(obj, &["sessionId", "query", "title", "projectName"])?;
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_non_empty_str(obj, "query")?;
            let _ = opt_non_empty_str(obj, "title")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_set_session_config_option" => {
            reject_unknown_keys(obj, &["sessionId", "configId", "value"])?;
            let _ = opt_non_empty_str(obj, "sessionId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;
            let _ = opt_non_empty_str(obj, "configId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'configId'."))?;
            let _ = opt_non_empty_str(obj, "value")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'value'."))?;
            Ok(Value::Object(obj.clone()))
        }
        "app_create_session" => {
            reject_unknown_keys(
                obj,
                &[
                    "standalone",
                    "projectId",
                    "projectName",
                    "title",
                    "agentId",
                    "agentName",
                    "model",
                    "mode",
                    "thoughtLevel",
                    "effortLevel",
                    "contextMode",
                    "useWorktree",
                    "lightweight",
                    "branchName",
                    "workerNodeId",
                    "workerNodeName",
                    "parentSessionId",
                    "prompt",
                    "attachments",
                    "focus",
                    "includeConfigOptions",
                ],
            )?;
            validate_attachments_arg(obj)?;
            let _ = opt_bool(obj, "standalone")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            if let Some(ref t) = opt_non_empty_str(obj, "title")? {
                if t.chars().count() > 200 {
                    return Err(AppControlError::invalid_params(
                        "'title' must be at most 200 characters.",
                    ));
                }
            }
            let _ = opt_non_empty_str(obj, "agentId")?;
            let _ = opt_non_empty_str(obj, "agentName")?;
            let _ = opt_non_empty_str(obj, "model")?;
            let _ = opt_non_empty_str(obj, "mode")?;
            let _ = opt_non_empty_str(obj, "thoughtLevel")?;
            let _ = opt_non_empty_str(obj, "effortLevel")?;
            if let Some(cm) = opt_non_empty_str(obj, "contextMode")? {
                validate_enum(&cm, "contextMode", &["recent", "full", "compacted", "fresh"])?;
            }
            let _ = opt_bool(obj, "useWorktree")?;
            let _ = opt_bool(obj, "lightweight")?;
            if let Some(ref b) = opt_non_empty_str(obj, "branchName")? {
                if b.chars().count() > 160 {
                    return Err(AppControlError::invalid_params(
                        "'branchName' must be at most 160 characters.",
                    ));
                }
            }
            let _ = opt_non_empty_str(obj, "parentSessionId")?;
            let _ = opt_non_empty_str(obj, "prompt")?;
            let _ = opt_bool(obj, "focus")?;
            let _ = opt_bool(obj, "includeConfigOptions")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_send_prompt" => {
            reject_unknown_keys(
                obj,
                &[
                    "sessionId",
                    "query",
                    "title",
                    "projectName",
                    "prompt",
                    "attachments",
                    "focus",
                    "interrupt",
                ],
            )?;
            validate_attachments_arg(obj)?;
            let sid = opt_non_empty_str(obj, "sessionId")?;
            let q = opt_non_empty_str(obj, "query")?;
            let t = opt_non_empty_str(obj, "title")?;
            if sid.is_none() && q.is_none() && t.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'sessionId', 'query', or 'title'.",
                ));
            }
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "prompt")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'prompt'."))?;
            let _ = opt_bool(obj, "focus")?;
            let _ = opt_bool(obj, "interrupt")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_answer_question" => {
            reject_unknown_keys(
                obj,
                &["sessionId", "query", "title", "projectName", "answer", "focus"],
            )?;
            let sid = opt_non_empty_str(obj, "sessionId")?;
            let q = opt_non_empty_str(obj, "query")?;
            let t = opt_non_empty_str(obj, "title")?;
            if sid.is_none() && q.is_none() && t.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'sessionId', 'query', or 'title'.",
                ));
            }
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "answer")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'answer'."))?;
            let _ = opt_bool(obj, "focus")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_cancel_session" => {
            reject_unknown_keys(
                obj,
                &["sessionId", "query", "title", "projectName", "reason"],
            )?;
            let sid = opt_non_empty_str(obj, "sessionId")?;
            let q = opt_non_empty_str(obj, "query")?;
            let t = opt_non_empty_str(obj, "title")?;
            if sid.is_none() && q.is_none() && t.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'sessionId', 'query', or 'title'.",
                ));
            }
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "reason")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_delete_sessions" => {
            reject_unknown_keys(obj, &["sessionId", "sessionIds", "projectName", "reason"])?;
            let sid = opt_non_empty_str(obj, "sessionId")?;
            let has_list = match obj.get("sessionIds") {
                None | Some(Value::Null) => false,
                Some(Value::Array(arr)) => {
                    for item in arr {
                        let ok = item
                            .as_str()
                            .map(|s| !s.trim().is_empty())
                            .unwrap_or(false);
                        if !ok {
                            return Err(AppControlError::invalid_params(
                                "'sessionIds' entries must be non-empty strings.",
                            ));
                        }
                    }
                    !arr.is_empty()
                }
                Some(_) => {
                    return Err(AppControlError::invalid_params(
                        "'sessionIds' must be an array of strings.",
                    ));
                }
            };
            if sid.is_none() && !has_list {
                return Err(AppControlError::invalid_params(
                    "Must provide 'sessionId' or a non-empty 'sessionIds' array.",
                ));
            }
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "reason")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_projects" => {
            reject_unknown_keys(obj, &["query"])?;
            let _ = opt_non_empty_str(obj, "query")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_project" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "projectId",
                    "projectName",
                    "name",
                    "description",
                    "instructions",
                    "workingDir",
                    "defaultAgentId",
                    "defaultAgentName",
                    "mcpServerIds",
                    "memoryEnabled",
                    "memoryProvider",
                    "memoryBankId",
                    "worktreeBaseBranch",
                    "reason",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["create", "update", "update_config", "delete"])?;
            let _ = opt_bool(obj, "memoryEnabled")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_custom_themes" => {
            reject_unknown_keys(obj, &["query"])?;
            let _ = opt_non_empty_str(obj, "query")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_custom_theme" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "themeId",
                    "id",
                    "name",
                    "polarity",
                    "basePresetId",
                    "overrides",
                    "glass",
                    "apply",
                    "reason",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["save", "delete", "apply"])?;
            if let Some(pol) = opt_non_empty_str(obj, "polarity")? {
                validate_enum(&pol, "polarity", &["dark", "light"])?;
            }
            let _ = opt_bool(obj, "apply")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_get_backend_settings" => {
            reject_unknown_keys(obj, &[])?;
            Ok(json!({}))
        }
        "app_update_backend_settings" => {
            for forbidden in ["appControl", "app_control", "secretsAccess", "secrets_access"] {
                if obj.contains_key(forbidden) {
                    return Err(AppControlError::permission_denied(
                        "Modifying 'app_control' or 'secrets_access' settings via helix-app is forbidden.",
                    ));
                }
            }
            reject_unknown_keys(obj, &["terminal", "storageRetention", "browser", "memory"])?;
            if obj.is_empty() {
                return Err(AppControlError::invalid_params(
                    "At least one of 'terminal', 'storageRetention', 'browser', or 'memory' must be provided.",
                ));
            }
            for key in ["terminal", "storageRetention", "browser", "memory"] {
                if let Some(v) = obj.get(key) {
                    if !v.is_object() {
                        return Err(AppControlError::invalid_params(format!(
                            "'{}' must be a JSON object.",
                            key
                        )));
                    }
                }
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_list_macros_and_skills" => {
            reject_unknown_keys(obj, &["kind", "projectId", "projectName", "query"])?;
            if let Some(kind) = opt_non_empty_str(obj, "kind")? {
                validate_enum(&kind, "kind", &["all", "macro", "project_skill", "agent_skill"])?;
            }
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "query")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_macro_or_skill" => {
            reject_unknown_keys(
                obj,
                &[
                    "kind",
                    "action",
                    "id",
                    "trigger",
                    "description",
                    "template",
                    "projectId",
                    "projectName",
                    "name",
                    "content",
                    "body",
                    "scope",
                    "license",
                    "compatibility",
                    "allowedTools",
                    "paths",
                    "metadata",
                    "disableModelInvocation",
                    "originalName",
                    "reason",
                ],
            )?;
            let kind = opt_non_empty_str(obj, "kind")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'kind'."))?;
            validate_enum(&kind, "kind", &["macro", "project_skill", "agent_skill"])?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["create", "update", "delete"])?;
            if let Some(scope) = opt_non_empty_str(obj, "scope")? {
                validate_enum(&scope, "scope", &["global", "project"])?;
            }
            let _ = opt_bool(obj, "disableModelInvocation")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_mcp_servers" => {
            reject_unknown_keys(obj, &["query"])?;
            let _ = opt_non_empty_str(obj, "query")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_mcp_server" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "serverId",
                    "id",
                    "serverName",
                    "name",
                    "transport",
                    "config",
                    "enabledByDefault",
                    "projectId",
                    "projectName",
                    "mcpServerIds",
                    "redirectUri",
                    "reason",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "create",
                    "update",
                    "delete",
                    "assign_project",
                    "connect_oauth",
                    "disconnect_oauth",
                ],
            )?;
            if let Some(tr) = opt_non_empty_str(obj, "transport")? {
                validate_enum(&tr, "transport", &["stdio", "http"])?;
            }
            let _ = opt_non_empty_str(obj, "redirectUri")?;
            let _ = opt_bool(obj, "enabledByDefault")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_agents" => {
            reject_unknown_keys(obj, &["query"])?;
            let _ = opt_non_empty_str(obj, "query")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_agent" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "agentId",
                    "id",
                    "agentName",
                    "name",
                    "transport",
                    "config",
                    "defaultConfigOptions",
                    "setDefault",
                    "reason",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["create", "update", "delete"])?;
            if let Some(tr) = opt_non_empty_str(obj, "transport")? {
                validate_enum(&tr, "transport", &["stdio", "websocket", "http"])?;
            }
            let _ = opt_bool(obj, "setDefault")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_enqueue_task" => {
            reject_unknown_keys(
                obj,
                &[
                    "projectId",
                    "projectName",
                    "title",
                    "prompt",
                    "description",
                    "priority",
                    "executionMode",
                    "agentId",
                    "agentName",
                    "useWorktree",
                ],
            )?;
            let project_id = opt_non_empty_str(obj, "projectId")?;
            let project_name = opt_non_empty_str(obj, "projectName")?;
            if project_id.is_none() && project_name.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'projectId' or 'projectName'.",
                ));
            }
            let title = opt_non_empty_str(obj, "title")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'title'."))?;
            if title.chars().count() > 200 {
                return Err(AppControlError::invalid_params(
                    "'title' must be at most 200 characters.",
                ));
            }
            let _ = opt_non_empty_str(obj, "prompt")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'prompt'."))?;
            if let Some(desc) = obj.get("description") {
                if !desc.is_null() && !desc.is_string() {
                    return Err(AppControlError::invalid_params(
                        "'description' must be a string.",
                    ));
                }
            }
            let _ = opt_int_in_range(obj, "priority", -100, 100)?;
            if let Some(mode) = opt_non_empty_str(obj, "executionMode")? {
                validate_enum(&mode, "executionMode", &["prompt", "teamwork"])?;
            }
            let _ = opt_non_empty_str(obj, "agentId")?;
            let _ = opt_non_empty_str(obj, "agentName")?;
            let _ = opt_bool(obj, "useWorktree")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_tasks" => {
            reject_unknown_keys(obj, &["projectId", "projectName", "status", "limit"])?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            if let Some(status) = opt_non_empty_str(obj, "status")? {
                validate_enum(
                    &status,
                    "status",
                    &["queued", "running", "needs_review", "done", "failed", "cancelled"],
                )?;
            }
            let _ = opt_int_in_range(obj, "limit", 1, 100)?;
            Ok(Value::Object(obj.clone()))
        }
        "app_cancel_task" => {
            reject_unknown_keys(obj, &["taskId"])?;
            let _ = opt_non_empty_str(obj, "taskId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'taskId'."))?;
            Ok(Value::Object(obj.clone()))
        }
        "app_start_teamwork" => {
            reject_unknown_keys(
                obj,
                &[
                    "goal",
                    "sessionId",
                    "projectId",
                    "projectName",
                    "title",
                    "agentId",
                    "agentName",
                    "model",
                    "mode",
                    "thoughtLevel",
                    "effortLevel",
                    "workerNodeId",
                    "workerNodeName",
                    "autoTeam",
                    "autoRunPlan",
                    "presetId",
                    "roles",
                    "maxParallelWorkers",
                    "maxRetries",
                    "autoApproveWorkers",
                    "autoMergeWorktrees",
                    "parentSessionId",
                    "focus",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "goal")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'goal'."))?;
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "title")?;
            let _ = opt_non_empty_str(obj, "agentId")?;
            let _ = opt_non_empty_str(obj, "agentName")?;
            let _ = opt_non_empty_str(obj, "model")?;
            let _ = opt_non_empty_str(obj, "mode")?;
            let _ = opt_non_empty_str(obj, "thoughtLevel")?;
            let _ = opt_non_empty_str(obj, "effortLevel")?;
            let _ = opt_non_empty_str(obj, "workerNodeId")?;
            let _ = opt_non_empty_str(obj, "workerNodeName")?;
            let _ = opt_bool(obj, "autoTeam")?;
            let _ = opt_bool(obj, "autoRunPlan")?;
            let _ = opt_non_empty_str(obj, "presetId")?;
            let _ = opt_int_in_range(obj, "maxParallelWorkers", 1, 8)?;
            let _ = opt_int_in_range(obj, "maxRetries", -1, 50)?;
            let _ = opt_bool(obj, "autoApproveWorkers")?;
            let _ = opt_bool(obj, "autoMergeWorktrees")?;
            let _ = opt_non_empty_str(obj, "parentSessionId")?;
            let _ = opt_bool(obj, "focus")?;
            if let Some(roles_val) = obj.get("roles") {
                if !roles_val.is_null() && !roles_val.is_array() {
                    return Err(AppControlError::invalid_params("'roles' must be an array."));
                }
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_get_teamwork_status" => {
            reject_unknown_keys(
                obj,
                &["runId", "sessionId", "includeNotes", "includeWorkerMessages"],
            )?;
            let run_id = opt_non_empty_str(obj, "runId")?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            if run_id.is_none() && session_id.is_none() {
                return Err(AppControlError::invalid_params(
                    "Provide either 'runId' or 'sessionId'.",
                ));
            }
            let _ = opt_bool(obj, "includeNotes")?;
            let _ = opt_non_empty_str(obj, "includeWorkerMessages")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_teamwork" => {
            reject_unknown_keys(
                obj,
                &[
                    "runId",
                    "sessionId",
                    "action",
                    "taskKey",
                    "feedback",
                    "reason",
                    "resetDownstream",
                    "assignedRole",
                    "targetNodeId",
                    "agentId",
                    "model",
                    "content",
                    "prompt",
                    "maxParallelWorkers",
                    "maxRetries",
                    "autoMergeWorktrees",
                ],
            )?;
            let run_id = opt_non_empty_str(obj, "runId")?;
            let session_id = opt_non_empty_str(obj, "sessionId")?;
            if run_id.is_none() && session_id.is_none() {
                return Err(AppControlError::invalid_params(
                    "Provide either 'runId' or 'sessionId'.",
                ));
            }
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "approve_plan",
                    "cancel",
                    "retry_task",
                    "skip_task",
                    "post_note",
                    "update_config",
                    "steer_orchestrator",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "taskKey")?;
            let _ = opt_non_empty_str(obj, "feedback")?;
            let _ = opt_non_empty_str(obj, "reason")?;
            let _ = opt_bool(obj, "resetDownstream")?;
            let _ = opt_non_empty_str(obj, "assignedRole")?;
            let _ = opt_non_empty_str(obj, "targetNodeId")?;
            let _ = opt_non_empty_str(obj, "agentId")?;
            let _ = opt_non_empty_str(obj, "model")?;
            let _ = opt_non_empty_str(obj, "content")?;
            let _ = opt_non_empty_str(obj, "prompt")?;
            let _ = opt_int_in_range(obj, "maxParallelWorkers", 1, 8)?;
            let _ = opt_int_in_range(obj, "maxRetries", -1, 50)?;
            let _ = opt_bool(obj, "autoMergeWorktrees")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_get_inbox" => {
            reject_unknown_keys(obj, &["projectId", "projectName", "includeReadNotifications"])?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_bool(obj, "includeReadNotifications")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_inbox" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "sessionId",
                    "snoozeMinutes",
                    "snoozeUntil",
                    "notificationId",
                    "itemId",
                    "projectId",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "snooze",
                    "unsnooze",
                    "mark_notification_read",
                    "mark_all_notifications_read",
                    "dismiss_notification",
                    "dismiss_all_notifications",
                    "dismiss_action_item",
                    "restore_action_item",
                    "clear_dismissed_action_items",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_int_in_range(obj, "snoozeMinutes", 1, 43200)?;
            let _ = opt_non_empty_str(obj, "snoozeUntil")?;
            let _ = opt_non_empty_str(obj, "notificationId")?;
            let _ = opt_non_empty_str(obj, "itemId")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_automations" => {
            reject_unknown_keys(obj, &["projectId", "projectName", "automationId", "runsLimit"])?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "automationId")?;
            let _ = opt_int_in_range(obj, "runsLimit", 1, 50)?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_automation" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "automationId",
                    "name",
                    "description",
                    "projectId",
                    "projectName",
                    "prompt",
                    "cronExpression",
                    "timezone",
                    "executionMode",
                    "teamPresetId",
                    "agentId",
                    "agentName",
                    "configOptions",
                    "targetNodeId",
                    "useWorktree",
                    "permissionPolicy",
                    "enabled",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["create", "update", "toggle", "delete", "trigger_now"])?;
            let _ = opt_non_empty_str(obj, "automationId")?;
            let _ = opt_non_empty_str(obj, "name")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "prompt")?;
            let _ = opt_non_empty_str(obj, "cronExpression")?;
            let _ = opt_non_empty_str(obj, "timezone")?;
            if let Some(m) = opt_non_empty_str(obj, "executionMode")? {
                validate_enum(&m, "executionMode", &["prompt", "teamwork", "enqueue_task"])?;
            }
            let _ = opt_non_empty_str(obj, "teamPresetId")?;
            let _ = opt_non_empty_str(obj, "agentId")?;
            let _ = opt_non_empty_str(obj, "agentName")?;
            if let Some(raw_opts) = obj.get("configOptions") {
                let opts = raw_opts.as_object().ok_or_else(|| {
                    AppControlError::invalid_params(
                        "'configOptions' must be an object of string values.",
                    )
                })?;
                for (key, value) in opts {
                    let key_ok = !key.trim().is_empty();
                    let value_ok = value
                        .as_str()
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false);
                    if !key_ok || !value_ok {
                        return Err(AppControlError::invalid_params(
                            "'configOptions' keys and values must be non-empty strings.",
                        ));
                    }
                }
                if let Some(mode) = opts
                    .get("queuedTaskExecutionMode")
                    .and_then(|v| v.as_str())
                {
                    validate_enum(
                        mode.trim(),
                        "queuedTaskExecutionMode",
                        &["prompt", "teamwork"],
                    )?;
                }
            }
            let _ = opt_non_empty_str(obj, "targetNodeId")?;
            let _ = opt_bool(obj, "useWorktree")?;
            if let Some(p) = opt_non_empty_str(obj, "permissionPolicy")? {
                validate_enum(&p, "permissionPolicy", &["allow-all", "read-only", "deny-all"])?;
            }
            let _ = opt_bool(obj, "enabled")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_get_session_git" => {
            reject_unknown_keys(obj, &["sessionId", "includeDiff", "includeBranches"])?;
            let _ = opt_non_empty_str(obj, "sessionId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;
            let _ = opt_bool(obj, "includeDiff")?;
            let _ = opt_bool(obj, "includeBranches")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_session_git" => {
            reject_unknown_keys(obj, &["action", "sessionId", "taskId", "message", "branch"])?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["commit", "push", "remove_worktree", "merge_teamwork_worktree"])?;
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_non_empty_str(obj, "taskId")?;
            let _ = opt_non_empty_str(obj, "message")?;
            let _ = opt_non_empty_str(obj, "branch")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_task_queue" => {
            reject_unknown_keys(obj, &["action", "taskId", "mergeWorktree"])?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["approve", "retry", "pause_all", "resume_all"])?;
            let _ = opt_non_empty_str(obj, "taskId")?;
            let _ = opt_bool(obj, "mergeWorktree")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_search_sessions" => {
            reject_unknown_keys(obj, &["query", "limit", "includeTags"])?;
            let _ = opt_non_empty_str(obj, "query")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'query'."))?;
            let _ = opt_int_in_range(obj, "limit", 1, 50)?;
            let _ = opt_bool(obj, "includeTags")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_session" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "sessionId",
                    "projectName",
                    "upToMessageId",
                    "tagName",
                    "tagColor",
                    "workerNodeId",
                    "workerNodeName",
                    "agentConnectionId",
                    "agentName",
                    "contextMode",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "fork",
                    "pin",
                    "unpin",
                    "add_tag",
                    "remove_tag",
                    "handoff_worker",
                    "compact",
                    "switch_agent",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "sessionId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'sessionId'."))?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "upToMessageId")?;
            let _ = opt_non_empty_str(obj, "tagName")?;
            let _ = opt_non_empty_str(obj, "tagColor")?;
            let _ = opt_non_empty_str(obj, "workerNodeId")?;
            let _ = opt_non_empty_str(obj, "workerNodeName")?;
            let _ = opt_non_empty_str(obj, "agentConnectionId")?;
            let _ = opt_non_empty_str(obj, "agentName")?;
            if let Some(cm) = opt_non_empty_str(obj, "contextMode")? {
                validate_enum(&cm, "contextMode", &["recent", "full", "compacted", "fresh"])?;
            }
            if action == "switch_agent"
                && obj.get("agentConnectionId").is_none()
                && obj.get("agentName").is_none()
            {
                return Err(AppControlError::invalid_params(
                    "Action 'switch_agent' requires 'agentConnectionId' or 'agentName'.",
                ));
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_get_usage_and_quotas" => {
            reject_unknown_keys(obj, &["timeframe", "includeQuotas", "forceRefreshQuotas"])?;
            if let Some(tf) = opt_non_empty_str(obj, "timeframe")? {
                validate_enum(&tf, "timeframe", &["24h", "7d", "30d", "all"])?;
            }
            let _ = opt_bool(obj, "includeQuotas")?;
            let _ = opt_bool(obj, "forceRefreshQuotas")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_list_team_presets" => {
            reject_unknown_keys(obj, &["projectId", "projectName"])?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_team_preset" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "presetId",
                    "name",
                    "description",
                    "projectId",
                    "projectName",
                    "roles",
                    "maxParallelWorkers",
                    "maxRetries",
                    "autoRunPlan",
                    "autoApproveWorkers",
                    "autoMergeWorktrees",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["create", "delete"])?;
            let _ = opt_non_empty_str(obj, "presetId")?;
            let _ = opt_non_empty_str(obj, "name")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_int_in_range(obj, "maxParallelWorkers", 1, 8)?;
            let _ = opt_int_in_range(obj, "maxRetries", -1, 50)?;
            let _ = opt_bool(obj, "autoRunPlan")?;
            let _ = opt_bool(obj, "autoApproveWorkers")?;
            let _ = opt_bool(obj, "autoMergeWorktrees")?;
            if let Some(r) = obj.get("roles") {
                if !r.is_null() && !r.is_array() {
                    return Err(AppControlError::invalid_params("'roles' must be an array."));
                }
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_list_workflows" => {
            reject_unknown_keys(
                obj,
                &[
                    "projectId",
                    "projectName",
                    "allProjects",
                    "sourceKind",
                    "category",
                    "query",
                    "includeShadowed",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_bool(obj, "allProjects")?;
            if let Some(sk) = opt_non_empty_str(obj, "sourceKind")? {
                validate_enum(&sk, "sourceKind", &["repo", "workspace", "builtin"])?;
            }
            let _ = opt_non_empty_str(obj, "category")?;
            let _ = opt_non_empty_str(obj, "query")?;
            let _ = opt_bool(obj, "includeShadowed")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_get_workflow" => {
            reject_unknown_keys(obj, &["workflowId", "projectId", "projectName"])?;
            let _ = opt_non_empty_str(obj, "workflowId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'workflowId'."))?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_validate_workflow" => {
            reject_unknown_keys(obj, &["rawContent", "format", "projectId", "projectName"])?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            match obj.get("rawContent") {
                Some(Value::String(_)) => {}
                Some(_) => {
                    return Err(AppControlError::invalid_params(
                        "'rawContent' must be a string.",
                    ));
                }
                None => {
                    return Err(AppControlError::invalid_params(
                        "Missing required 'rawContent'.",
                    ));
                }
            }
            if let Some(fmt) = opt_non_empty_str(obj, "format")? {
                validate_enum(&fmt, "format", &["yaml", "yml", "markdown", "md"])?;
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_workflow" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "targetScope",
                    "projectId",
                    "projectName",
                    "workflowId",
                    "sourceWorkflowId",
                    "slug",
                    "format",
                    "rawContent",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["save", "delete", "fork"])?;
            let target_scope = opt_non_empty_str(obj, "targetScope")?;
            if let Some(ref ts) = target_scope {
                validate_enum(ts, "targetScope", &["repo", "workspace"])?;
            }
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let workflow_id = opt_non_empty_str(obj, "workflowId")?;
            let source_workflow_id = opt_non_empty_str(obj, "sourceWorkflowId")?;
            let _ = opt_non_empty_str(obj, "slug")?;
            if let Some(fmt) = opt_non_empty_str(obj, "format")? {
                validate_enum(&fmt, "format", &["yaml", "yml", "markdown", "md"])?;
            }
            let raw_content = opt_non_empty_str(obj, "rawContent")?;
            match action.as_str() {
                "save" => {
                    if target_scope.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'save' requires 'targetScope' ('repo' or 'workspace').",
                        ));
                    }
                    if raw_content.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'save' requires non-empty 'rawContent'.",
                        ));
                    }
                }
                "delete" => {
                    if workflow_id.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'delete' requires 'workflowId'.",
                        ));
                    }
                }
                "fork" => {
                    if source_workflow_id.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'fork' requires 'sourceWorkflowId'.",
                        ));
                    }
                    if target_scope.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'fork' requires 'targetScope' ('repo' or 'workspace').",
                        ));
                    }
                }
                _ => {}
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_start_workflow" => {
            reject_unknown_keys(
                obj,
                &[
                    "workflowId",
                    "inputs",
                    "sessionId",
                    "projectId",
                    "projectName",
                    "presetId",
                    "workerNodeId",
                    "workerNodeName",
                    "goalOverride",
                    "agentConnectionId",
                    "agentId",
                    "agentName",
                    "model",
                    "mode",
                    "thoughtLevel",
                    "effortLevel",
                    "configOptions",
                    "title",
                    "parentSessionId",
                    "focus",
                ],
            )?;
            let _ = opt_non_empty_str(obj, "workflowId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'workflowId'."))?;
            if let Some(inputs_val) = obj.get("inputs") {
                if !inputs_val.is_null() && !inputs_val.is_object() {
                    return Err(AppControlError::invalid_params(
                        "'inputs' must be an object.",
                    ));
                }
            }
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "presetId")?;
            let _ = opt_non_empty_str(obj, "workerNodeId")?;
            let _ = opt_non_empty_str(obj, "workerNodeName")?;
            let _ = opt_non_empty_str(obj, "goalOverride")?;
            let _ = opt_non_empty_str(obj, "agentConnectionId")?;
            let _ = opt_non_empty_str(obj, "agentId")?;
            let _ = opt_non_empty_str(obj, "agentName")?;
            let _ = opt_non_empty_str(obj, "model")?;
            let _ = opt_non_empty_str(obj, "mode")?;
            let _ = opt_non_empty_str(obj, "thoughtLevel")?;
            let _ = opt_non_empty_str(obj, "effortLevel")?;
            if let Some(cfg_val) = obj.get("configOptions") {
                if !cfg_val.is_null() {
                    let Some(cfg_obj) = cfg_val.as_object() else {
                        return Err(AppControlError::invalid_params(
                            "'configOptions' must be an object mapping strings to strings.",
                        ));
                    };
                    for (k, v) in cfg_obj {
                        if !v.is_string() {
                            return Err(AppControlError::invalid_params(format!(
                                "'configOptions.{}' must be a string.",
                                k
                            )));
                        }
                    }
                }
            }
            if let Some(ref t) = opt_non_empty_str(obj, "title")? {
                if t.chars().count() > 200 {
                    return Err(AppControlError::invalid_params(
                        "'title' must be at most 200 characters.",
                    ));
                }
            }
            let _ = opt_non_empty_str(obj, "parentSessionId")?;
            let _ = opt_bool(obj, "focus")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_resolve_workflow_gate" => {
            reject_unknown_keys(obj, &["runId", "taskId", "decision", "note", "routeTo"])?;
            let _ = opt_non_empty_str(obj, "runId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'runId'."))?;
            let _ = opt_non_empty_str(obj, "taskId")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'taskId'."))?;
            let decision = opt_non_empty_str(obj, "decision")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'decision'."))?;
            if !matches!(
                decision.to_ascii_lowercase().as_str(),
                "approve" | "approved" | "request_changes" | "request-changes" | "rework" | "steer" | "abort" | "reject" | "cancel"
            ) {
                return Err(AppControlError::invalid_params(format!(
                    "Invalid 'decision' '{}'. Expected 'approve', 'request_changes', 'rework', or 'abort'.",
                    decision
                )));
            }
            if let Some(note_val) = obj.get("note") {
                if !note_val.is_null() {
                    let Some(s) = note_val.as_str() else {
                        return Err(AppControlError::invalid_params("'note' must be a string."));
                    };
                    if s.chars().count() > 8000 {
                        return Err(AppControlError::invalid_params(
                            "'note' must be at most 8000 characters.",
                        ));
                    }
                }
            }
            let _ = opt_non_empty_str(obj, "routeTo")?;
            Ok(Value::Object(obj.clone()))
        }
        "app_manage_workflow_webhooks" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "id",
                    "projectId",
                    "projectName",
                    "workflowId",
                    "workflowSlug",
                    "enabled",
                    "authMode",
                    "secretRef",
                    "customSecret",
                    "replayWindowSeconds",
                    "inputMapping",
                    "inputMappingJson",
                    "filterRules",
                    "filterRulesJson",
                    "endpointId",
                    "deliveryId",
                    "name",
                    "url",
                    "events",
                    "maxRetries",
                    "webhookId",
                    "runId",
                    "limit",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "create_inbound",
                    "list_inbound",
                    "update_inbound",
                    "delete_inbound",
                    "rotate_inbound_secret",
                    "list_inbound_deliveries",
                    "get_inbound_delivery",
                    "replay_delivery",
                    "create_outbound",
                    "list_outbound",
                    "update_outbound",
                    "delete_outbound",
                    "rotate_outbound_secret",
                    "list_outbound_deliveries",
                ],
            )?;
            let id = opt_non_empty_str(obj, "id")?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let workflow_id = opt_non_empty_str(obj, "workflowId")?;
            let _ = opt_non_empty_str(obj, "workflowSlug")?;
            let _ = opt_bool(obj, "enabled")?;
            if let Some(am) = opt_non_empty_str(obj, "authMode")? {
                validate_enum(&am, "authMode", &["hmac_sha256", "bearer", "either"])?;
            }
            let _ = opt_non_empty_str(obj, "secretRef")?;
            let _ = opt_non_empty_str(obj, "customSecret")?;
            let _ = opt_int_in_range(obj, "replayWindowSeconds", 1, 86_400)?;
            if let Some(mapping_val) = obj.get("inputMapping") {
                if !mapping_val.is_null() {
                    let Some(map_obj) = mapping_val.as_object() else {
                        return Err(AppControlError::invalid_params(
                            "'inputMapping' must be an object mapping input names to JSONPath strings.",
                        ));
                    };
                    for (k, v) in map_obj {
                        if !v.is_string() {
                            return Err(AppControlError::invalid_params(format!(
                                "'inputMapping.{}' must be a string.",
                                k
                            )));
                        }
                    }
                }
            }
            let _ = opt_non_empty_str(obj, "inputMappingJson")?;
            if let Some(filter_val) = obj.get("filterRules") {
                if !filter_val.is_null() && !filter_val.is_object() {
                    return Err(AppControlError::invalid_params(
                        "'filterRules' must be an object.",
                    ));
                }
            }
            let _ = opt_non_empty_str(obj, "filterRulesJson")?;
            let _ = opt_non_empty_str(obj, "endpointId")?;
            let delivery_id = opt_non_empty_str(obj, "deliveryId")?;
            let name = opt_non_empty_str(obj, "name")?;
            let url = opt_non_empty_str(obj, "url")?;
            if let Some(events_val) = obj.get("events") {
                if !events_val.is_null() {
                    let Some(arr) = events_val.as_array() else {
                        return Err(AppControlError::invalid_params(
                            "'events' must be an array of workflow event names.",
                        ));
                    };
                    for item in arr {
                        let Some(s) = item.as_str() else {
                            return Err(AppControlError::invalid_params(
                                "Each entry in 'events' must be a string.",
                            ));
                        };
                        validate_enum(
                            s,
                            "events[]",
                            &[
                                "*",
                                "workflow.run.started",
                                "workflow.gate.awaiting",
                                "workflow.gate.resolved",
                                "workflow.run.completed",
                                "workflow.run.failed",
                            ],
                        )?;
                    }
                }
            }
            let _ = opt_int_in_range(obj, "maxRetries", 0, 10)?;
            let _ = opt_non_empty_str(obj, "webhookId")?;
            let _ = opt_non_empty_str(obj, "runId")?;
            let _ = opt_int_in_range(obj, "limit", 1, 200)?;

            match action.as_str() {
                "create_inbound" => {
                    if workflow_id.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'create_inbound' requires 'workflowId'.",
                        ));
                    }
                }
                "update_inbound"
                | "delete_inbound"
                | "rotate_inbound_secret"
                | "update_outbound"
                | "delete_outbound"
                | "rotate_outbound_secret" => {
                    if id.is_none() {
                        return Err(AppControlError::invalid_params(format!(
                            "Action '{}' requires 'id'.",
                            action
                        )));
                    }
                }
                "get_inbound_delivery" | "replay_delivery" => {
                    if delivery_id.is_none() && id.is_none() {
                        return Err(AppControlError::invalid_params(format!(
                            "Action '{}' requires 'deliveryId' (or 'id').",
                            action
                        )));
                    }
                }
                "create_outbound" => {
                    if name.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'create_outbound' requires 'name'.",
                        ));
                    }
                    if url.is_none() {
                        return Err(AppControlError::invalid_params(
                            "Action 'create_outbound' requires 'url'.",
                        ));
                    }
                }
                _ => {}
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_sync_project_worker" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "projectId",
                    "projectName",
                    "workerNodeId",
                    "workerNodeName",
                    "direction",
                    "remoteWorkingDir",
                ],
            )?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(&action, "action", &["list_mappings", "preview", "push", "pull"])?;
            let _ = opt_non_empty_str(obj, "projectId")?;
            let _ = opt_non_empty_str(obj, "projectName")?;
            let _ = opt_non_empty_str(obj, "workerNodeId")?;
            let _ = opt_non_empty_str(obj, "workerNodeName")?;
            if let Some(dir) = opt_non_empty_str(obj, "direction")? {
                validate_enum(&dir, "direction", &["push", "pull"])?;
            }
            let _ = opt_non_empty_str(obj, "remoteWorkingDir")?;
            Ok(Value::Object(obj.clone()))
        }
        "captain_post_message" => {
            reject_unknown_keys(
                obj,
                &[
                    "content",
                    "kind",
                    "title",
                    "relatedSessionIds",
                    "needsAttention",
                    "suggestedActions",
                    "workstreamStatus",
                ],
            )?;
            let content = opt_non_empty_str(obj, "content")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'content'."))?;
            if content.chars().count() > 32_000 {
                return Err(AppControlError::invalid_params(
                    "'content' exceeds maximum length of 32000 characters.",
                ));
            }
            if let Some(kind) = opt_non_empty_str(obj, "kind")? {
                validate_enum(&kind, "kind", &["update", "summary", "alert", "milestone"])?;
            }
            if let Some(title) = opt_non_empty_str(obj, "title")? {
                if title.chars().count() > 160 {
                    return Err(AppControlError::invalid_params(
                        "'title' exceeds maximum length of 160 characters.",
                    ));
                }
            }
            if let Some(ids_val) = obj.get("relatedSessionIds") {
                if !ids_val.is_null() {
                    let arr = ids_val.as_array().ok_or_else(|| {
                        AppControlError::invalid_params(
                            "'relatedSessionIds' must be an array of strings.",
                        )
                    })?;
                    for item in arr {
                        if !item.is_string() {
                            return Err(AppControlError::invalid_params(
                                "'relatedSessionIds' items must be strings.",
                            ));
                        }
                    }
                }
            }
            if let Some(na_val) = obj.get("needsAttention") {
                if !na_val.is_null() && !na_val.is_boolean() {
                    return Err(AppControlError::invalid_params(
                        "'needsAttention' must be a boolean.",
                    ));
                }
            }
            if let Some(actions_val) = obj.get("suggestedActions") {
                if !actions_val.is_null() {
                    let arr = actions_val.as_array().ok_or_else(|| {
                        AppControlError::invalid_params(
                            "'suggestedActions' must be an array of { label, prompt } objects.",
                        )
                    })?;
                    if arr.len() > 6 {
                        return Err(AppControlError::invalid_params(
                            "'suggestedActions' supports at most 6 items.",
                        ));
                    }
                    for item in arr {
                        let item_obj = item.as_object().ok_or_else(|| {
                            AppControlError::invalid_params(
                                "'suggestedActions' items must be objects with 'label' and 'prompt'.",
                            )
                        })?;
                        reject_unknown_keys(item_obj, &["label", "prompt"])?;
                        let label = opt_non_empty_str(item_obj, "label")?.ok_or_else(|| {
                            AppControlError::invalid_params(
                                "'suggestedActions' item missing required 'label'.",
                            )
                        })?;
                        if label.chars().count() > 80 {
                            return Err(AppControlError::invalid_params(
                                "'suggestedActions[].label' exceeds maximum length of 80 characters.",
                            ));
                        }
                        let prompt = opt_non_empty_str(item_obj, "prompt")?.ok_or_else(|| {
                            AppControlError::invalid_params(
                                "'suggestedActions' item missing required 'prompt'.",
                            )
                        })?;
                        if prompt.chars().count() > 2_000 {
                            return Err(AppControlError::invalid_params(
                                "'suggestedActions[].prompt' exceeds maximum length of 2000 characters.",
                            ));
                        }
                    }
                }
            }
            if let Some(status) = opt_non_empty_str(obj, "workstreamStatus")? {
                validate_enum(&status, "workstreamStatus", &["ready", "merged", "failed"])?;
            }
            Ok(Value::Object(obj.clone()))
        }
        "captain_ask_user" => validate_ask_user_args(obj, true),
        "ask_user" => validate_ask_user_args(obj, false),
        "captain_manage_workstream" => {
            reject_unknown_keys(obj, &["action", "sessionId", "sessionIds", "status"])?;
            let action = opt_non_empty_str(obj, "action")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'action'."))?;
            validate_enum(
                &action,
                "action",
                &[
                    "dismiss_workstream",
                    "restore_workstream",
                    "set_workstream_status",
                ],
            )?;
            let single_id = opt_non_empty_str(obj, "sessionId")?;
            let mut has_batch_ids = false;
            if let Some(ids_val) = obj.get("sessionIds") {
                if !ids_val.is_null() {
                    let arr = ids_val.as_array().ok_or_else(|| {
                        AppControlError::invalid_params("'sessionIds' must be an array of strings.")
                    })?;
                    if arr.len() > 100 {
                        return Err(AppControlError::invalid_params(
                            "'sessionIds' supports at most 100 items.",
                        ));
                    }
                    for item in arr {
                        let s = item
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                AppControlError::invalid_params(
                                    "'sessionIds' items must be non-empty strings.",
                                )
                            })?;
                        if !s.is_empty() {
                            has_batch_ids = true;
                        }
                    }
                }
            }
            if single_id.is_none() && !has_batch_ids {
                return Err(AppControlError::invalid_params(
                    "Provide 'sessionId' or a non-empty 'sessionIds' array.",
                ));
            }
            let status = opt_non_empty_str(obj, "status")?;
            if let Some(ref st) = status {
                validate_enum(st, "status", &["ready", "merged", "failed"])?;
            }
            if action == "set_workstream_status" && status.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'status' ('ready', 'merged', or 'failed') for set_workstream_status.",
                ));
            }
            Ok(Value::Object(obj.clone()))
        }
        "captain_delegate_to_project" => {
            reject_unknown_keys(
                obj,
                &["projectId", "projectName", "goal", "task", "title", "focus"],
            )?;
            let project_id = opt_non_empty_str(obj, "projectId")?;
            let project_name = opt_non_empty_str(obj, "projectName")?;
            if project_id.is_none() && project_name.is_none() {
                return Err(AppControlError::invalid_params(
                    "Missing required 'projectId' or 'projectName'.",
                ));
            }
            let goal = opt_non_empty_str(obj, "goal")?;
            let task = opt_non_empty_str(obj, "task")?;
            let effective_goal = goal.or(task).ok_or_else(|| {
                AppControlError::invalid_params("Missing required 'goal' or 'task'.")
            })?;
            if effective_goal.chars().count() > 32_000 {
                return Err(AppControlError::invalid_params(
                    "'goal'/'task' exceeds maximum length of 32000 characters.",
                ));
            }
            if let Some(title) = opt_non_empty_str(obj, "title")? {
                if title.chars().count() > 160 {
                    return Err(AppControlError::invalid_params(
                        "'title' exceeds maximum length of 160 characters.",
                    ));
                }
            }
            if let Some(focus) = opt_non_empty_str(obj, "focus")? {
                if focus.chars().count() > 1_000 {
                    return Err(AppControlError::invalid_params(
                        "'focus' exceeds maximum length of 1000 characters.",
                    ));
                }
            }
            Ok(Value::Object(obj.clone()))
        }
        "app_check_for_update" => {
            reject_unknown_keys(obj, &[])?;
            Ok(json!({}))
        }
        "app_get_update_job" => {
            reject_unknown_keys(obj, &["jobId", "includeLog"])?;
            let job_id = opt_non_empty_str(obj, "jobId")?;
            let include_log = opt_bool(obj, "includeLog")?.unwrap_or(true);
            let mut out = Map::new();
            if let Some(job_id) = job_id {
                out.insert("jobId".to_string(), json!(job_id));
            }
            out.insert("includeLog".to_string(), json!(include_log));
            Ok(Value::Object(out))
        }
        "app_install_update_and_restart" => {
            reject_unknown_keys(obj, &["confirm", "version", "force", "waitForIdle"])?;
            let confirm = opt_bool(obj, "confirm")?.unwrap_or(false);
            let version = opt_non_empty_str(obj, "version")?;
            if let Some(v) = &version {
                if v.chars().count() > 64
                    || !v
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_'))
                {
                    return Err(AppControlError::invalid_params(
                        "Invalid 'version': expected a version like '0.1.150'.",
                    ));
                }
            }
            let force = opt_bool(obj, "force")?.unwrap_or(false);
            let wait_for_idle = opt_bool(obj, "waitForIdle")?.unwrap_or(false);
            if force && wait_for_idle {
                return Err(AppControlError::invalid_params(
                    "'force' and 'waitForIdle' cannot both be true.",
                ));
            }
            let mut out = Map::new();
            out.insert("confirm".to_string(), json!(confirm));
            out.insert("force".to_string(), json!(force));
            out.insert("waitForIdle".to_string(), json!(wait_for_idle));
            if let Some(v) = version {
                out.insert("version".to_string(), json!(v));
            }
            Ok(Value::Object(out))
        }
        "captain_schedule_wakeup" | "app_schedule_wakeup" => {
            reject_unknown_keys(
                obj,
                &[
                    "delaySeconds",
                    "reason",
                    "dedupeKey",
                    "intervalSeconds",
                    "maxFires",
                    "checkCommand",
                    "checkCwd",
                    "wakeOn",
                    "maxChecks",
                    "checkTimeoutSeconds",
                    "staleAfterSeconds",
                    "cooldownSeconds",
                    "validate",
                ],
            )?;
            let _ = opt_int_in_range(
                obj,
                "delaySeconds",
                crate::captain_wakeups::MIN_WAKEUP_DELAY_SECONDS,
                crate::captain_wakeups::MAX_WAKEUP_DELAY_SECONDS,
            )?
            .ok_or_else(|| AppControlError::invalid_params("Missing required 'delaySeconds'."))?;
            let reason = opt_non_empty_str(obj, "reason")?
                .ok_or_else(|| AppControlError::invalid_params("Missing required 'reason'."))?;
            if reason.chars().count() > crate::captain_wakeups::MAX_WAKEUP_REASON_CHARS {
                return Err(AppControlError::invalid_params(format!(
                    "'reason' exceeds maximum length of {} characters.",
                    crate::captain_wakeups::MAX_WAKEUP_REASON_CHARS
                )));
            }
            if let Some(dk) = opt_non_empty_str(obj, "dedupeKey")? {
                if dk.chars().count() > crate::captain_wakeups::MAX_WAKEUP_DEDUPE_KEY_CHARS {
                    return Err(AppControlError::invalid_params(format!(
                        "'dedupeKey' exceeds maximum length of {} characters.",
                        crate::captain_wakeups::MAX_WAKEUP_DEDUPE_KEY_CHARS
                    )));
                }
            }
            let _ = opt_int_in_range(
                obj,
                "intervalSeconds",
                crate::captain_wakeups::MIN_WAKEUP_INTERVAL_SECONDS,
                crate::captain_wakeups::MAX_WAKEUP_INTERVAL_SECONDS,
            )?;
            let _ = opt_int_in_range(obj, "maxFires", 1, crate::captain_wakeups::MAX_WAKEUP_FIRES)?;
            let check_command = opt_non_empty_str(obj, "checkCommand")?;
            if let Some(ref cmd) = check_command {
                if cmd.chars().count() > crate::captain_wakeups::MAX_WAKEUP_CHECK_COMMAND_CHARS {
                    return Err(AppControlError::invalid_params(format!(
                        "'checkCommand' exceeds maximum length of {} characters.",
                        crate::captain_wakeups::MAX_WAKEUP_CHECK_COMMAND_CHARS
                    )));
                }
            }
            let check_cwd = opt_non_empty_str(obj, "checkCwd")?;
            if let Some(ref cwd) = check_cwd {
                if cwd.chars().count() > crate::captain_wakeups::MAX_WAKEUP_CHECK_CWD_CHARS {
                    return Err(AppControlError::invalid_params(format!(
                        "'checkCwd' exceeds maximum length of {} characters.",
                        crate::captain_wakeups::MAX_WAKEUP_CHECK_CWD_CHARS
                    )));
                }
            }
            let wake_on = opt_non_empty_str(obj, "wakeOn")?;
            if let Some(ref mode) = wake_on {
                if !matches!(
                    mode.as_str(),
                    crate::models::CAPTAIN_WAKEUP_WAKE_ON_EXIT_0
                        | crate::models::CAPTAIN_WAKEUP_WAKE_ON_EXIT_NONZERO
                        | crate::models::CAPTAIN_WAKEUP_WAKE_ON_OUTPUT_CHANGED
                        | crate::models::CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED
                ) {
                    return Err(AppControlError::invalid_params(format!(
                        "Invalid 'wakeOn' '{}'. Expected 'exit_0', 'exit_nonzero', 'output_changed', or 'child_state_changed'.",
                        mode
                    )));
                }
            }
            let max_checks = opt_int_in_range(
                obj,
                "maxChecks",
                crate::captain_wakeups::MIN_WAKEUP_MAX_CHECKS,
                crate::captain_wakeups::MAX_WAKEUP_MAX_CHECKS,
            )?;
            let check_timeout_seconds = opt_int_in_range(
                obj,
                "checkTimeoutSeconds",
                crate::captain_wakeups::MIN_WAKEUP_CHECK_TIMEOUT_SECONDS,
                crate::captain_wakeups::MAX_WAKEUP_CHECK_TIMEOUT_SECONDS,
            )?;
            let stale_after_seconds = opt_int_in_range(
                obj,
                "staleAfterSeconds",
                crate::captain_wakeups::MIN_HEARTBEAT_STALE_AFTER_SECONDS,
                crate::captain_wakeups::MAX_HEARTBEAT_STALE_AFTER_SECONDS,
            )?;
            let cooldown_seconds = opt_int_in_range(
                obj,
                "cooldownSeconds",
                crate::captain_wakeups::MIN_HEARTBEAT_COOLDOWN_SECONDS,
                crate::captain_wakeups::MAX_HEARTBEAT_COOLDOWN_SECONDS,
            )?;
            let _ = opt_bool(obj, "validate")?;
            let is_heartbeat = wake_on.as_deref()
                == Some(crate::models::CAPTAIN_WAKEUP_WAKE_ON_CHILD_STATE_CHANGED);
            if is_heartbeat {
                if check_command.is_some() {
                    return Err(AppControlError::invalid_params(
                        "'wakeOn' 'child_state_changed' is a built-in child liveness heartbeat and cannot be combined with 'checkCommand'.",
                    ));
                }
                if check_cwd.is_some() || max_checks.is_some() || check_timeout_seconds.is_some() {
                    return Err(AppControlError::invalid_params(
                        "'checkCwd', 'maxChecks', and 'checkTimeoutSeconds' are not valid with 'wakeOn' 'child_state_changed'.",
                    ));
                }
            } else {
                if stale_after_seconds.is_some() || cooldown_seconds.is_some() {
                    return Err(AppControlError::invalid_params(
                        "'staleAfterSeconds' and 'cooldownSeconds' are only valid with 'wakeOn' 'child_state_changed'.",
                    ));
                }
                if check_command.is_none()
                    && (check_cwd.is_some()
                        || wake_on.is_some()
                        || max_checks.is_some()
                        || check_timeout_seconds.is_some())
                {
                    return Err(AppControlError::invalid_params(
                        "'checkCwd', 'wakeOn', 'maxChecks', and 'checkTimeoutSeconds' require 'checkCommand'.",
                    ));
                }
            }
            Ok(Value::Object(obj.clone()))
        }
        "captain_list_wakeups" | "app_list_wakeups" => {
            reject_unknown_keys(obj, &["sessionId", "includeChildren"])?;
            let _ = opt_non_empty_str(obj, "sessionId")?;
            let _ = opt_bool(obj, "includeChildren")?;
            Ok(Value::Object(obj.clone()))
        }
        "captain_cancel_wakeup" | "app_cancel_wakeup" => {
            reject_unknown_keys(obj, &["wakeupId", "dedupeKey"])?;
            let wid = opt_non_empty_str(obj, "wakeupId")?;
            let dk = opt_non_empty_str(obj, "dedupeKey")?;
            if wid.is_none() && dk.is_none() {
                return Err(AppControlError::invalid_params(
                    "Provide either 'wakeupId' or 'dedupeKey'.",
                ));
            }
            Ok(Value::Object(obj.clone()))
        }
        _ => Err(AppControlError::unknown_tool(name)),
    }
}
