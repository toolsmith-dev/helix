pub use helix_core::{acp, models};
pub mod commands;
pub mod db;
pub mod native_browser;
pub mod remote_server;

use std::sync::Arc;
use tauri::Manager;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    Quit,
}

pub fn should_hide_to_tray_on_close(window_label: &str) -> bool {
    window_label == "main"
}

pub fn resolve_tray_menu_action(menu_id: &str) -> Option<TrayAction> {
    match menu_id {
        "open" => Some(TrayAction::Open),
        "quit" => Some(TrayAction::Quit),
        _ => None,
    }
}

/// Returns true if a WebView2 native context menu item (by its `ICoreWebView2ContextMenuItem::Name`)
/// should be stripped from the main Helix window context menu.
///
/// Uses a blocklist of browser-chrome items so OS/Chromium spellcheck suggestions,
/// "Add to dictionary", Emoji, Undo/Redo, and Cut/Copy/Paste/Select All are always preserved.
pub fn should_remove_webview2_context_menu_item(name: &str) -> bool {
    matches!(
        name,
        "inspectElement"
            | "moreTools"
            | "other"
            | "viewSource"
            | "print"
            | "saveAs"
            | "saveImageAs"
            | "reload"
            | "back"
            | "forward"
            | "share"
            | "webCapture"
            | "webSelect"
            | "readAloud"
            | "smartSelect"
            | "createQrCode"
            | "writingDirection"
    )
}

/// Given a boolean slice marking which menu entries are separators, returns the ascending
/// indices of separators that should be removed (leading, trailing, or consecutive).
pub fn separator_indices_to_prune(is_separator: &[bool]) -> Vec<usize> {
    let mut to_remove = Vec::new();
    let mut seen_non_separator = false;
    let mut prev_kept_was_separator = false;

    for (idx, &is_sep) in is_separator.iter().enumerate() {
        if is_sep {
            if !seen_non_separator || prev_kept_was_separator {
                to_remove.push(idx);
            } else {
                prev_kept_was_separator = true;
            }
        } else {
            seen_non_separator = true;
            prev_kept_was_separator = false;
        }
    }

    // Trim any trailing kept separator(s)
    if prev_kept_was_separator {
        for idx in (0..is_separator.len()).rev() {
            if !is_separator[idx] {
                break;
            }
            if !to_remove.contains(&idx) {
                to_remove.push(idx);
            }
        }
        to_remove.sort_unstable();
    }

    to_remove
}

#[cfg(target_os = "windows")]
pub(crate) fn install_webview_context_menu_filter(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|platform_webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_11, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND,
            COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR,
        };
        use webview2_com::{take_pwstr, ContextMenuRequestedEventHandler};
        use windows_core::{Interface, PWSTR};

        unsafe {
            let Ok(webview) = platform_webview.controller().CoreWebView2() else {
                return;
            };
            let Ok(webview11) = webview.cast::<ICoreWebView2_11>() else {
                return;
            };
            let handler = ContextMenuRequestedEventHandler::create(Box::new(
                move |_sender, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let Ok(items) = args.MenuItems() else {
                        return Ok(());
                    };
                    let mut count: u32 = 0;
                    if items.Count(&mut count).is_err() || count == 0 {
                        return Ok(());
                    }

                    for i in (0..count).rev() {
                        let Ok(item) = items.GetValueAtIndex(i) else {
                            continue;
                        };
                        let mut raw_name = PWSTR::null();
                        if item.Name(&mut raw_name).is_ok() {
                            let name = take_pwstr(raw_name);
                            if should_remove_webview2_context_menu_item(&name) {
                                let _ = items.RemoveValueAtIndex(i);
                            }
                        }
                    }

                    let mut remaining: u32 = 0;
                    if items.Count(&mut remaining).is_ok() && remaining > 0 {
                        let mut kinds = Vec::with_capacity(remaining as usize);
                        for i in 0..remaining {
                            let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
                            if let Ok(item) = items.GetValueAtIndex(i) {
                                let _ = item.Kind(&mut kind);
                            }
                            kinds.push(kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR);
                        }
                        for idx in separator_indices_to_prune(&kinds).into_iter().rev() {
                            let _ = items.RemoveValueAtIndex(idx as u32);
                        }
                    }

                    Ok(())
                },
            ));
            let mut token: i64 = 0;
            let _ = webview11.add_ContextMenuRequested(&handler, &mut token);
        }
    });
}

fn show_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    #[cfg(all(desktop, not(debug_assertions)))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }));
    }

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));
    }

    #[cfg(target_os = "windows")]
    {
        builder = builder.plugin(
            tauri_plugin_snap_layout::init()
                .button_id("titlebar-maximize-btn")
                .cursor(tauri_plugin_snap_layout::SnapCursor::Hand)
                .build(),
        );
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if should_hide_to_tray_on_close(window.label()) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let (pool, acp_manager) = tauri::async_runtime::block_on(async move {
                let pool = db::init_db(&handle).await.expect("failed to init db");
                if let Err(e) =
                    helix_core::teamwork::engine::reconcile_interrupted_teamwork_runs(&pool, None)
                        .await
                {
                    eprintln!(
                        "[helix] Warning: failed to reconcile interrupted teamwork runs: {}",
                        e
                    );
                }
                let app_dir = handle
                    .path()
                    .app_data_dir()
                    .expect("failed to resolve app data directory");
                let secret_store = helix_core::secrets::SecretStore::init(Some(&app_dir))
                    .expect("failed to initialize secret store");
                let acp_manager = Arc::new(
                    commands::AcpSessionManager::with_secret_store_and_data_dir(
                        Arc::new(secret_store),
                        app_dir.clone(),
                    ),
                );
                acp_manager.start_idle_reaper();
                helix_core::storage::spawn_auto_retention_task(pool.clone(), acp_manager.clone());
                // Pre-warm shell/registry PATH discovery off the async executor so the first
                // ACP subprocess spawn does not pay the cold shell-probe cost on a tab switch.
                tokio::task::spawn_blocking(|| {
                    let _ = helix_core::acp::discovery::enriched_search_dirs();
                });
                let event_hub = Arc::new(helix_core::events::EventHub::with_default_capacity());
                let shared_event_sink =
                    commands::build_shared_event_sink(handle.clone(), event_hub.clone());
                handle.manage(event_hub.clone());
                handle.manage(shared_event_sink.clone());

                let embedded_server = remote_server::EmbeddedServerManager::default();
                let cfg = remote_server::load_config(&pool).await;
                if cfg.enabled {
                    let _ = embedded_server
                        .start(
                            &handle,
                            pool.clone(),
                            acp_manager.clone(),
                            event_hub.clone(),
                            shared_event_sink.clone(),
                            cfg,
                        )
                        .await;
                }
                handle.manage(pool.clone());
                handle.manage(acp_manager.clone());
                handle.manage(embedded_server);
                #[cfg(target_os = "windows")]
                {
                    acp_manager
                        .browser_pool
                        .set_native_driver(Arc::new(
                            native_browser::TauriNativeBrowserDriver::new(handle.clone()),
                        ))
                        .await;
                }
                (pool, acp_manager)
            });
            let _ = acp_manager;

            #[cfg(desktop)]
            {
                use tauri::menu::{Menu, MenuItem};
                use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};

                let open_item =
                    MenuItem::with_id(app, "open", "Open Helix", true, None::<&str>)?;
                let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

                let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                    .tooltip("Helix")
                    .menu(&menu)
                    .show_menu_on_left_click(cfg!(target_os = "macos"))
                    .on_menu_event(|app, event| {
                        match resolve_tray_menu_action(event.id.as_ref()) {
                            Some(TrayAction::Open) => show_main_window(app),
                            Some(TrayAction::Quit) => app.exit(0),
                            None => {}
                        }
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        } = event
                        {
                            show_main_window(tray.app_handle());
                        }
                    });

                if let Some(icon) = app.default_window_icon() {
                    tray_builder = tray_builder.icon(icon.clone());
                }
                if let Err(err) = tray_builder.build(app) {
                    eprintln!("[helix] Warning: failed to initialize system tray icon: {}", err);
                }

                #[cfg(not(debug_assertions))]
                {
                    use tauri_plugin_autostart::ManagerExt;
                    let autostart_handle = app.handle().clone();
                    tauri::async_runtime::block_on(async move {
                        if helix_core::service::get_app_setting(&pool, "autostart_initialized")
                            .await
                            .is_none()
                        {
                            let _ = autostart_handle.autolaunch().enable();
                            let _ = helix_core::service::set_app_setting(
                                &pool,
                                "autostart_initialized",
                                "true",
                            )
                            .await;
                        }
                    });
                }
                #[cfg(debug_assertions)]
                let _ = pool;
            }
            #[cfg(not(desktop))]
            let _ = pool;

            #[cfg(target_os = "windows")]
            if let Some(main_win) = app.get_webview_window("main") {
                install_webview_context_menu_filter(&main_win);
            }

            show_main_window(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::greet,
            commands::open_file_link,
            commands::create_project,
            commands::list_projects,
            commands::get_project,
            commands::update_project,
            commands::delete_project,
            commands::create_skill,
            commands::list_skills_for_project,
            commands::update_skill,
            commands::delete_skill,
            commands::list_agent_skills,
            commands::get_agent_skill,
            commands::save_agent_skill,
            commands::delete_agent_skill,
            commands::set_agent_skill_enabled,
            commands::get_agent_skills_catalog_injection_enabled,
            commands::set_agent_skills_catalog_injection_enabled,
            commands::create_session,
            commands::list_sessions_for_project,
            commands::list_standalone_sessions,
            commands::get_session,
            commands::update_session_title,
            commands::update_session_agent,
            commands::update_session_project,
            commands::delete_session,
            commands::create_message,
            commands::upload_attachment,
            commands::upload_attachment_bytes,
            commands::get_attachment_data,
            commands::get_attachment_storage_stats,
            commands::cleanup_attachments,
            commands::get_storage_stats,
            commands::preview_storage_cleanup,
            commands::run_storage_cleanup,
            commands::compact_database,
            commands::get_storage_retention_config,
            commands::update_storage_retention_config,
            commands::list_messages_for_session,
            commands::delete_message,
            commands::create_agent_connection,
            commands::list_agent_connections,
            commands::get_agent_connection,
            commands::update_agent_connection,
            commands::delete_agent_connection,
            commands::set_default_agent_connection,
            commands::detect_agent_executable,
            commands::detect_installed_agents,
            commands::bulk_create_agent_connections,
            commands::list_agent_auth_methods,
            commands::start_agent_auth,
            commands::submit_agent_auth_response,
            commands::cancel_agent_auth,
            commands::test_agent_connection,
            commands::check_session_agent_auth,
            commands::session_supports_images,
            commands::list_session_available_commands,
            commands::list_agent_acp_sessions,
            commands::import_acp_session,
            commands::read_subagent_activity,
            commands::read_swarm_members,
            commands::create_session_worktree,
            commands::commit_session_changes,
            commands::get_memory_config,
            commands::update_memory_config,
            commands::test_memory_connection,
            commands::list_hindsight_banks,
            commands::ensure_hindsight_bank,
            commands::get_memory_context,
            commands::get_agent_memory_status,
            commands::get_usage_report,
            commands::get_session_stats,
            commands::list_memories,
            commands::retain_memory,
            commands::recall_memories,
            commands::reflect_memories,
            commands::set_memory_pinned,
            commands::forget_memory,
            commands::clear_memories,
            commands::create_mcp_server,
            commands::list_mcp_servers,
            commands::update_mcp_server,
            commands::delete_mcp_server,
            commands::list_secrets,
            commands::create_secret,
            commands::upsert_secret,
            commands::update_secret,
            commands::delete_secret,
            commands::get_secret_store_info,
            commands::get_secrets_access_config,
            commands::save_secrets_access_config,
            commands::update_project_mcp_servers,
            commands::update_project_memory,
            commands::update_project_secrets_access,
            commands::update_session_mcp_servers,
            commands::get_quick_chat_permission_policy,
            commands::update_quick_chat_permission_policy,
            commands::get_terminal_config,
            commands::update_terminal_config,
            commands::list_available_shells,
            commands::get_browser_config,
            commands::update_browser_config,
            commands::get_app_control_config,
            commands::update_app_control_config,
            commands::get_custom_themes,
            commands::save_custom_themes,
            commands::generate_custom_theme,
            commands::respond_app_control,
            commands::detect_browser_executable,
            commands::browser_get_state,
            commands::browser_open,
            commands::browser_back,
            commands::browser_forward,
            commands::browser_reload,
            commands::browser_screenshot,
            commands::browser_scroll,
            commands::browser_click_at,
            commands::browser_send_key,
            commands::browser_manual_login,
            commands::browser_close,
            commands::browser_pick_element,
            commands::browser_popout_window,
            commands::native_browser_open,
            commands::native_browser_set_bounds,
            commands::native_browser_hide,
            commands::native_browser_get_url,
            commands::native_browser_nav,
            commands::native_browser_close,
            commands::open_external_browser_url,
            commands::pick_executable_file,
            commands::pick_directory,
            commands::list_filesystem_entries,
            commands::create_directory,
            commands::connect_acp_session,
            commands::probe_agent_config_options,
            commands::check_agent_supports_mcp_http,
            commands::set_session_config_option,
            commands::generate_session_handoff_summary,
            commands::switch_session_context,
            commands::respond_permission,
            commands::list_permission_rules,
            commands::list_secret_permission_rules,
            commands::delete_permission_rule,
            commands::cancel_prompt,
            commands::list_session_workspace_files,
            commands::read_session_workspace_file,
            commands::reveal_session_workspace_file,
            commands::read_session_workspace_file_for_download,
            commands::open_file_in_default_app,
            commands::download_session_workspace_file,
            commands::send_prompt,
            commands::get_session_live_state,
            commands::list_active_sessions,
            commands::get_autostart_enabled,
            commands::set_autostart_enabled,
            commands::get_embedded_server_status,
            commands::set_embedded_server_config,
            commands::generate_embedded_pairing_code,
            commands::list_embedded_paired_devices,
            commands::revoke_embedded_paired_device,
            commands::list_team_presets,
            commands::create_team_preset,
            commands::update_team_preset,
            commands::delete_team_preset,
            commands::generate_team_preset,
            commands::start_teamwork_run,
            commands::refine_teamwork_plan,
            commands::list_teamwork_runs_for_session,
            commands::get_teamwork_run_snapshot,
            commands::approve_teamwork_run,
            commands::resume_teamwork_run,
            commands::cancel_teamwork_run,
            commands::upsert_teamwork_task,
            commands::update_teamwork_task,
            commands::delete_teamwork_task,
            commands::retry_teamwork_task,
            commands::update_teamwork_run_config,
            commands::skip_teamwork_task,
            commands::add_teamwork_note,
            commands::merge_teamwork_task_worktree,
            commands::list_source_control_configs,
            commands::upsert_source_control_config,
            commands::delete_source_control_config,
            commands::test_source_control_connection,
            commands::detect_project_source_control,
            commands::get_project_git_branches,
            commands::checkout_project_git_branch,
            commands::get_project_source_control,
            commands::update_project_source_control,
            commands::delete_project_source_control,
            commands::list_pull_requests,
            commands::get_pull_request,
            commands::get_pull_request_diff,
            commands::create_pull_request,
            commands::comment_pull_request,
            commands::review_pull_request,
            commands::merge_pull_request,
            commands::checkout_pull_request_session,
            commands::get_session_git_branch,
            commands::push_session_git_branch,
            commands::list_issues,
            commands::get_issue,
            commands::create_issue,
            commands::comment_issue,
            commands::update_issue_state,
            commands::start_session_from_issue,
            commands::list_session_source_control_links,
            commands::link_session_source_control_item,
            commands::unlink_session_source_control_item,
            commands::list_chat_macros,
            commands::create_chat_macro,
            commands::update_chat_macro,
            commands::delete_chat_macro,
            commands::voice_get_status,
            commands::voice_download_model,
            commands::voice_cancel_download,
            commands::voice_delete_model,
            commands::voice_transcribe,
            commands::voice_reset_microphone_permission,
            commands::get_project_devin_config,
            commands::update_project_devin_config,
            commands::delete_project_devin_config,
            commands::list_devin_org_resources,
            commands::get_devin_session_status,
            commands::archive_devin_session,
            commands::unarchive_devin_session,
            commands::terminate_devin_session,
            commands::disconnect_session_acp,
            commands::sync_devin_session_messages,
            commands::open_session_window,
            commands::focus_session_window,
            commands::reattach_session_window,
            commands::list_worker_nodes,
            commands::get_worker_node,
            commands::create_worker_node,
            commands::update_worker_node,
            commands::delete_worker_node,
            commands::probe_worker_node,
            commands::probe_worker_agent_config_options,
            commands::list_project_node_mappings,
            commands::upsert_project_node_mapping,
            commands::delete_project_node_mapping,
            commands::get_local_worker_capabilities,
            commands::get_coordinator_advertise_url,
            commands::set_coordinator_advertise_url,
            commands::delegate_remote_task,
            commands::list_remote_delegations,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = event
            {
                if !has_visible_windows {
                    show_main_window(app);
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
