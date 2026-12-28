//! Helix-side spawn-time quirks for Oh My Pi (OMP): todo.midRunNudges backoff overlay + Captain read-only tools; OMP config precedence assumptions live here.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const OMP_CAPTAIN_READ_ONLY_TOOLS: &str = "read,grep,glob";
pub const OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME: &str = "omp-todo-midrun-nudges.yml";
pub const OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML: &str = "todo:\n  midRunNudges: backoff\n";

fn command_basename_lower(command: &str) -> String {
    command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(command)
        .to_ascii_lowercase()
}

pub fn is_omp_stdio_command(command: &str) -> bool {
    matches!(
        command_basename_lower(command).as_str(),
        "omp" | "omp.cmd" | "omp.exe"
    )
}

/// Captain guardrail for OMP: restrict built-in tools to read-only unless the user
/// already configured `--tools`/`--no-tools`.
///
/// Returns `args` unchanged for non-OMP commands and non-Captain sessions.
pub fn augment_stdio_args_for_session(
    command: &str,
    mut args: Vec<String>,
    is_captain: bool,
) -> Vec<String> {
    if !is_captain || !is_omp_stdio_command(command) {
        return args;
    }
    let has_tools_override = args
        .iter()
        .any(|a| a == "--tools" || a.starts_with("--tools=") || a == "--no-tools");
    if !has_tools_override {
        args.push(format!("--tools={}", OMP_CAPTAIN_READ_ONLY_TOOLS));
    }
    args
}

/// Extra spawn env for OMP teamwork workers: disable Hindsight auto recall/retain.
pub fn teamwork_worker_extra_env(
    is_teamwork_worker: bool,
    is_omp_agent: bool,
) -> Option<HashMap<String, String>> {
    if !is_teamwork_worker || !is_omp_agent {
        return None;
    }
    let mut overrides = HashMap::new();
    overrides.insert("HINDSIGHT_AUTO_RECALL".to_string(), "false".to_string());
    overrides.insert("HINDSIGHT_AUTO_RETAIN".to_string(), "false".to_string());
    Some(overrides)
}

fn omp_env_lookup(env: &HashMap<String, String>, key: &str) -> Option<String> {
    if let Some(value) = env.get(key) {
        let trimmed = value.trim();
        return if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn omp_home_dir(env: &HashMap<String, String>) -> Option<PathBuf> {
    let keys: &[&str] = if cfg!(windows) {
        &["USERPROFILE", "HOME"]
    } else {
        &["HOME", "USERPROFILE"]
    };
    for key in keys {
        if let Some(value) = omp_env_lookup(env, key) {
            return Some(PathBuf::from(value));
        }
    }
    None
}

/// Directories where OMP may look for its global `config.yml`/`config.yaml`.
/// `PI_CODING_AGENT_DIR` is OMP's agent-dir override; `OMP_HOME/agent` matches
/// Helix's own OMP home convention; `~/.omp/agent` is OMP's default.
fn omp_global_config_dirs(env: &HashMap<String, String>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(agent_dir) = omp_env_lookup(env, "PI_CODING_AGENT_DIR") {
        dirs.push(PathBuf::from(agent_dir));
    }
    if let Some(omp_home) = omp_env_lookup(env, "OMP_HOME") {
        let path = PathBuf::from(omp_home).join("agent");
        if !dirs.contains(&path) {
            dirs.push(path);
        }
    }
    if let Some(home) = omp_home_dir(env) {
        let config_dir_name =
            omp_env_lookup(env, "PI_CONFIG_DIR").unwrap_or_else(|| ".omp".to_string());
        let path = home.join(config_dir_name).join("agent");
        if !dirs.contains(&path) {
            dirs.push(path);
        }
    }
    dirs
}

fn omp_first_existing_config_file(dir: &Path) -> Option<PathBuf> {
    for name in ["config.yml", "config.yaml"] {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn omp_yaml_sets_todo_midrun_nudges(value: &serde_yaml::Value) -> bool {
    let Some(root) = value.as_mapping() else {
        return false;
    };
    let Some(todo) = root.get(serde_yaml::Value::String("todo".to_string())) else {
        return false;
    };
    let Some(todo_map) = todo.as_mapping() else {
        return false;
    };
    matches!(
        todo_map.get(serde_yaml::Value::String("midRunNudges".to_string())),
        Some(value) if !value.is_null()
    )
}

fn omp_config_file_sets_todo_midrun_nudges(path: &Path) -> Result<bool, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(format!("failed to read {}: {err}", path.display())),
    };
    if content.trim().is_empty() {
        return Ok(false);
    }
    let mut value: serde_yaml::Value = serde_yaml::from_str(&content)
        .map_err(|err| format!("failed to parse {}: {err}", path.display()))?;
    value
        .apply_merge()
        .map_err(|err| format!("failed to parse {}: {err}", path.display()))?;
    Ok(omp_yaml_sets_todo_midrun_nudges(&value))
}

fn omp_config_explicitly_sets_todo_midrun_nudges(
    working_dir: Option<&Path>,
    env: &HashMap<String, String>,
) -> Result<Option<PathBuf>, String> {
    for global_dir in omp_global_config_dirs(env) {
        if let Some(path) = omp_first_existing_config_file(&global_dir) {
            if omp_config_file_sets_todo_midrun_nudges(&path)? {
                return Ok(Some(path));
            }
            // OMP reads only the first existing main YAML; legacy settings.json is
            // ignored (and not migrated) when config.yml/config.yaml exists.
            continue;
        }
        // Legacy global settings.json is migrated into config.yml when no main YAML
        // exists; respect an explicit value before OMP migrates it.
        let legacy_global = global_dir.join("settings.json");
        if legacy_global.is_file() && omp_config_file_sets_todo_midrun_nudges(&legacy_global)? {
            return Ok(Some(legacy_global));
        }
    }
    if let Some(cwd) = working_dir {
        let project_dir = cwd.join(".omp");
        if let Some(path) = omp_first_existing_config_file(&project_dir) {
            if omp_config_file_sets_todo_midrun_nudges(&path)? {
                return Ok(Some(path));
            }
        }
        // OMP still reads and merges legacy project settings.json into the project layer.
        let legacy_project = project_dir.join("settings.json");
        if legacy_project.is_file() && omp_config_file_sets_todo_midrun_nudges(&legacy_project)? {
            return Ok(Some(legacy_project));
        }
    }
    Ok(None)
}

pub fn ensure_omp_todo_overlay_file(overlay_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(overlay_dir)
        .map_err(|err| format!("failed to create {}: {err}", overlay_dir.display()))?;
    let path = overlay_dir.join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    if let Ok(existing) = std::fs::read_to_string(&path) {
        if existing == OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML {
            return Ok(path);
        }
    }
    std::fs::write(&path, OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML)
        .map_err(|err| format!("failed to write {}: {err}", path.display()))?;
    Ok(path)
}

/// Inject Helix's OMP `todo.midRunNudges: backoff` config overlay into a session spawn.
///
/// - Non-OMP commands are returned unchanged.
/// - If the user's OMP global/project config explicitly sets `todo.midRunNudges` (or
///   the config cannot be parsed), the overlay is skipped.
/// - Default: `--config <overlay>` is inserted before any user-provided `--config`
///   so OMP merges ours first and the user's later overlay wins.
/// - If the session env already sets `PI_CONFIG_FILES`, our overlay is prepended
///   to that list instead: OMP layers `--config` files above `PI_CONFIG_FILES`, so
///   using the env list keeps the user's own env overlays after ours and winning.
pub fn augment_stdio_for_omp_todo_overlay(
    command: &str,
    args: Vec<String>,
    working_dir: Option<&Path>,
    env: HashMap<String, String>,
    overlay_dir: &Path,
) -> (Vec<String>, HashMap<String, String>) {
    if !is_omp_stdio_command(command) {
        return (args, env);
    }

    match omp_config_explicitly_sets_todo_midrun_nudges(working_dir, &env) {
        Ok(Some(path)) => {
            eprintln!(
                "[omp-overlay] skipping todo.midRunNudges=backoff overlay: {} explicitly sets todo.midRunNudges",
                path.display()
            );
            return (args, env);
        }
        Ok(None) => {}
        Err(err) => {
            eprintln!("[omp-overlay] skipping todo.midRunNudges=backoff overlay: {err}");
            return (args, env);
        }
    }

    let overlay_path = match ensure_omp_todo_overlay_file(overlay_dir) {
        Ok(path) => path,
        Err(err) => {
            eprintln!("[omp-overlay] skipping todo.midRunNudges=backoff overlay: {err}");
            return (args, env);
        }
    };
    let overlay_str = overlay_path.to_string_lossy().to_string();

    let mut args = args;
    let mut env = env;
    if let Some(existing) = omp_env_lookup(&env, "PI_CONFIG_FILES") {
        let delimiter = if cfg!(windows) { ";" } else { ":" };
        env.insert(
            "PI_CONFIG_FILES".to_string(),
            format!("{overlay_str}{delimiter}{existing}"),
        );
        eprintln!(
            "[omp-overlay] injecting todo.midRunNudges=backoff via PI_CONFIG_FILES {}",
            overlay_path.display()
        );
        return (args, env);
    }

    // OMP parses repeated `--config` values in argv order and merges later files over
    // earlier ones. Inserting ours before the first user `--config` keeps their overlay
    // authoritative. `Acp` uses `strict = false` and `parseArgs` recognizes `--config`,
    // so placing it after the `acp` token (where Helix already appends `--tools=...`) works.
    let insert_at = args
        .iter()
        .position(|arg| arg == "--config" || arg.starts_with("--config="))
        .unwrap_or(args.len());
    args.insert(insert_at, overlay_str);
    args.insert(insert_at, "--config".to_string());
    eprintln!(
        "[omp-overlay] injecting todo.midRunNudges=backoff via --config {}",
        overlay_path.display()
    );
    (args, env)
}

pub fn augment_stdio_for_omp_todo_overlay_in_app_dir(
    command: &str,
    args: Vec<String>,
    working_dir: Option<&Path>,
    env: HashMap<String, String>,
) -> (Vec<String>, HashMap<String, String>) {
    if !is_omp_stdio_command(command) {
        return (args, env);
    }
    let Some(overlay_dir) = crate::service::helix_app_data_dir() else {
        eprintln!(
            "[omp-overlay] skipping todo.midRunNudges=backoff overlay: could not resolve Helix app data dir"
        );
        return (args, env);
    };
    augment_stdio_for_omp_todo_overlay(command, args, working_dir, env, &overlay_dir)
}
