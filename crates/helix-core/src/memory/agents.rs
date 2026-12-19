use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum AgentMemoryOwner {
    #[default]
    Auto,
    Helix,
    Agent,
    Off,
}

impl AgentMemoryOwner {
    pub fn as_str(&self) -> &'static str {
        match self {
            AgentMemoryOwner::Auto => "auto",
            AgentMemoryOwner::Helix => "helix",
            AgentMemoryOwner::Agent => "agent",
            AgentMemoryOwner::Off => "off",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemoryStatus {
    pub owner: AgentMemoryOwner,
    pub effective: String,
    pub detected_native: Option<String>,
}

pub fn command_basename_lower(command: &str) -> String {
    let base = command
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    base
}

pub fn is_omp_command(command: &str) -> bool {
    matches!(
        command_basename_lower(command).as_str(),
        "omp" | "omp.exe" | "omp.cmd" | "omp.bat"
    )
}

pub fn is_dsh_command(command: &str) -> bool {
    matches!(
        command_basename_lower(command).as_str(),
        "dsh" | "dsh.cmd" | "dsh.exe" | "dsh.bat"
    )
}

pub fn is_agy_command(command: &str) -> bool {
    matches!(
        command_basename_lower(command).as_str(),
        "agy" | "agy.cmd" | "agy.exe" | "agy.bat"
    )
}

pub fn parse_agent_memory_owner(config_json: &str) -> AgentMemoryOwner {
    let Ok(val) = serde_json::from_str::<Value>(config_json) else {
        return AgentMemoryOwner::Auto;
    };
    val.get("memory")
        .and_then(|m| m.get("owner"))
        .and_then(|o| serde_json::from_value::<AgentMemoryOwner>(o.clone()).ok())
        .unwrap_or(AgentMemoryOwner::Auto)
}

fn default_home_dir() -> Option<PathBuf> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
}

fn default_dsh_home(home: Option<&Path>) -> Option<PathBuf> {
    if let Ok(dsh_home) = std::env::var("DSH_HOME") {
        let trimmed = dsh_home.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    home.map(|h| h.join(".dsh"))
}

fn detect_omp_native_hindsight(config_val: &Value, home: Option<&Path>) -> Option<String> {
    if let Some(env_obj) = config_val.get("env").and_then(|v| v.as_object()) {
        if let Some(url) = env_obj
            .get("HINDSIGHT_API_URL")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let bank = env_obj
                .get("HINDSIGHT_BANK_ID")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("omp");
            return Some(format!(
                "Oh My Pi Hindsight backend (bank {}, env {})",
                bank, url
            ));
        }
    }

    let cfg_path = home?.join(".omp").join("agent").join("config.yml");
    let raw = std::fs::read_to_string(cfg_path).ok()?;
    let lower = raw.to_ascii_lowercase();
    let has_backend = lower
        .lines()
        .any(|l| l.trim().starts_with("backend:") && l.contains("hindsight"));
    if !has_backend {
        return None;
    }

    // Try to extract bankId if configured; otherwise OMP defaults to `omp`.
    let bank = raw
        .lines()
        .find_map(|l| {
            let t = l.trim();
            t.strip_prefix("bankId:")
                .or_else(|| t.strip_prefix("bank_id:"))
                .map(|v| v.trim().trim_matches(['"', '\'']).to_string())
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "omp".to_string());

    Some(format!("Oh My Pi Hindsight backend (bank {})", bank))
}

fn extract_hindsight_bank_from_yaml(raw: &str) -> Option<String> {
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(idx) = trimmed.find("/mcp/") {
            let after = &trimmed[idx + "/mcp/".len()..];
            let bank = after
                .split(['/', '\'', '"', ' ', '?'])
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(b) = bank {
                return Some(b.to_string());
            }
        }
    }
    None
}

fn detect_dsh_native_hindsight(
    config_val: &Value,
    dsh_home: Option<&Path>,
) -> Option<String> {
    let mut candidate_paths: Vec<PathBuf> = Vec::new();
    if let Some(args) = config_val.get("args").and_then(|v| v.as_array()) {
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            if arg.as_str() == Some("--patch") {
                if let Some(p) = iter.next().and_then(|v| v.as_str()) {
                    candidate_paths.push(PathBuf::from(p));
                }
            }
        }
    }
    if let Some(dh) = dsh_home {
        candidate_paths.push(dh.join("profiles").join("desktop").join("cordis.patch.yml"));
        candidate_paths.push(dh.join("profiles").join("acp").join("cordis.patch.yml"));
    }

    for path in candidate_paths {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            let lower = raw.to_ascii_lowercase();
            if lower.contains("mcp-hindsight")
                || lower.contains("servername: hindsight")
                || lower.contains("/mcp/") && lower.contains("hindsight")
            {
                let bank = extract_hindsight_bank_from_yaml(&raw)
                    .unwrap_or_else(|| "omp".to_string());
                return Some(format!("DeepSeek Harness Hindsight MCP (bank {})", bank));
            }
        }
    }
    None
}

fn detect_agy_native_hindsight(home: Option<&Path>) -> Option<String> {
    let plugin_dir = home?
        .join(".gemini")
        .join("config")
        .join("plugins")
        .join("hindsight");
    if !plugin_dir.exists() {
        return None;
    }
    let mcp_cfg = plugin_dir.join("mcp_config.json");
    let bank = std::fs::read_to_string(&mcp_cfg)
        .ok()
        .and_then(|raw| extract_hindsight_bank_from_yaml(&raw))
        .unwrap_or_else(|| "omp".to_string());
    Some(format!("Antigravity Hindsight plugin (bank {})", bank))
}

pub fn detect_agent_memory_status_with_dirs(
    agent_config_json: &str,
    home_dir: Option<&Path>,
    dsh_home_dir: Option<&Path>,
) -> AgentMemoryStatus {
    let owner = parse_agent_memory_owner(agent_config_json);
    let config_val: Value = serde_json::from_str(agent_config_json).unwrap_or(Value::Null);
    let command = config_val
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let detected_native = if is_omp_command(command) {
        detect_omp_native_hindsight(&config_val, home_dir)
    } else if is_dsh_command(command) {
        detect_dsh_native_hindsight(&config_val, dsh_home_dir)
    } else if is_agy_command(command) {
        detect_agy_native_hindsight(home_dir)
    } else {
        None
    };

    let effective = match owner {
        AgentMemoryOwner::Off => "off",
        AgentMemoryOwner::Helix => "helix",
        AgentMemoryOwner::Agent => "agent",
        AgentMemoryOwner::Auto => {
            if detected_native.is_some() {
                "agent"
            } else {
                "helix"
            }
        }
    }
    .to_string();

    AgentMemoryStatus {
        owner,
        effective,
        detected_native,
    }
}

pub fn detect_agent_memory_status(agent_config_json: &str) -> AgentMemoryStatus {
    let home = default_home_dir();
    let dsh_home = default_dsh_home(home.as_deref());
    detect_agent_memory_status_with_dirs(
        agent_config_json,
        home.as_deref(),
        dsh_home.as_deref(),
    )
}

/// Returns extra environment variables to pass when spawning an ACP agent process.
/// For Oh My Pi teamwork worker sessions, disables OMP's built-in auto-recall and
/// auto-retain so parallel workers do not hammer Hindsight or flood the bank.
pub fn build_agent_spawn_memory_env(command: &str, is_worker: bool) -> HashMap<String, String> {
    let mut env = HashMap::new();
    if is_worker && is_omp_command(command) {
        env.insert("HINDSIGHT_AUTO_RECALL".to_string(), "false".to_string());
        env.insert("HINDSIGHT_AUTO_RETAIN".to_string(), "false".to_string());
    }
    env
}
