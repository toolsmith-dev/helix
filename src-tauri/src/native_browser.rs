use std::future::Future;
use std::pin::Pin;
#[cfg(target_os = "windows")]
use std::time::Duration;

use helix_core::browser::NativeBrowserDriver;
use serde_json::Value;
use tauri::{LogicalPosition, LogicalSize, Manager};

use crate::commands::{
    emit_to_helix_ui_webviews, native_browser_webview_label, parse_native_browser_url,
    session_window_label, sink_for,
};

pub const MAIN_WINDOW_LABEL: &str = "main";

/// Resolves the host window label for an agent-initiated native browser operation.
/// Prefers the detached session window (`session-<sanitized_id>`) when present,
/// falling back to `"main"`.
pub fn resolve_session_host_window_label<F>(session_id: &str, window_exists: F) -> Option<String>
where
    F: Fn(&str) -> bool,
{
    if !session_id.trim().is_empty() {
        let detached = session_window_label(session_id);
        if window_exists(&detached) {
            return Some(detached);
        }
    }
    if window_exists(MAIN_WINDOW_LABEL) {
        return Some(MAIN_WINDOW_LABEL.to_string());
    }
    None
}

/// Returns true when an existing child WebView is attached to a different parent
/// OS window than the target host window and must be recreated on the target window.
pub fn needs_reparent(current_window_label: &str, target_window_label: &str) -> bool {
    current_window_label != target_window_label
}

/// Picks the URL to load when recreating a child WebView on a new parent window.
/// Prefers a non-blank `requested_url`, then falls back to the WebView's `existing_url`,
/// and finally `"about:blank"`.
pub fn resolve_reparent_url(existing_url: Option<&str>, requested_url: Option<&str>) -> String {
    if let Some(req) = requested_url
        .map(str::trim)
        .filter(|u| !u.is_empty() && !u.eq_ignore_ascii_case("about:blank"))
    {
        return req.to_string();
    }
    if let Some(cur) = existing_url
        .map(str::trim)
        .filter(|u| !u.is_empty() && !u.eq_ignore_ascii_case("about:blank"))
    {
        return cur.to_string();
    }
    "about:blank".to_string()
}

/// Returns true iff the child WebView should be shown at the given bounds.
/// Hides when `!visible` or when width/height are non-finite or smaller than 2px.
pub fn should_show_native_browser_bounds(visible: bool, width: f64, height: f64) -> bool {
    visible && width.is_finite() && height.is_finite() && width >= 2.0 && height >= 2.0
}

pub fn resolve_session_host_window(
    app: &tauri::AppHandle,
    session_id: &str,
) -> Result<tauri::Window, String> {
    let label = resolve_session_host_window_label(session_id, |l| app.get_window(l).is_some())
        .ok_or_else(|| format!("Host window not found for session {}", session_id))?;
    app.get_window(&label)
        .ok_or_else(|| format!("Host window '{}' not found", label))
}

pub fn default_hidden_bounds(window: &tauri::Window) -> (f64, f64, f64, f64) {
    let win_w = window
        .inner_size()
        .ok()
        .map(|s| s.width as f64)
        .unwrap_or(1200.0);
    let init_w = 420.0_f64.min((win_w - 40.0).max(200.0));
    let init_x = (win_w - init_w).max(0.0);
    (init_x, 110.0, init_w, 520.0)
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_child_webview(
    app: &tauri::AppHandle,
    target_window: &tauri::Window,
    session_id: &str,
    url: tauri::Url,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<tauri::Webview, String> {
    let label = native_browser_webview_label(session_id);
    let safe_w = if width.is_finite() { width.max(1.0) } else { 1.0 };
    let safe_h = if height.is_finite() { height.max(1.0) } else { 1.0 };
    let safe_x = if x.is_finite() { x } else { 0.0 };
    let safe_y = if y.is_finite() { y } else { 0.0 };
    let nav_sink = sink_for(app);
    let nav_session_id = session_id.to_string();

    let builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(url))
        .on_navigation(move |nav_url| {
            nav_sink.emit(
                "native-browser-navigated",
                serde_json::json!({
                    "sessionId": nav_session_id,
                    "url": nav_url.as_str(),
                }),
            );
            true
        });
    #[cfg(target_os = "windows")]
    let builder = match crate::commands::configured_additional_browser_args(app) {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };

    let webview = target_window
        .add_child(
            builder,
            LogicalPosition::new(safe_x, safe_y),
            LogicalSize::new(safe_w, safe_h),
        )
        .map_err(|e| format!("Failed to create native browser webview: {}", e))?;

    if should_show_native_browser_bounds(visible, width, height) {
        let _ = webview.show();
    } else {
        let _ = webview.hide();
    }

    Ok(webview)
}

/// Closes any native child browser WebView (`helix-browser-<session_id>`)
/// associated with `session_id`, returning `true` if one was found and closed.
pub fn close_native_browser_webview(app: &tauri::AppHandle, session_id: &str) -> bool {
    let label = native_browser_webview_label(session_id);
    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.close();
        return true;
    }
    false
}

pub struct TauriNativeBrowserDriver {
    app: tauri::AppHandle,
}

impl TauriNativeBrowserDriver {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }

    fn ensure_child_webview(
        app: &tauri::AppHandle,
        session_id: &str,
        url: &str,
        visible: bool,
    ) -> Result<(), String> {
        let parsed = parse_native_browser_url(url)?;
        let target = parsed.as_str().to_string();

        let label = native_browser_webview_label(session_id);
        emit_to_helix_ui_webviews(
            app,
            "native-browser-agent-open",
            serde_json::json!({
                "sessionId": session_id,
                "url": target,
                "visible": visible,
            }),
        );

        let target_window = resolve_session_host_window(app, session_id)?;

        if let Some(webview) = app.get_webview(&label) {
            if needs_reparent(webview.window().label(), target_window.label()) {
                let existing_url = webview.url().ok().map(|u| u.to_string());
                let reparent_target =
                    resolve_reparent_url(existing_url.as_deref(), Some(&target));
                let reparent_parsed = parse_native_browser_url(&reparent_target)?;
                let _ = webview.close();
                let (init_x, init_y, init_w, init_h) = default_hidden_bounds(&target_window);
                spawn_child_webview(
                    app,
                    &target_window,
                    session_id,
                    reparent_parsed,
                    init_x,
                    init_y,
                    init_w,
                    init_h,
                    false,
                )?;
                return Ok(());
            }

            if target != "about:blank" {
                webview
                    .navigate(parsed)
                    .map_err(|e| format!("Failed to navigate native webview: {}", e))?;
            }
            return Ok(());
        }

        let (init_x, init_y, init_w, init_h) = default_hidden_bounds(&target_window);
        spawn_child_webview(
            app,
            &target_window,
            session_id,
            parsed,
            init_x,
            init_y,
            init_w,
            init_h,
            false,
        )?;

        Ok(())
    }

    async fn ensure_open_on_app(
        app: &tauri::AppHandle,
        session_id: String,
        url: String,
        visible: bool,
    ) -> Result<(), String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let app_clone = app.clone();
        app.run_on_main_thread(move || {
            let res = Self::ensure_child_webview(&app_clone, &session_id, &url, visible);
            let _ = tx.send(res);
        })
        .map_err(|e| format!("Failed to dispatch to main thread: {}", e))?;
        rx.await
            .map_err(|_| "Native browser main thread channel closed".to_string())?
    }
}

impl NativeBrowserDriver for TauriNativeBrowserDriver {
    fn ensure_open(
        &self,
        session_id: String,
        url: String,
        visible: bool,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> {
        let app = self.app.clone();
        Box::pin(async move { Self::ensure_open_on_app(&app, session_id, url, visible).await })
    }

    fn cdp_call(
        &self,
        session_id: String,
        method: String,
        params: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
        let app = self.app.clone();
        Box::pin(async move {
            #[cfg(target_os = "windows")]
            {
                let label = native_browser_webview_label(&session_id);
                if app.get_webview(&label).is_none() {
                    Self::ensure_open_on_app(
                        &app,
                        session_id.clone(),
                        "about:blank".to_string(),
                        false,
                    )
                    .await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }

                let webview = app
                    .get_webview(&label)
                    .ok_or_else(|| "Native browser webview is not open".to_string())?;
                let params_str =
                    serde_json::to_string(&params).unwrap_or_else(|_| "{}".to_string());
                let method_clone = method.clone();
                let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();

                webview
                    .with_webview(move |platform_webview| {
                        use std::sync::{Arc, Mutex};
                        use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
                        use windows_core::HSTRING;

                        let tx_opt = Arc::new(Mutex::new(Some(tx)));
                        let send_result = move |res: Result<Value, String>| {
                            if let Some(sender) = tx_opt.lock().ok().and_then(|mut g| g.take()) {
                                let _ = sender.send(res);
                            }
                        };

                        unsafe {
                            let controller = platform_webview.controller();
                            let core = match controller.CoreWebView2() {
                                Ok(c) => c,
                                Err(e) => {
                                    send_result(Err(format!("CoreWebView2 error: {}", e)));
                                    return;
                                }
                            };

                            let m_h = HSTRING::from(&method_clone);
                            let p_h = HSTRING::from(&params_str);
                            let send_cb = send_result.clone();
                            let handler = CallDevToolsProtocolMethodCompletedHandler::create(
                                Box::new(move |hr, json_str| {
                                    if let Err(e) = hr {
                                        send_cb(Err(format!("WebView2 CDP error: {}", e)));
                                        return Ok(());
                                    }
                                    let parsed = if json_str.trim().is_empty() {
                                        Value::Null
                                    } else {
                                        serde_json::from_str(&json_str).unwrap_or(Value::Null)
                                    };
                                    send_cb(Ok(parsed));
                                    Ok(())
                                }),
                            );

                            if let Err(e) = core.CallDevToolsProtocolMethod(&m_h, &p_h, &handler) {
                                send_result(Err(format!(
                                    "CallDevToolsProtocolMethod({}) failed: {}",
                                    method_clone, e
                                )));
                            }
                        }
                    })
                    .map_err(|e| format!("Failed to access WebView2: {}", e))?;

                tokio::time::timeout(Duration::from_secs(60), rx)
                    .await
                    .map_err(|_| format!("Native WebView2 CDP timed out waiting for {}", method))?
                    .map_err(|_| "Native WebView2 CDP response channel closed".to_string())?
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = (app, session_id, method, params);
                Err("Native WebView CDP is only supported on Windows".to_string())
            }
        })
    }

    fn close(
        &self,
        session_id: String,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> {
        let app = self.app.clone();
        Box::pin(async move {
            close_native_browser_webview(&app, &session_id);
            Ok(())
        })
    }
}
