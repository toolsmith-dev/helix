//! Helix-side Oh My Pi (OMP) quirks: spawn-time config/tool overlays and ACP
//! partial plan-frame reconciliation; OMP config precedence assumptions live here.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::acp::protocol::PlanEntry;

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

/// Raw env lookup matching what OMP will observe: spawn env overrides win (including
/// empty values), otherwise inherit the Helix process env.
fn omp_env_defined(env: &HashMap<String, String>, key: &str) -> Option<String> {
    if let Some(value) = env.get(key) {
        return Some(value.clone());
    }
    std::env::var(key).ok()
}

fn omp_env_lookup(env: &HashMap<String, String>, key: &str) -> Option<String> {
    omp_env_defined(env, key)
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

/// Mirrors OMP's `normalizeProfileName` (`pi-utils/src/dirs.ts`): empty/whitespace and
/// the `default` sentinel mean no named profile; anything else must be a safe profile
/// directory name. Invalid names are rejected so callers can skip injection
/// conservatively rather than misresolve the active profile.
fn normalize_omp_profile_name(raw: &str) -> Result<Option<String>, String> {
    let normalized = raw.trim();
    if normalized.is_empty() || normalized == "default" {
        return Ok(None);
    }
    let valid_shape = !normalized.ends_with('.')
        && !matches!(normalized, "." | "..")
        && normalized.len() <= 64
        && normalized
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && normalized
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'));
    let base_upper = normalized
        .split('.')
        .next()
        .unwrap_or(normalized)
        .to_ascii_uppercase();
    let reserved = matches!(
        base_upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if !valid_shape || reserved {
        return Err(format!("invalid OMP profile name `{raw}`"));
    }
    Ok(Some(normalized.to_string()))
}

/// Extract `--profile <name>` / `--profile=<name>` from OMP argv the way OMP's
/// profile bootstrap does for launch-shaped commands (`acp`): scan before `--`,
/// last flag wins. Returns `None` when no profile flag is present, `Some(None)`
/// for an explicit default profile (`default`/whitespace), and `Some(Some(name))`
/// for a named profile. Missing/invalid values error so the overlay is skipped
/// rather than applied over the wrong profile.
fn omp_profile_from_args(args: &[String]) -> Result<Option<Option<String>>, String> {
    let scan_end = args
        .iter()
        .position(|arg| arg == "--")
        .unwrap_or(args.len());
    let mut raw_profile: Option<String> = None;
    let mut i = 0;
    while i < scan_end {
        let arg = &args[i];
        if arg == "--profile" {
            let value = args
                .get(i + 1)
                .filter(|value| !value.is_empty() && !value.starts_with('-'))
                .ok_or_else(|| "--profile requires a profile name".to_string())?;
            raw_profile = Some(value.clone());
            i += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--profile=") {
            if value.is_empty() {
                return Err("--profile requires a profile name".to_string());
            }
            raw_profile = Some(value.to_string());
        }
        i += 1;
    }
    match raw_profile {
        Some(raw) => normalize_omp_profile_name(&raw).map(Some),
        None => Ok(None),
    }
}

/// Resolve the active named profile: explicit `--profile` in the spawn args wins,
/// then OMP_PROFILE (when defined, even empty), then legacy PI_PROFILE. Matches
/// OMP's `resolveProfileEnv` in `pi-utils/src/dirs.ts`.
fn omp_active_profile(
    args: &[String],
    env: &HashMap<String, String>,
) -> Result<Option<String>, String> {
    if let Some(profile) = omp_profile_from_args(args)? {
        return Ok(profile);
    }
    let raw = match omp_env_defined(env, "OMP_PROFILE") {
        Some(value) => Some(value),
        None => omp_env_defined(env, "PI_PROFILE"),
    };
    match raw {
        Some(value) => normalize_omp_profile_name(&value),
        None => Ok(None),
    }
}

/// Resolve the single effective OMP agent dir whose global config applies to this
/// spawn, following OMP's `DirResolver` (`pi-utils/src/dirs.ts`):
/// - active named profile: `<home>/<PI_CONFIG_DIR|.omp>/profiles/<profile>/agent`
///   (ignores PI_CODING_AGENT_DIR and OMP_HOME while the profile is active)
/// - else `PI_CODING_AGENT_DIR` (relative values resolve against OMP's spawn cwd)
/// - else `$OMP_HOME/agent` (Helix's OMP home convention)
/// - else `<home>/<PI_CONFIG_DIR|.omp>/agent`
fn omp_agent_dir(
    args: &[String],
    working_dir: Option<&Path>,
    env: &HashMap<String, String>,
) -> Result<PathBuf, String> {
    let profile = omp_active_profile(args, env)?;
    let home = omp_home_dir(env);
    let config_dir_name =
        omp_env_lookup(env, "PI_CONFIG_DIR").unwrap_or_else(|| ".omp".to_string());

    if let Some(profile) = profile {
        let Some(home) = home else {
            return Err(format!(
                "could not resolve home dir for active OMP profile `{profile}`"
            ));
        };
        return Ok(home
            .join(config_dir_name)
            .join("profiles")
            .join(profile)
            .join("agent"));
    }

    if let Some(agent_dir) = omp_env_lookup(env, "PI_CODING_AGENT_DIR") {
        let path = PathBuf::from(agent_dir);
        if path.is_absolute() {
            return Ok(path);
        }
        let base = working_dir
            .map(Path::to_path_buf)
            .or_else(|| std::env::current_dir().ok());
        return Ok(match base {
            Some(base) => base.join(path),
            None => path,
        });
    }

    if let Some(omp_home) = omp_env_lookup(env, "OMP_HOME") {
        return Ok(PathBuf::from(omp_home).join("agent"));
    }

    let Some(home) = home else {
        return Err("could not resolve home dir for OMP global config".to_string());
    };
    Ok(home.join(config_dir_name).join("agent"))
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

/// How one config file affects `todo.midRunNudges`.
enum TodoMidrunNudgesDelta {
    /// Key absent: lower layers keep their value.
    Absent,
    /// Explicit null tombstone: clears any lower layer's value.
    Clear,
    /// Explicit non-null value: overrides lower layers.
    Explicit,
}

fn omp_yaml_todo_midrun_nudges_delta(value: &serde_yaml::Value) -> TodoMidrunNudgesDelta {
    let Some(root) = value.as_mapping() else {
        return TodoMidrunNudgesDelta::Absent;
    };
    let Some(todo) = root.get(serde_yaml::Value::String("todo".to_string())) else {
        return TodoMidrunNudgesDelta::Absent;
    };
    // OMP drops non-object values at group-only prefixes (e.g. `todo: null`) as
    // group-shadow entries rather than treating them as a tombstone. Only a
    // nested `todo.midRunNudges: null` clears a lower layer.
    let Some(todo_map) = todo.as_mapping() else {
        return TodoMidrunNudgesDelta::Absent;
    };
    match todo_map.get(serde_yaml::Value::String("midRunNudges".to_string())) {
        None => TodoMidrunNudgesDelta::Absent,
        Some(value) if value.is_null() => TodoMidrunNudgesDelta::Clear,
        Some(_) => TodoMidrunNudgesDelta::Explicit,
    }
}

fn omp_config_file_todo_delta(path: &Path) -> Result<TodoMidrunNudgesDelta, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TodoMidrunNudgesDelta::Absent);
        }
        Err(err) => return Err(format!("failed to read {}: {err}", path.display())),
    };
    if content.trim().is_empty() {
        return Ok(TodoMidrunNudgesDelta::Absent);
    }
    let mut value: serde_yaml::Value = serde_yaml::from_str(&content)
        .map_err(|err| format!("failed to parse {}: {err}", path.display()))?;
    value
        .apply_merge()
        .map_err(|err| format!("failed to parse {}: {err}", path.display()))?;
    Ok(omp_yaml_todo_midrun_nudges_delta(&value))
}

fn apply_omp_config_layer(path: &Path, effective: &mut Option<PathBuf>) -> Result<(), String> {
    match omp_config_file_todo_delta(path)? {
        TodoMidrunNudgesDelta::Absent => {}
        TodoMidrunNudgesDelta::Clear => *effective = None,
        TodoMidrunNudgesDelta::Explicit => *effective = Some(path.to_path_buf()),
    }
    Ok(())
}

/// Resolve the effective explicit `todo.midRunNudges` setting across OMP's layers
/// (low to high):
/// 1. global layer: effective main YAML (`config.yml`/`config.yaml`), or legacy
///    `settings.json` when no main YAML exists (OMP migrates legacy settings only
///    when there is no main config)
/// 2. project legacy `.omp/settings.json`
/// 3. project main `.omp/config.yml` (or `.yaml` fallback)
///
/// A non-null value sets, an explicit null clears (tombstone), absent leaves the
/// previous layer intact. Any unparseable consulted layer is treated as unknown
/// and returns `Err` so the caller conservatively skips injection.
fn omp_config_explicitly_sets_todo_midrun_nudges(
    working_dir: Option<&Path>,
    args: &[String],
    env: &HashMap<String, String>,
) -> Result<Option<PathBuf>, String> {
    let agent_dir = omp_agent_dir(args, working_dir, env)?;
    let mut effective: Option<PathBuf> = None;

    let global_layer = omp_first_existing_config_file(&agent_dir).or_else(|| {
        let legacy = agent_dir.join("settings.json");
        legacy.is_file().then_some(legacy)
    });
    if let Some(path) = global_layer {
        apply_omp_config_layer(&path, &mut effective)?;
    }

    if let Some(cwd) = working_dir {
        let project_dir = cwd.join(".omp");
        let legacy_project = project_dir.join("settings.json");
        if legacy_project.is_file() {
            apply_omp_config_layer(&legacy_project, &mut effective)?;
        }
        if let Some(path) = omp_first_existing_config_file(&project_dir) {
            apply_omp_config_layer(&path, &mut effective)?;
        }
    }

    Ok(effective)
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
/// - If the user's effective OMP config explicitly sets `todo.midRunNudges` (or
///   the config cannot be parsed), the overlay is skipped.
/// - Default: `--config <overlay>` is inserted before any user-provided `--config`
///   (and before `--`), so OMP merges ours first and the user's later overlay wins.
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

    match omp_config_explicitly_sets_todo_midrun_nudges(working_dir, &args, &env) {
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
    // Only tokens before `--` are option syntax; never insert past the end-of-options marker.
    let double_dash = args.iter().position(|arg| arg == "--");
    let scan_end = double_dash.unwrap_or(args.len());
    let user_config = args[..scan_end]
        .iter()
        .position(|arg| arg == "--config" || arg.starts_with("--config="));
    let insert_at = user_config.or(double_dash).unwrap_or(args.len());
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

/// Whether a `plan` frame looks like OMP's stop-time `todo_reminder` shape:
/// non-empty, every incoming entry's content exists in the known plan, every
/// incoming status is still pending/in_progress, and the incoming content set
/// is a strict subset of the known plan. OMP's ACP mapper emits `plan` from
/// `todo_reminder` with only unfinished todos; treating that as a full snapshot
/// would drop completed entries.
fn is_partial_plan_reminder(known: &[PlanEntry], incoming: &[PlanEntry]) -> bool {
    // Empty incoming (`[]`) is the agent's auto-clear frame and must replace.
    if known.is_empty() || incoming.is_empty() {
        return false;
    }
    let all_unfinished = incoming.iter().all(|entry| {
        matches!(
            entry.status.trim().to_ascii_lowercase().as_str(),
            "pending" | "in_progress"
        )
    });
    if !all_unfinished {
        return false;
    }
    let all_known = incoming.iter().all(|incoming_entry| {
        known
            .iter()
            .any(|known_entry| known_entry.content == incoming_entry.content)
    });
    if !all_known {
        return false;
    }
    // Strict subset: at least one known entry (e.g. completed) is absent from
    // the incoming frame.
    known.iter().any(|known_entry| {
        !incoming
            .iter()
            .any(|incoming_entry| incoming_entry.content == known_entry.content)
    })
}

/// Merge a partial reminder frame into the known plan: keep known entries
/// absent from the frame, update statuses for entries present, and never
/// append or duplicate entries. Known plan order is preserved.
fn merge_partial_plan_reminder(known: &[PlanEntry], incoming: &[PlanEntry]) -> Vec<PlanEntry> {
    known
        .iter()
        .map(|known_entry| {
            if let Some(incoming_entry) = incoming
                .iter()
                .find(|incoming_entry| incoming_entry.content == known_entry.content)
            {
                let mut merged = known_entry.clone();
                merged.status = incoming_entry.status.clone();
                merged
            } else {
                known_entry.clone()
            }
        })
        .collect()
}

/// Resolve the effective plan after a `SessionUpdate::Plan` frame. OMP agent
/// connections merge partial `todo_reminder` frames; every other frame (full
/// update, addition/rename/removal, empty auto-clear) replaces the plan.
pub fn apply_plan_frame(
    known: &[PlanEntry],
    incoming: &[PlanEntry],
    is_omp_agent: bool,
) -> Vec<PlanEntry> {
    if is_omp_agent && is_partial_plan_reminder(known, incoming) {
        merge_partial_plan_reminder(known, incoming)
    } else {
        incoming.to_vec()
    }
}
