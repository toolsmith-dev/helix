use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use futures::StreamExt;
use helix_core::acp::protocol::SessionUpdate;
use helix_core::db::init_db_at;
use helix_core::provider_quota::{ProviderQuotaKind, ProviderQuotaReport, ProviderQuotaService};
use helix_core::secrets::SecretStore;
use helix_core::service::{self, resolve_agent_by_id_or_name, run_headless_acp_prompt};
use helix_core::workflows::store::{validate_workflow, validate_workflow_with_context};
use helix_core::workflows::{
    WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowValidationDiagnostic,
    WorkflowValidationResult,
};
use serde_json::{json, Value};

use crate::schema::{extract_json_value, validate_against_schema};
use crate::{
    AgentsOptions, CliCommand, CliError, OutputFormat, QuotaOptions, RunOptions,
    WorkflowValidateOptions, EXIT_OK, EXIT_SCHEMA_VALIDATION_FAILED,
};

pub fn compose_prompt(
    prompt: Option<&str>,
    stdin_text: Option<&str>,
    schema_json: Option<&Value>,
) -> Result<String, CliError> {
    let p = prompt.map(str::trim).filter(|s| !s.is_empty());
    let s = stdin_text.map(str::trim).filter(|s| !s.is_empty());

    let mut base = match (p, s) {
        (Some(p), Some(s)) => format!("{p}\n\n<stdin>\n{s}\n</stdin>"),
        (Some(p), None) => p.to_string(),
        (None, Some(s)) => s.to_string(),
        (None, None) => {
            return Err(CliError::usage(
                "No prompt provided. Pass -p \"...\" or pipe input via stdin.",
            ));
        }
    };

    if let Some(schema) = schema_json {
        let pretty = serde_json::to_string_pretty(schema).unwrap_or_else(|_| schema.to_string());
        base.push_str(&format!(
            "\n\nReturn ONLY valid JSON matching this JSON Schema (no extra commentary):\n```json\n{pretty}\n```"
        ));
    }

    Ok(base)
}

pub fn load_output_schema(spec: &str) -> Result<Value, CliError> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(CliError::usage("--output-schema cannot be empty"));
    }
    if trimmed.starts_with('{') {
        return serde_json::from_str::<Value>(trimmed)
            .map_err(|e| CliError::usage(format!("Invalid inline --output-schema JSON: {e}")));
    }
    let raw = std::fs::read_to_string(trimmed).map_err(|e| {
        CliError::usage(format!(
            "Failed to read --output-schema file '{}': {e}",
            trimmed
        ))
    })?;
    serde_json::from_str::<Value>(&raw)
        .map_err(|e| CliError::usage(format!("Invalid JSON in schema file '{}': {e}", trimmed)))
}

pub fn resolve_default_db_path(explicit: Option<PathBuf>) -> PathBuf {
    if let Some(p) = explicit {
        return p;
    }
    if let Ok(env_db) = std::env::var("HELIX_DB") {
        let trimmed = env_db.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let cwd_db = PathBuf::from("helix-server.db");
    if cwd_db.exists() {
        return cwd_db;
    }

    #[cfg(windows)]
    {
        if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let server_db = PathBuf::from(&local_app)
                .join("helix-server")
                .join("helix-server.db");
            if server_db.exists() {
                return server_db;
            }
            let desktop_db = PathBuf::from(&local_app)
                .join("com.helix.acp")
                .join("helix.db");
            if desktop_db.exists() {
                return desktop_db;
            }
            return server_db;
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            let server_db = PathBuf::from(&xdg)
                .join("helix-server")
                .join("helix-server.db");
            if server_db.exists() {
                return server_db;
            }
        }
        if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            let server_db = PathBuf::from(&home)
                .join(".local")
                .join("share")
                .join("helix-server")
                .join("helix-server.db");
            if server_db.exists() {
                return server_db;
            }
            return server_db;
        }
    }

    cwd_db
}

pub async fn execute_command<W: Write + Send + 'static>(
    cmd: CliCommand,
    stdin_text: Option<String>,
    out: Arc<StdMutex<W>>,
) -> Result<i32, CliError> {
    match cmd {
        CliCommand::Help => {
            write_line(&out, &crate::help_text());
            Ok(EXIT_OK)
        }
        CliCommand::Version => {
            write_line(&out, &format!("helix-cli {}", env!("CARGO_PKG_VERSION")));
            Ok(EXIT_OK)
        }
        CliCommand::Agents(opts) => execute_agents(opts, out).await,
        CliCommand::Quota(opts) => execute_quota(opts, out).await,
        CliCommand::WorkflowValidate(opts) => execute_workflow_validate(opts, out).await,
        CliCommand::Run(opts) => execute_run(opts, stdin_text, out).await,
    }
}

fn workflow_format_for_path(path: &Path) -> Option<WorkflowFormat> {
    let ext = path.extension().and_then(|e| e.to_str())?;
    if ext.eq_ignore_ascii_case("md") {
        Some(WorkflowFormat::Markdown)
    } else if ext.eq_ignore_ascii_case("yaml") || ext.eq_ignore_ascii_case("yml") {
        Some(WorkflowFormat::Yaml)
    } else {
        None
    }
}

fn collect_dir_workflow_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), CliError> {
    let entries = fs::read_dir(dir).map_err(|e| {
        CliError::runtime(format!(
            "Failed to read directory '{}': {e}",
            dir.display()
        ))
    })?;
    let mut entries: Vec<fs::DirEntry> = entries
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CliError::runtime(format!("Failed to read directory '{}': {e}", dir.display())))?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let file_type = entry.file_type().map_err(|e| {
            CliError::runtime(format!("Failed to inspect '{}': {e}", path.display()))
        })?;
        if file_type.is_dir() {
            collect_dir_workflow_files(&path, out)?;
        } else if file_type.is_file() && workflow_format_for_path(&path).is_some() {
            out.push(path);
        }
    }
    Ok(())
}

fn collect_workflow_paths(
    inputs: &[PathBuf],
) -> Result<Vec<(PathBuf, WorkflowFormat)>, CliError> {
    let mut collected: Vec<(PathBuf, WorkflowFormat)> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for input in inputs {
        let metadata = fs::metadata(input).map_err(|e| {
            CliError::runtime(format!("Failed to access '{}': {e}", input.display()))
        })?;
        if metadata.is_dir() {
            let mut dir_files = Vec::new();
            collect_dir_workflow_files(input, &mut dir_files)?;
            dir_files.sort();
            for path in dir_files {
                if seen.insert(path.clone()) {
                    let Some(format) = workflow_format_for_path(&path) else {
                        continue;
                    };
                    collected.push((path, format));
                }
            }
        } else if metadata.is_file() {
            let Some(format) = workflow_format_for_path(input) else {
                return Err(CliError::usage(format!(
                    "Unsupported workflow file extension for '{}'. Expected .yaml, .yml, or .md",
                    input.display()
                )));
            };
            if seen.insert(input.clone()) {
                collected.push((input.clone(), format));
            }
        } else {
            return Err(CliError::runtime(format!(
                "Path '{}' is not a regular file or directory",
                input.display()
            )));
        }
    }
    Ok(collected)
}

fn workflow_validation_effective_valid(result: &WorkflowValidationResult, strict: bool) -> bool {
    if !result.valid {
        return false;
    }
    if strict {
        !result
            .diagnostics
            .iter()
            .any(|d| d.severity == WorkflowDiagnosticSeverity::Warning)
    } else {
        true
    }
}

fn workflow_diagnostic_severity_str(severity: WorkflowDiagnosticSeverity) -> &'static str {
    match severity {
        WorkflowDiagnosticSeverity::Error => "error",
        WorkflowDiagnosticSeverity::Warning => "warning",
    }
}

fn format_workflow_diagnostic_text(diag: &WorkflowValidationDiagnostic) -> String {
    let severity = workflow_diagnostic_severity_str(diag.severity);
    let line = diag.line.map(|l| format!(" line {l}")).unwrap_or_default();
    let path = if diag.path.trim().is_empty() {
        String::new()
    } else {
        format!(" at {}", diag.path)
    };
    format!("  {severity} [{}]{line}{path}: {}", diag.code, diag.message)
}

fn serialize_workflow_diagnostic(diag: &WorkflowValidationDiagnostic) -> Value {
    serde_json::to_value(diag).unwrap_or_else(|_| {
        json!({
            "path": diag.path,
            "line": diag.line,
            "severity": workflow_diagnostic_severity_str(diag.severity),
            "code": diag.code,
            "message": diag.message,
        })
    })
}

async fn execute_workflow_validate<W: Write + Send + 'static>(
    opts: WorkflowValidateOptions,
    out: Arc<StdMutex<W>>,
) -> Result<i32, CliError> {
    let db = match opts.db_path.as_ref() {
        Some(db_path) => {
            if !db_path.is_file() {
                return Err(CliError::runtime(format!(
                    "Helix database not found: {}",
                    db_path.display()
                )));
            }
            Some(init_db_at(db_path).await.map_err(|e| {
                CliError::runtime(format!(
                    "Failed to open Helix database '{}': {e}",
                    db_path.display()
                ))
            })?)
        }
        None => None,
    };

    let files = collect_workflow_paths(&opts.paths)?;
    let mut results: Vec<(PathBuf, WorkflowFormat, WorkflowValidationResult, bool)> =
        Vec::with_capacity(files.len());
    for (path, format) in files {
        let raw = fs::read_to_string(&path).map_err(|e| {
            CliError::runtime(format!("Failed to read '{}': {e}", path.display()))
        })?;
        let validation = match db.as_ref() {
            Some(db) => {
                validate_workflow_with_context(db, &raw, Some(format), opts.project_id.as_deref())
                    .await
            }
            None => validate_workflow(&raw, Some(format)),
        };
        let valid = workflow_validation_effective_valid(&validation, opts.strict);
        results.push((path, format, validation, valid));
    }

    let all_valid = results.iter().all(|(_, _, _, valid)| *valid);
    let include_warnings_as_invalid = opts.strict;

    match opts.format {
        OutputFormat::Json | OutputFormat::Ndjson => {
            let files_json: Vec<Value> = results
                .iter()
                .map(|(path, format, validation, valid)| {
                    json!({
                        "file": path.to_string_lossy(),
                        "format": format.as_str(),
                        "valid": valid,
                        "diagnostics": validation.diagnostics.iter().map(serialize_workflow_diagnostic).collect::<Vec<_>>(),
                    })
                })
                .collect();
            let flattened_json: Vec<Value> = results
                .iter()
                .flat_map(|(path, _, validation, _)| {
                    let file = path.to_string_lossy().to_string();
                    validation.diagnostics.iter().map(move |diag| {
                        let mut obj = serialize_workflow_diagnostic(diag);
                        if let Some(map) = obj.as_object_mut() {
                            map.insert("file".to_string(), json!(file));
                        }
                        obj
                    })
                })
                .collect();
            let payload = json!({
                "valid": all_valid,
                "strict": include_warnings_as_invalid,
                "files": files_json,
                "diagnostics": flattened_json,
            });
            write_line(
                &out,
                &serde_json::to_string_pretty(&payload)
                    .unwrap_or_else(|_| "{\"valid\":false}".to_string()),
            );
        }
        OutputFormat::Text => {
            for (path, format, validation, valid) in &results {
                let strict_warning_failure = *valid == false
                    && validation.valid
                    && opts.strict
                    && validation
                        .diagnostics
                        .iter()
                        .any(|d| d.severity == WorkflowDiagnosticSeverity::Warning);
                let status = if *valid {
                    "OK".to_string()
                } else if strict_warning_failure {
                    "INVALID (strict: warnings treated as errors)".to_string()
                } else {
                    "INVALID".to_string()
                };
                write_line(
                    &out,
                    &format!("{}: {status} ({})", path.display(), format.as_str()),
                );
                for diag in &validation.diagnostics {
                    write_line(&out, &format_workflow_diagnostic_text(diag));
                }
            }
            let valid_count = results.iter().filter(|(_, _, _, valid)| *valid).count();
            let invalid_count = results.len() - valid_count;
            write_line(
                &out,
                &format!(
                    "Summary: {} files, {} valid, {} invalid",
                    results.len(),
                    valid_count,
                    invalid_count
                ),
            );
        }
    }

    Ok(if all_valid {
        EXIT_OK
    } else {
        EXIT_SCHEMA_VALIDATION_FAILED
    })
}

async fn execute_agents<W: Write + Send + 'static>(
    opts: AgentsOptions,
    out: Arc<StdMutex<W>>,
) -> Result<i32, CliError> {
    let server_url = opts
        .server_url
        .or_else(|| std::env::var("HELIX_SERVER_URL").ok().filter(|s| !s.trim().is_empty()));
    let server_token = opts
        .server_token
        .or_else(|| std::env::var("HELIX_SERVER_TOKEN").ok().filter(|s| !s.trim().is_empty()));

    let agents: Vec<Value> = if let Some(url) = server_url {
        let client = reqwest::Client::new();
        let val = rpc_post(&client, &url, server_token.as_deref(), "list_agent_connections", json!({})).await?;
        val.as_array().cloned().unwrap_or_default()
    } else {
        let db_path = resolve_default_db_path(opts.db_path);
        let db = init_db_at(&db_path)
            .await
            .map_err(|e| CliError::runtime(format!("Failed to open Helix database: {e}")))?;
        let list = service::list_agent_connections(&db)
            .await
            .map_err(CliError::runtime)?;
        serde_json::to_value(list)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
    };

    match opts.format {
        OutputFormat::Json | OutputFormat::Ndjson => {
            write_line(
                &out,
                &serde_json::to_string_pretty(&agents).unwrap_or_else(|_| "[]".to_string()),
            );
        }
        OutputFormat::Text => {
            if agents.is_empty() {
                write_line(&out, "No configured agents found.");
            } else {
                for a in agents {
                    let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("?");
                    let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("?");
                    let transport = a.get("transport").and_then(|v| v.as_str()).unwrap_or("?");
                    let is_def = a.get("is_default").and_then(|v| v.as_bool()).unwrap_or(false);
                    let marker = if is_def { " (default)" } else { "" };
                    write_line(&out, &format!("{name}{marker}\t{id}\t[{transport}]"));
                }
            }
        }
    }

    Ok(EXIT_OK)
}

async fn execute_quota<W: Write + Send + 'static>(
    opts: QuotaOptions,
    out: Arc<StdMutex<W>>,
) -> Result<i32, CliError> {
    let server_url = opts
        .server_url
        .or_else(|| std::env::var("HELIX_SERVER_URL").ok().filter(|s| !s.trim().is_empty()));
    let server_token = opts
        .server_token
        .or_else(|| std::env::var("HELIX_SERVER_TOKEN").ok().filter(|s| !s.trim().is_empty()));

    let report: ProviderQuotaReport = if let Some(url) = server_url {
        let client = reqwest::Client::new();
        let val = rpc_post(
            &client,
            &url,
            server_token.as_deref(),
            "get_provider_quotas",
            json!({
                "forceRefresh": opts.force_refresh,
                "provider": opts.provider,
            }),
        )
        .await?;
        serde_json::from_value(val)
            .map_err(|e| CliError::runtime(format!("Invalid quota report from server: {e}")))?
    } else {
        let filter = match opts.provider.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => Some(
                ProviderQuotaKind::parse(p)
                    .ok_or_else(|| CliError::usage(format!("Unsupported provider '{p}'")))?,
            ),
            None => None,
        };
        let svc = ProviderQuotaService::default();
        svc.get_report(opts.force_refresh, filter).await
    };

    match opts.format {
        OutputFormat::Json | OutputFormat::Ndjson => {
            write_line(
                &out,
                &serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string()),
            );
        }
        OutputFormat::Text => {
            for p in &report.providers {
                let summary = match p.primary_remaining_percent {
                    Some(rem) => format!("{:.0}% remaining", rem),
                    None => format!("{:?}", p.status).to_lowercase(),
                };
                let plan_str = p
                    .plan
                    .as_deref()
                    .map(|pl| format!(" ({pl})"))
                    .unwrap_or_default();
                write_line(&out, &format!("{}{}: {}", p.label, plan_str, summary));
                for w in &p.windows {
                    let reset = w
                        .reset_in_seconds
                        .map(format_countdown)
                        .unwrap_or_else(|| "—".to_string());
                    write_line(
                        &out,
                        &format!(
                            "  - {}: {:.0}% used / {:.0}% left (resets in {})",
                            w.label, w.used_percent, w.remaining_percent, reset
                        ),
                    );
                }
            }
        }
    }

    Ok(EXIT_OK)
}

async fn execute_run<W: Write + Send + 'static>(
    opts: RunOptions,
    stdin_text: Option<String>,
    out: Arc<StdMutex<W>>,
) -> Result<i32, CliError> {
    let schema_json = match opts.output_schema.as_deref() {
        Some(spec) => Some(load_output_schema(spec)?),
        None => None,
    };

    let full_prompt = compose_prompt(
        opts.prompt.as_deref(),
        stdin_text.as_deref(),
        schema_json.as_ref(),
    )?;

    let server_url = opts
        .server_url
        .clone()
        .or_else(|| std::env::var("HELIX_SERVER_URL").ok().filter(|s| !s.trim().is_empty()));
    let server_token = opts
        .server_token
        .clone()
        .or_else(|| std::env::var("HELIX_SERVER_TOKEN").ok().filter(|s| !s.trim().is_empty()));
    let agent_selector = opts
        .agent
        .clone()
        .or_else(|| std::env::var("HELIX_AGENT").ok().filter(|s| !s.trim().is_empty()));

    let outcome = if let Some(url) = server_url {
        run_via_server(
            &url,
            server_token.as_deref(),
            agent_selector.as_deref(),
            opts.session_id.as_deref(),
            &full_prompt,
            opts.format,
            Duration::from_secs(opts.timeout_secs),
            out.clone(),
        )
        .await?
    } else {
        run_direct_local(
            &opts,
            agent_selector.as_deref(),
            &full_prompt,
            out.clone(),
        )
        .await?
    };

    // Validate against JSON Schema if requested.
    let parsed_json = if let Some(schema) = &schema_json {
        let extracted = extract_json_value(&outcome.output_text)
            .map_err(|e| CliError::schema_failed(e, vec!["Output is not valid JSON".to_string()]))?;
        if let Err(errors) = validate_against_schema(&extracted, schema) {
            if opts.format == OutputFormat::Ndjson {
                write_ndjson(
                    &out,
                    json!({
                        "type": "schema_error",
                        "errors": errors,
                        "output": outcome.output_text,
                    }),
                );
            }
            return Err(CliError::schema_failed(
                format!(
                    "Output failed --output-schema validation ({} error(s))",
                    errors.len()
                ),
                errors,
            ));
        }
        Some(extracted)
    } else {
        None
    };

    match opts.format {
        OutputFormat::Text => {
            if let Some(valid_json) = parsed_json {
                write_line(
                    &out,
                    &serde_json::to_string_pretty(&valid_json)
                        .unwrap_or_else(|_| outcome.output_text.clone()),
                );
            } else if !outcome.streamed_text {
                write_line(&out, &outcome.output_text);
            } else if !outcome.output_text.ends_with('\n') {
                write_raw(&out, "\n");
            }
        }
        OutputFormat::Json => {
            let envelope = json!({
                "ok": true,
                "agentId": outcome.agent_id,
                "agentName": outcome.agent_name,
                "sessionId": outcome.session_id,
                "stopReason": outcome.stop_reason,
                "output": outcome.output_text,
                "structuredOutput": parsed_json,
                "usage": outcome.usage,
                "permissionDecisions": outcome.permission_decisions,
            });
            write_line(
                &out,
                &serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| "{}".to_string()),
            );
        }
        OutputFormat::Ndjson => {
            write_ndjson(
                &out,
                json!({
                    "type": "done",
                    "ok": true,
                    "agentId": outcome.agent_id,
                    "agentName": outcome.agent_name,
                    "sessionId": outcome.session_id,
                    "stopReason": outcome.stop_reason,
                    "output": outcome.output_text,
                    "structuredOutput": parsed_json,
                    "usage": outcome.usage,
                }),
            );
        }
    }

    Ok(EXIT_OK)
}

struct RunOutcome {
    agent_id: String,
    agent_name: String,
    session_id: String,
    output_text: String,
    stop_reason: Option<String>,
    usage: Option<Value>,
    permission_decisions: Value,
    streamed_text: bool,
}

async fn run_direct_local<W: Write + Send + 'static>(
    opts: &RunOptions,
    agent_selector: Option<&str>,
    full_prompt: &str,
    out: Arc<StdMutex<W>>,
) -> Result<RunOutcome, CliError> {
    let db_path = resolve_default_db_path(opts.db_path.clone());
    let db = init_db_at(&db_path)
        .await
        .map_err(|e| CliError::runtime(format!("Failed to open Helix database: {e}")))?;
    let secret_store = SecretStore::init(db_path.parent())
        .map_err(|e| CliError::runtime(format!("Failed to initialize secret store: {e}")))?;

    let agent = resolve_agent_by_id_or_name(&db, agent_selector)
        .await
        .map_err(CliError::agent_not_found)?;

    let cwd = opts
        .cwd
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
        .to_string_lossy()
        .to_string();

    let format = opts.format;
    let stream_text = format == OutputFormat::Text && opts.output_schema.is_none();
    let out_cb = out.clone();

    if format == OutputFormat::Ndjson {
        write_ndjson(
            &out,
            json!({
                "type": "start",
                "mode": "direct",
                "agentId": agent.id,
                "agentName": agent.name,
                "cwd": cwd,
            }),
        );
    }

    let result = run_headless_acp_prompt(
        &db,
        &secret_store,
        &agent,
        cwd,
        full_prompt.to_string(),
        opts.permission_policy.clone(),
        opts.config_overrides.clone(),
        Duration::from_secs(opts.timeout_secs),
        move |update| match update {
            SessionUpdate::TextDelta { delta } => {
                if stream_text {
                    write_raw(&out_cb, delta);
                } else if format == OutputFormat::Ndjson {
                    write_ndjson(&out_cb, json!({ "type": "delta", "text": delta }));
                }
            }
            SessionUpdate::ThoughtDelta { delta } => {
                if format == OutputFormat::Ndjson {
                    write_ndjson(&out_cb, json!({ "type": "thought", "text": delta }));
                }
            }
            SessionUpdate::ToolCall {
                tool_call_id,
                title,
                status,
                ..
            } => {
                if format == OutputFormat::Ndjson {
                    write_ndjson(
                        &out_cb,
                        json!({
                            "type": "tool_call",
                            "toolCallId": tool_call_id,
                            "title": title,
                            "status": status,
                        }),
                    );
                }
            }
            SessionUpdate::Usage { usage } => {
                if format == OutputFormat::Ndjson {
                    write_ndjson(&out_cb, json!({ "type": "usage", "usage": usage }));
                }
            }
            _ => {}
        },
    )
    .await
    .map_err(|e| {
        if e.contains("Timed out") {
            CliError::timeout(e)
        } else {
            CliError::runtime(e)
        }
    })?;

    Ok(RunOutcome {
        agent_id: result.agent_id,
        agent_name: result.agent_name,
        session_id: result.acp_session_id,
        output_text: result.output_text,
        stop_reason: result.stop_reason,
        usage: result.usage,
        permission_decisions: serde_json::to_value(&result.permission_decisions)
            .unwrap_or_else(|_| json!([])),
        streamed_text: stream_text,
    })
}

#[allow(clippy::too_many_arguments)]
async fn run_via_server<W: Write + Send + 'static>(
    server_url: &str,
    token: Option<&str>,
    agent_selector: Option<&str>,
    existing_session_id: Option<&str>,
    full_prompt: &str,
    format: OutputFormat,
    timeout: Duration,
    out: Arc<StdMutex<W>>,
) -> Result<RunOutcome, CliError> {
    let base = server_url.trim().trim_end_matches('/');
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| CliError::runtime(format!("Failed to build HTTP client: {e}")))?;

    let agents_val = rpc_post(&client, base, token, "list_agent_connections", json!({})).await?;
    let agents = agents_val.as_array().cloned().unwrap_or_default();

    let selected_agent = if let Some(sel) = agent_selector.map(str::trim).filter(|s| !s.is_empty()) {
        let lower = sel.to_ascii_lowercase();
        agents
            .iter()
            .find(|a| a.get("id").and_then(|v| v.as_str()) == Some(sel))
            .or_else(|| {
                agents.iter().find(|a| {
                    a.get("name")
                        .and_then(|v| v.as_str())
                        .map(|n| n.to_ascii_lowercase() == lower)
                        .unwrap_or(false)
                })
            })
            .or_else(|| {
                agents.iter().find(|a| {
                    a.get("name")
                        .and_then(|v| v.as_str())
                        .map(|n| n.to_ascii_lowercase().contains(&lower))
                        .unwrap_or(false)
                })
            })
            .cloned()
            .ok_or_else(|| CliError::agent_not_found(format!("Agent '{sel}' not found on server")))?
    } else {
        agents
            .iter()
            .find(|a| a.get("is_default").and_then(|v| v.as_bool()) == Some(true))
            .or_else(|| agents.first())
            .cloned()
            .ok_or_else(|| CliError::agent_not_found("No configured agents on helix-server"))?
    };

    let agent_id = selected_agent["id"].as_str().unwrap_or_default().to_string();
    let agent_name = selected_agent["name"]
        .as_str()
        .unwrap_or("Agent")
        .to_string();

    let session_id = if let Some(sid) = existing_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        sid.to_string()
    } else {
        let created = rpc_post(
            &client,
            base,
            token,
            "create_session",
            json!({
                "projectId": Value::Null,
                "title": "CLI Session",
                "agentConnectionId": agent_id,
            }),
        )
        .await?;
        created["id"]
            .as_str()
            .ok_or_else(|| CliError::runtime("Server create_session did not return an id"))?
            .to_string()
    };

    if format == OutputFormat::Ndjson {
        write_ndjson(
            &out,
            json!({
                "type": "start",
                "mode": "server",
                "serverUrl": base,
                "agentId": agent_id,
                "agentName": agent_name,
                "sessionId": session_id,
            }),
        );
    }

    // Optionally attach WebSocket for live NDJSON streaming when supported.
    let ws_task = if format == OutputFormat::Ndjson {
        spawn_server_ws_listener(base, token, &session_id, out.clone()).await
    } else {
        None
    };

    let send_res = tokio::time::timeout(
        timeout,
        rpc_post(
            &client,
            base,
            token,
            "send_prompt",
            json!({
                "sessionId": session_id,
                "content": full_prompt,
            }),
        ),
    )
    .await;

    if let Some(handle) = ws_task {
        handle.abort();
    }

    let _ = match send_res {
        Ok(Ok(val)) => val,
        Ok(Err(err)) => return Err(err),
        Err(_) => {
            return Err(CliError::timeout(format!(
                "Timed out waiting for helix-server send_prompt after {}s",
                timeout.as_secs()
            )))
        }
    };

    let msgs_val = rpc_post(
        &client,
        base,
        token,
        "list_messages_for_session",
        json!({ "sessionId": session_id }),
    )
    .await?;

    let output_text = msgs_val
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .rev()
                .find(|m| m.get("role").and_then(|v| v.as_str()) == Some("assistant"))
                .and_then(|m| m.get("content").and_then(|v| v.as_str()))
        })
        .unwrap_or_default()
        .to_string();

    Ok(RunOutcome {
        agent_id,
        agent_name,
        session_id,
        output_text,
        stop_reason: Some("end_turn".to_string()),
        usage: None,
        permission_decisions: json!([]),
        streamed_text: false,
    })
}

async fn spawn_server_ws_listener<W: Write + Send + 'static>(
    base: &str,
    token: Option<&str>,
    session_id: &str,
    out: Arc<StdMutex<W>>,
) -> Option<tokio::task::JoinHandle<()>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    let mut req = client.post(format!("{base}/api/auth/ws-ticket"));
    if let Some(tok) = token {
        req = req
            .bearer_auth(tok)
            .header("X-Helix-Device-Id", resolve_cli_device_id());
    }
    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let ticket = body.get("ticket").and_then(|v| v.as_str())?;

    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return None;
    };
    let ws_url = format!("{ws_base}/api/events?ticket={ticket}");
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await.ok()?;
    let sid = session_id.to_string();

    Some(tokio::spawn(async move {
        while let Some(Ok(msg)) = ws_stream.next().await {
            if let Ok(text) = msg.into_text() {
                if let Ok(val) = serde_json::from_str::<Value>(&text) {
                    let event_name = val.get("event").and_then(|v| v.as_str()).unwrap_or("");
                    let payload = val.get("payload").cloned().unwrap_or(Value::Null);
                    let ev_sid = payload
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if ev_sid != sid {
                        continue;
                    }
                    if event_name == "acp:stream" {
                        if let Some(delta) = payload.get("delta").and_then(|v| v.as_str()) {
                            write_ndjson(&out, json!({ "type": "delta", "text": delta }));
                        }
                    } else if event_name == "acp:tool_call" {
                        write_ndjson(&out, json!({ "type": "tool_call", "payload": payload }));
                    }
                }
            }
        }
    }))
}

fn resolve_cli_device_id() -> String {
    std::env::var("HELIX_DEVICE_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "helix-cli".to_string())
}

async fn rpc_post(
    client: &reqwest::Client,
    base: &str,
    token: Option<&str>,
    command: &str,
    body: Value,
) -> Result<Value, CliError> {
    let mut req = client
        .post(format!("{base}/api/rpc/{command}"))
        .json(&body);
    if let Some(tok) = token {
        req = req
            .bearer_auth(tok)
            .header("X-Helix-Device-Id", resolve_cli_device_id());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| CliError::runtime(format!("Failed to reach helix-server at {base}: {e}")))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(CliError::runtime(format!(
            "helix-server RPC '{command}' failed (HTTP {status}): {text}"
        )));
    }
    resp.json::<Value>()
        .await
        .map_err(|e| CliError::runtime(format!("Invalid JSON response from '{command}': {e}")))
}

fn write_raw<W: Write>(out: &Arc<StdMutex<W>>, text: &str) {
    if let Ok(mut guard) = out.lock() {
        let _ = guard.write_all(text.as_bytes());
        let _ = guard.flush();
    }
}

fn write_line<W: Write>(out: &Arc<StdMutex<W>>, line: &str) {
    if let Ok(mut guard) = out.lock() {
        let _ = writeln!(guard, "{line}");
        let _ = guard.flush();
    }
}

fn write_ndjson<W: Write>(out: &Arc<StdMutex<W>>, val: Value) {
    if let Ok(line) = serde_json::to_string(&val) {
        write_line(out, &line);
    }
}

fn format_countdown(secs: i64) -> String {
    let s = secs.max(0);
    let days = s / 86400;
    let hours = (s % 86400) / 3600;
    let mins = (s % 3600) / 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {mins}m")
    } else if mins > 0 {
        format!("{mins}m")
    } else {
        format!("{s}s")
    }
}
