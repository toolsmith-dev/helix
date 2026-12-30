use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::acp::discovery::{
    detect_installed_agents, probe_cli_version, resolve_executable_path, DetectedAcpAgent,
};
use crate::events::EventSink;
use crate::models::AgentConnection;

pub const ACP_PROVIDER_UPDATE_PROGRESS_EVENT: &str = "acp:provider-update-progress";
pub const DEFAULT_NPM_REGISTRY_BASE: &str = "https://registry.npmjs.org";
pub const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";
pub const VERSION_CHECK_TIMEOUT_SECS: u64 = 8;
pub const UPDATE_COMMAND_TIMEOUT_SECS: u64 = 180;
pub const UPDATE_OUTPUT_MAX_BYTES: usize = 10_000;
const UPDATE_PROGRESS_INTERVAL: Duration = Duration::from_secs(1);
const UPDATE_PROGRESS_MAX_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AcpProviderUpdateStrategy {
    NpmGlobal,
    NpxEphemeral,
    SelfUpdateCli,
    ManualOnly,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AcpProviderUpdateStatus {
    UpToDate,
    UpdateAvailable,
    Unknown,
    ManualOnly,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpProviderUpdateCheck {
    pub preset_id: String,
    pub label: String,
    pub command: String,
    /// `"binary"` | `"app_bundle"` | `"npx"` | `"npx_companion"`
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_raw_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    pub status: AcpProviderUpdateStatus,
    pub update_available: bool,
    pub can_auto_update: bool,
    pub strategy: AcpProviderUpdateStrategy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_command_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpProviderUpdateResult {
    pub preset_id: String,
    pub label: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_version: Option<String>,
    pub strategy: AcpProviderUpdateStrategy,
    pub stdout: String,
    pub stderr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub finished_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpProviderUpdateProgressEvent {
    pub preset_id: String,
    pub label: String,
    /// `"starting"` | `"running"` | `"verifying"` | `"completed"` | `"failed"`
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_line: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RegistryEndpoints {
    pub npm_registry_base: String,
    pub github_api_base: String,
}

impl Default for RegistryEndpoints {
    fn default() -> Self {
        Self {
            npm_registry_base: DEFAULT_NPM_REGISTRY_BASE.to_string(),
            github_api_base: DEFAULT_GITHUB_API_BASE.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderUpdatePlan {
    pub strategy: AcpProviderUpdateStrategy,
    pub can_auto_update: bool,
    pub executable: Option<String>,
    pub args: Vec<String>,
    pub update_command_preview: Option<String>,
    pub release_url: Option<String>,
    pub manual_instructions: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandRunOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// Extract a normalized semver string (e.g. `"0.1.22"`, `"1.2.3-beta.1"`) from raw CLI
/// `--version` output such as `"gemini 0.1.22"`, `"opencode v1.2.3"`, or `"2.1.50 (Claude Code)"`.
pub fn extract_semver(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        // Look for start of a semver token: optional 'v'/'V' followed by ASCII digit,
        // preceded by start-of-string or a non-alphanumeric separator.
        let at_boundary = i == 0 || {
            let prev = bytes[i - 1];
            !prev.is_ascii_alphanumeric() && prev != b'.' && prev != b'_'
        };
        if !at_boundary {
            i += 1;
            continue;
        }

        let mut pos = i;
        if bytes[pos] == b'v' || bytes[pos] == b'V' {
            pos += 1;
            if pos >= len || !bytes[pos].is_ascii_digit() {
                i += 1;
                continue;
            }
        } else if !bytes[pos].is_ascii_digit() {
            i += 1;
            continue;
        }

        let start = pos;
        // Major
        while pos < len && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos >= len || bytes[pos] != b'.' {
            i += 1;
            continue;
        }
        pos += 1;
        let minor_start = pos;
        while pos < len && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == minor_start || pos >= len || bytes[pos] != b'.' {
            i += 1;
            continue;
        }
        pos += 1;
        let patch_start = pos;
        while pos < len && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == patch_start {
            i += 1;
            continue;
        }

        // Reject 4-part dotted numbers (e.g. IPv4 addresses like 127.0.0.1),
        // while allowing sentence-ending punctuation after a valid version
        // (e.g. `GitHub Copilot CLI 1.0.129.`).
        if pos < len && bytes[pos] == b'.' {
            let next_is_dotted_or_alphanumeric =
                pos + 1 < len && (bytes[pos + 1].is_ascii_alphanumeric() || bytes[pos + 1] == b'.');
            if next_is_dotted_or_alphanumeric {
                i = pos + 1;
                continue;
            }
        }

        // Optional prerelease (-...) and/or build metadata (+...)
        if pos < len && (bytes[pos] == b'-' || bytes[pos] == b'+') {
            let suffix_start = pos;
            pos += 1;
            while pos < len {
                let c = bytes[pos];
                if c.is_ascii_alphanumeric() || c == b'.' || c == b'-' || c == b'+' {
                    pos += 1;
                } else {
                    break;
                }
            }
            // Strip trailing punctuation like '.' or '-' if malformed
            while pos > suffix_start + 1 && (bytes[pos - 1] == b'.' || bytes[pos - 1] == b'-') {
                pos -= 1;
            }
            if pos == suffix_start + 1 {
                pos = suffix_start;
            }
        }

        let candidate = &raw[start..pos];
        if parse_semver_tuple(candidate).is_some() {
            return Some(candidate.to_string());
        }
        i = pos;
    }

    None
}

/// Parse a semver string into `((major, minor, patch), is_prerelease)`.
pub fn parse_semver_tuple(raw: &str) -> Option<((u64, u64, u64), bool)> {
    let trimmed = raw.trim().trim_start_matches('v').trim_start_matches('V');
    if trimmed.is_empty() {
        return None;
    }
    let (core, is_prerelease) = match trimmed.split_once('-') {
        Some((c, _)) => (c, true),
        None => (trimmed.split('+').next().unwrap_or(trimmed), false),
    };
    let mut parts = core.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next().unwrap_or("0").parse().ok()?;
    let patch: u64 = parts.next().unwrap_or("0").parse().ok()?;
    Some(((major, minor, patch), is_prerelease))
}

/// Returns true if `candidate` is strictly newer than `current`.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver_tuple(current), parse_semver_tuple(candidate)) {
        (Some((cur, cur_pre)), Some((cand, cand_pre))) => {
            if cand != cur {
                cand > cur
            } else {
                cur_pre && !cand_pre
            }
        }
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PackageManager {
    Npm,
    Pnpm,
    Bun,
}

impl PackageManager {
    fn binary_name(self) -> &'static str {
        match self {
            PackageManager::Npm => "npm",
            PackageManager::Pnpm => "pnpm",
            PackageManager::Bun => "bun",
        }
    }

    fn global_install_args(self, package: &str) -> Vec<String> {
        let spec = format!("{package}@latest");
        match self {
            PackageManager::Npm => vec!["install".into(), "-g".into(), spec],
            PackageManager::Pnpm => vec!["add".into(), "-g".into(), spec],
            PackageManager::Bun => vec!["install".into(), "-g".into(), spec],
        }
    }

    fn preview(self, package: &str) -> String {
        format!(
            "{} {}",
            self.binary_name(),
            self.global_install_args(package).join(" ")
        )
    }
}

fn detect_package_manager_from_path(path: &str) -> PackageManager {
    let normalized = path.replace('\\', "/").to_ascii_lowercase();
    if normalized.contains("/.bun/") || normalized.ends_with("/.bun") {
        PackageManager::Bun
    } else if normalized.contains("/pnpm/") || normalized.contains("/.pnpm/") {
        PackageManager::Pnpm
    } else {
        PackageManager::Npm
    }
}

fn is_npm_managed_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/").to_ascii_lowercase();
    normalized.contains("/npm/")
        || normalized.contains("/node_modules/")
        || normalized.contains("/.bun/")
        || normalized.contains("/pnpm/")
        || normalized.contains("/.pnpm/")
        || normalized.contains("/volta/")
        || normalized.contains("/fnm")
        || normalized.contains("/nvm/")
}

#[derive(Debug, Clone, Copy)]
enum VersionSource {
    Npm(&'static str),
    GitHub {
        owner: &'static str,
        repo: &'static str,
        fallback_npm: Option<&'static str>,
    },
    LocalOnly,
}

struct PresetUpdateSpec {
    preset_id: &'static str,
    version_source: VersionSource,
    npm_package: Option<&'static str>,
    self_update_args: Option<&'static [&'static str]>,
    default_release_url: Option<&'static str>,
    manual_instructions: Option<&'static str>,
}

const PRESET_UPDATE_SPECS: &[PresetUpdateSpec] = &[
    PresetUpdateSpec {
        preset_id: "claude-code",
        version_source: VersionSource::Npm("@agentclientprotocol/claude-agent-acp"),
        npm_package: Some("@agentclientprotocol/claude-agent-acp"),
        self_update_args: None,
        default_release_url: Some(
            "https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp",
        ),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "codex",
        version_source: VersionSource::Npm("@agentclientprotocol/codex-acp"),
        npm_package: Some("@agentclientprotocol/codex-acp"),
        self_update_args: None,
        default_release_url: Some("https://www.npmjs.com/package/@agentclientprotocol/codex-acp"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "gemini-cli",
        version_source: VersionSource::Npm("@google/gemini-cli"),
        npm_package: Some("@google/gemini-cli"),
        self_update_args: None,
        default_release_url: Some("https://www.npmjs.com/package/@google/gemini-cli"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "omp",
        version_source: VersionSource::Npm("@oh-my-pi/pi-coding-agent"),
        npm_package: Some("@oh-my-pi/pi-coding-agent"),
        self_update_args: None,
        default_release_url: Some("https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "opencode",
        version_source: VersionSource::GitHub {
            owner: "anomalyco",
            repo: "opencode",
            fallback_npm: Some("opencode-ai"),
        },
        npm_package: Some("opencode-ai"),
        self_update_args: Some(&["upgrade"]),
        default_release_url: Some("https://github.com/anomalyco/opencode/releases/latest"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "jcode",
        version_source: VersionSource::GitHub {
            owner: "1jehuang",
            repo: "jcode",
            fallback_npm: None,
        },
        npm_package: None,
        self_update_args: Some(&["self-update"]),
        default_release_url: Some("https://github.com/1jehuang/jcode/releases/latest"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "hermes",
        version_source: VersionSource::GitHub {
            owner: "NousResearch",
            repo: "hermes-agent",
            fallback_npm: None,
        },
        npm_package: None,
        self_update_args: Some(&["update"]),
        default_release_url: Some("https://github.com/NousResearch/hermes-agent/releases/latest"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "copilot",
        version_source: VersionSource::GitHub {
            owner: "github",
            repo: "copilot-cli",
            fallback_npm: Some("@github/copilot"),
        },
        npm_package: Some("@github/copilot"),
        self_update_args: Some(&["update"]),
        default_release_url: Some("https://github.com/github/copilot-cli/releases/latest"),
        manual_instructions: None,
    },
    PresetUpdateSpec {
        preset_id: "antigravity",
        version_source: VersionSource::LocalOnly,
        npm_package: None,
        self_update_args: None,
        default_release_url: None,
        manual_instructions: Some(
            "Update Antigravity via the Antigravity desktop app or official installer.",
        ),
    },
    PresetUpdateSpec {
        preset_id: "devin-cli",
        version_source: VersionSource::LocalOnly,
        npm_package: None,
        self_update_args: None,
        default_release_url: Some("https://docs.devin.ai"),
        manual_instructions: Some("Update Devin CLI via its official installer."),
    },
    PresetUpdateSpec {
        preset_id: "devin-desktop",
        version_source: VersionSource::LocalOnly,
        npm_package: None,
        self_update_args: None,
        default_release_url: None,
        manual_instructions: Some(
            "Update Devin Desktop from inside the Devin desktop application.",
        ),
    },
    PresetUpdateSpec {
        preset_id: "deepseek-harness",
        version_source: VersionSource::LocalOnly,
        npm_package: None,
        self_update_args: None,
        default_release_url: None,
        manual_instructions: Some(
            "Update DeepSeek Harness from the DeepSeek Harness desktop application.",
        ),
    },
];

fn find_preset_update_spec(preset_id: &str) -> Option<&'static PresetUpdateSpec> {
    PRESET_UPDATE_SPECS
        .iter()
        .find(|s| s.preset_id == preset_id)
}

/// Resolve the update strategy, command, preview, and metadata for a detected ACP provider.
pub fn resolve_provider_update_plan(
    preset_id: &str,
    command: &str,
    source: &str,
) -> ProviderUpdatePlan {
    let Some(spec) = find_preset_update_spec(preset_id) else {
        return ProviderUpdatePlan {
            strategy: AcpProviderUpdateStrategy::ManualOnly,
            can_auto_update: false,
            executable: None,
            args: Vec::new(),
            update_command_preview: None,
            release_url: None,
            manual_instructions: Some(
                "Update this ACP provider manually using its package manager or installer."
                    .to_string(),
            ),
        };
    };

    if matches!(spec.version_source, VersionSource::LocalOnly) || source == "app_bundle" {
        return ProviderUpdatePlan {
            strategy: AcpProviderUpdateStrategy::ManualOnly,
            can_auto_update: false,
            executable: None,
            args: Vec::new(),
            update_command_preview: None,
            release_url: spec.default_release_url.map(String::from),
            manual_instructions: spec.manual_instructions.map(String::from),
        };
    }

    // npx / npx_companion backed adapters
    if source == "npx" || source == "npx_companion" {
        if let Some(pkg) = spec.npm_package {
            let npx_exe = if !command.trim().is_empty() {
                command.to_string()
            } else {
                resolve_executable_path("npx")
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| "npx".to_string())
            };
            let args = vec![
                "-y".to_string(),
                format!("{pkg}@latest"),
                "--version".to_string(),
            ];
            return ProviderUpdatePlan {
                strategy: AcpProviderUpdateStrategy::NpxEphemeral,
                can_auto_update: true,
                executable: Some(npx_exe),
                args,
                update_command_preview: Some(format!("npx -y {pkg}@latest --version")),
                release_url: spec.default_release_url.map(String::from),
                manual_instructions: None,
            };
        }
    }

    // opencode: self_update_cli unless installed under an npm/pnpm/bun managed directory
    if preset_id == "opencode" && is_npm_managed_path(command) {
        if let Some(pkg) = spec.npm_package {
            let pm = detect_package_manager_from_path(command);
            let pm_exe = resolve_executable_path(pm.binary_name())
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| pm.binary_name().to_string());
            return ProviderUpdatePlan {
                strategy: AcpProviderUpdateStrategy::NpmGlobal,
                can_auto_update: true,
                executable: Some(pm_exe),
                args: pm.global_install_args(pkg),
                update_command_preview: Some(pm.preview(pkg)),
                release_url: spec.default_release_url.map(String::from),
                manual_instructions: None,
            };
        }
    }

    // Self-updating CLIs (opencode, jcode, hermes)
    if let Some(self_args) = spec.self_update_args {
        let display_bin = command
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(command);
        let preview = format!("{} {}", display_bin, self_args.join(" "));
        return ProviderUpdatePlan {
            strategy: AcpProviderUpdateStrategy::SelfUpdateCli,
            can_auto_update: true,
            executable: Some(command.to_string()),
            args: self_args.iter().map(|s| s.to_string()).collect(),
            update_command_preview: Some(preview),
            release_url: spec.default_release_url.map(String::from),
            manual_instructions: None,
        };
    }

    // Global npm/bun/pnpm packages (claude-code, codex, gemini-cli, omp)
    if let Some(pkg) = spec.npm_package {
        let pm = detect_package_manager_from_path(command);
        let pm_exe = resolve_executable_path(pm.binary_name())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| pm.binary_name().to_string());
        return ProviderUpdatePlan {
            strategy: AcpProviderUpdateStrategy::NpmGlobal,
            can_auto_update: true,
            executable: Some(pm_exe),
            args: pm.global_install_args(pkg),
            update_command_preview: Some(pm.preview(pkg)),
            release_url: spec.default_release_url.map(String::from),
            manual_instructions: None,
        };
    }

    ProviderUpdatePlan {
        strategy: AcpProviderUpdateStrategy::ManualOnly,
        can_auto_update: false,
        executable: None,
        args: Vec::new(),
        update_command_preview: None,
        release_url: spec.default_release_url.map(String::from),
        manual_instructions: spec.manual_instructions.map(String::from),
    }
}

fn version_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("helix-acp/{}", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(VERSION_CHECK_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))
}

#[derive(Deserialize)]
struct NpmLatestResponse {
    version: String,
}

#[derive(Deserialize)]
struct GitHubLatestReleaseResponse {
    tag_name: String,
    #[serde(default)]
    html_url: Option<String>,
}

async fn fetch_npm_latest(
    client: &reqwest::Client,
    npm_base: &str,
    package: &str,
) -> Result<(String, String), String> {
    let base = npm_base.trim_end_matches('/');
    let url = format!("{base}/{package}/latest");
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("npm registry request failed for {package}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "npm registry returned HTTP {} for {package}",
            resp.status()
        ));
    }
    let parsed: NpmLatestResponse = resp
        .json()
        .await
        .map_err(|e| format!("invalid npm registry JSON for {package}: {e}"))?;
    let normalized = extract_semver(&parsed.version).unwrap_or_else(|| {
        parsed
            .version
            .trim()
            .trim_start_matches('v')
            .trim_start_matches('V')
            .to_string()
    });
    let release_url = format!("https://www.npmjs.com/package/{package}");
    Ok((normalized, release_url))
}

async fn fetch_github_latest(
    client: &reqwest::Client,
    github_base: &str,
    owner: &str,
    repo: &str,
) -> Result<(String, String), String> {
    let base = github_base.trim_end_matches('/');
    let url = format!("{base}/repos/{owner}/{repo}/releases/latest");
    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json");
    if let Ok(token) = std::env::var("GITHUB_TOKEN") {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            req = req.header("Authorization", format!("Bearer {trimmed}"));
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("GitHub Releases request failed for {owner}/{repo}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "GitHub Releases API returned HTTP {} for {owner}/{repo}",
            resp.status()
        ));
    }
    let parsed: GitHubLatestReleaseResponse = resp
        .json()
        .await
        .map_err(|e| format!("invalid GitHub Releases JSON for {owner}/{repo}: {e}"))?;
    let normalized = extract_semver(&parsed.tag_name).unwrap_or_else(|| {
        parsed
            .tag_name
            .trim()
            .trim_start_matches('v')
            .trim_start_matches('V')
            .to_string()
    });
    let release_url = parsed
        .html_url
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| format!("https://github.com/{owner}/{repo}/releases/latest"));
    Ok((normalized, release_url))
}

async fn check_single_detected_provider(
    client: &reqwest::Client,
    detected: &DetectedAcpAgent,
    endpoints: &RegistryEndpoints,
) -> AcpProviderUpdateCheck {
    let plan = resolve_provider_update_plan(&detected.preset_id, &detected.command, &detected.source);
    let installed_raw_version = detected.version.clone();
    let installed_version = installed_raw_version
        .as_deref()
        .and_then(extract_semver);
    let checked_at = Utc::now().to_rfc3339();

    if plan.strategy == AcpProviderUpdateStrategy::ManualOnly {
        return AcpProviderUpdateCheck {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            command: detected.command.clone(),
            source: detected.source.clone(),
            installed_version,
            installed_raw_version,
            latest_version: None,
            status: AcpProviderUpdateStatus::ManualOnly,
            update_available: false,
            can_auto_update: false,
            strategy: plan.strategy,
            update_command_preview: plan.update_command_preview,
            release_url: plan.release_url,
            manual_instructions: plan.manual_instructions,
            error: None,
            checked_at,
        };
    }

    let version_source = find_preset_update_spec(&detected.preset_id)
        .map(|s| s.version_source)
        .unwrap_or(VersionSource::LocalOnly);

    let upstream_result: Result<(String, String), String> = match version_source {
        VersionSource::Npm(pkg) => fetch_npm_latest(client, &endpoints.npm_registry_base, pkg).await,
        VersionSource::GitHub {
            owner,
            repo,
            fallback_npm,
        } => match fetch_github_latest(client, &endpoints.github_api_base, owner, repo).await {
            Ok(v) => Ok(v),
            Err(gh_err) => {
                if let Some(npm_pkg) = fallback_npm {
                    fetch_npm_latest(client, &endpoints.npm_registry_base, npm_pkg)
                        .await
                        .map_err(|npm_err| format!("{gh_err}; fallback failed: {npm_err}"))
                } else {
                    Err(gh_err)
                }
            }
        },
        VersionSource::LocalOnly => Err("no upstream version source configured".to_string()),
    };

    match upstream_result {
        Ok((latest_version, release_url)) => {
            let (status, update_available) = match installed_version.as_deref() {
                Some(inst) => {
                    if is_newer_version(inst, &latest_version) {
                        (AcpProviderUpdateStatus::UpdateAvailable, true)
                    } else {
                        (AcpProviderUpdateStatus::UpToDate, false)
                    }
                }
                None => (AcpProviderUpdateStatus::Unknown, false),
            };
            AcpProviderUpdateCheck {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                command: detected.command.clone(),
                source: detected.source.clone(),
                installed_version,
                installed_raw_version,
                latest_version: Some(latest_version),
                status,
                update_available,
                can_auto_update: plan.can_auto_update,
                strategy: plan.strategy,
                update_command_preview: plan.update_command_preview,
                release_url: Some(release_url),
                manual_instructions: plan.manual_instructions,
                error: None,
                checked_at,
            }
        }
        Err(err) => AcpProviderUpdateCheck {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            command: detected.command.clone(),
            source: detected.source.clone(),
            installed_version,
            installed_raw_version,
            latest_version: None,
            status: AcpProviderUpdateStatus::Error,
            update_available: false,
            can_auto_update: plan.can_auto_update,
            strategy: plan.strategy,
            update_command_preview: plan.update_command_preview,
            release_url: plan.release_url,
            manual_instructions: plan.manual_instructions,
            error: Some(err),
            checked_at,
        },
    }
}

/// Check updates for an explicit list of already-detected ACP providers against the given
/// registry endpoints (in parallel, bounded by `VERSION_CHECK_TIMEOUT_SECS`).
pub async fn check_detected_provider_updates(
    detected: &[DetectedAcpAgent],
    preset_ids: Option<&[String]>,
    endpoints: &RegistryEndpoints,
) -> Vec<AcpProviderUpdateCheck> {
    let filter_set: Option<HashSet<&str>> = preset_ids
        .filter(|ids| !ids.is_empty())
        .map(|ids| ids.iter().map(String::as_str).collect());

    let targets: Vec<DetectedAcpAgent> = detected
        .iter()
        .filter(|d| {
            filter_set
                .as_ref()
                .map_or(true, |set| set.contains(d.preset_id.as_str()))
        })
        .cloned()
        .collect();

    if targets.is_empty() {
        return Vec::new();
    }

    let client = match version_http_client() {
        Ok(c) => c,
        Err(err) => {
            let checked_at = Utc::now().to_rfc3339();
            return targets
                .into_iter()
                .map(|d| {
                    let plan = resolve_provider_update_plan(&d.preset_id, &d.command, &d.source);
                    let installed_version = d.version.as_deref().and_then(extract_semver);
                    AcpProviderUpdateCheck {
                        preset_id: d.preset_id,
                        label: d.label,
                        command: d.command,
                        source: d.source,
                        installed_version,
                        installed_raw_version: d.version,
                        latest_version: None,
                        status: if plan.strategy == AcpProviderUpdateStrategy::ManualOnly {
                            AcpProviderUpdateStatus::ManualOnly
                        } else {
                            AcpProviderUpdateStatus::Error
                        },
                        update_available: false,
                        can_auto_update: plan.can_auto_update,
                        strategy: plan.strategy,
                        update_command_preview: plan.update_command_preview,
                        release_url: plan.release_url,
                        manual_instructions: plan.manual_instructions,
                        error: if plan.strategy == AcpProviderUpdateStrategy::ManualOnly {
                            None
                        } else {
                            Some(err.clone())
                        },
                        checked_at: checked_at.clone(),
                    }
                })
                .collect();
        }
    };

    let mut handles = Vec::with_capacity(targets.len());
    for target in targets {
        let client = client.clone();
        let endpoints = endpoints.clone();
        handles.push(tokio::spawn(async move {
            check_single_detected_provider(&client, &target, &endpoints).await
        }));
    }

    let mut results = Vec::with_capacity(handles.len());
    for handle in handles {
        if let Ok(check) = handle.await {
            results.push(check);
        }
    }
    results
}

/// Detect installed ACP providers on this machine and check upstream registries for updates.
pub async fn check_acp_provider_updates(
    existing: &[AgentConnection],
    preset_ids: Option<&[String]>,
) -> Vec<AcpProviderUpdateCheck> {
    let detected = detect_installed_agents(existing).await;
    check_detected_provider_updates(&detected, preset_ids, &RegistryEndpoints::default()).await
}

// ---------------------------------------------------------------------------
// Per-preset concurrency lock
// ---------------------------------------------------------------------------

fn active_update_locks() -> &'static Mutex<HashSet<String>> {
    static LOCKS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub struct PresetUpdateLockGuard {
    preset_id: String,
}

impl Drop for PresetUpdateLockGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = active_update_locks().lock() {
            guard.remove(&self.preset_id);
        }
    }
}

pub fn try_acquire_preset_update_lock(preset_id: &str) -> Option<PresetUpdateLockGuard> {
    let mut guard = active_update_locks().lock().ok()?;
    if guard.insert(preset_id.to_string()) {
        Some(PresetUpdateLockGuard {
            preset_id: preset_id.to_string(),
        })
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Output sanitization & subprocess runner
// ---------------------------------------------------------------------------

/// Strip ANSI CSI / OSC escape sequences from terminal output for clean progress display.
pub fn strip_ansi_escape_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    // CSI sequence ends with 0x40..=0x7E
                    while let Some(next) = chars.next() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // OSC sequence ends with BEL or ST (ESC \)
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// Keep at most the last `max_bytes` bytes of a buffer, decoded cleanly as UTF-8.
pub fn truncate_tail_utf8(bytes: &[u8], max_bytes: usize) -> String {
    let slice = if bytes.len() > max_bytes {
        &bytes[bytes.len() - max_bytes..]
    } else {
        bytes
    };
    // Skip any leading UTF-8 continuation bytes after slicing
    let mut start = 0;
    while start < slice.len() && (slice[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    String::from_utf8_lossy(&slice[start..]).to_string()
}

fn append_capped(buf: &mut Vec<u8>, chunk: &[u8], max_bytes: usize) {
    if chunk.len() >= max_bytes {
        buf.clear();
        buf.extend_from_slice(&chunk[chunk.len() - max_bytes..]);
        return;
    }
    let total = buf.len() + chunk.len();
    if total > max_bytes {
        let excess = total - max_bytes;
        buf.drain(..excess);
    }
    buf.extend_from_slice(chunk);
}

fn to_progress_line(raw: &str) -> Option<String> {
    let cleaned = strip_ansi_escape_codes(raw);
    let collapsed: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= UPDATE_PROGRESS_MAX_CHARS {
        Some(collapsed)
    } else {
        let truncated: String = collapsed
            .chars()
            .take(UPDATE_PROGRESS_MAX_CHARS - 1)
            .collect();
        Some(format!("{truncated}…"))
    }
}

fn extract_failure_reason(stdout: &str, stderr: &str) -> Option<String> {
    for stream in [stderr, stdout] {
        let lines: Vec<String> = stream.lines().filter_map(to_progress_line).collect();
        if let Some(err_line) = lines.iter().rev().find(|l| {
            let lower = l.to_ascii_lowercase();
            (lower.contains("error") || lower.contains("err!") || lower.contains("fail"))
                && !lower.contains("a complete log of this run can be found")
        }) {
            return Some(err_line.clone());
        }
        if let Some(last) = lines.last() {
            return Some(last.clone());
        }
    }
    None
}

fn build_platform_command(executable: &str, args: &[String]) -> Command {
    #[cfg(windows)]
    let mut cmd = {
        let lower = executable.to_ascii_lowercase();
        if lower.ends_with(".cmd") || lower.ends_with(".bat") {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(executable).args(args);
            c
        } else {
            let mut c = Command::new(executable);
            c.args(args);
            c
        }
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new(executable);
        c.args(args);
        c
    };

    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

async fn read_stream_capped<R: AsyncReadExt + Unpin>(
    mut reader: R,
    max_bytes: usize,
    progress_state: Arc<Mutex<(Option<Instant>, Option<String>)>>,
    on_progress: Arc<dyn Fn(String) + Send + Sync>,
) -> Vec<u8> {
    let mut collected = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut partial = String::new();

    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                let slice = &chunk[..n];
                append_capped(&mut collected, slice, max_bytes);

                let text = String::from_utf8_lossy(slice);
                partial.push_str(&text);
                let mut latest_line: Option<String> = None;
                if let Some(last_nl) = partial.rfind(['\n', '\r']) {
                    let completed = &partial[..last_nl];
                    for line in completed.split(['\n', '\r']) {
                        if let Some(clean) = to_progress_line(line) {
                            latest_line = Some(clean);
                        }
                    }
                    let remainder = partial[last_nl + 1..].to_string();
                    partial = if remainder.len() > 4096 {
                        remainder[remainder.len() - 4096..].to_string()
                    } else {
                        remainder
                    };
                } else if partial.len() > 4096 {
                    let trim_at = partial.len() - 4096;
                    partial = partial[trim_at..].to_string();
                }

                if let Some(line) = latest_line {
                    let should_emit = if let Ok(mut st) = progress_state.lock() {
                        let now = Instant::now();
                        let ready = st
                            .0
                            .map_or(true, |last| now.duration_since(last) >= UPDATE_PROGRESS_INTERVAL);
                        if ready {
                            st.0 = Some(now);
                            st.1 = None;
                            true
                        } else {
                            st.1 = Some(line.clone());
                            false
                        }
                    } else {
                        false
                    };
                    if should_emit {
                        on_progress(line);
                    }
                }
            }
            Err(_) => break,
        }
    }

    if let Some(clean) = to_progress_line(&partial) {
        let should_emit = if let Ok(mut st) = progress_state.lock() {
            let now = Instant::now();
            let ready = st
                .0
                .map_or(true, |last| now.duration_since(last) >= UPDATE_PROGRESS_INTERVAL);
            if ready {
                st.0 = Some(now);
                st.1 = None;
                true
            } else {
                false
            }
        } else {
            false
        };
        if should_emit {
            on_progress(clean);
        }
    }

    collected
}

/// Run an update command with stdin closed, Windows `.cmd`/`.bat` + `CREATE_NO_WINDOW` handling,
/// 10KB output tail caps, throttled progress line callback, and a hard timeout.
pub async fn run_update_command_with_timeout(
    executable: &str,
    args: &[String],
    timeout: Duration,
    on_progress: Arc<dyn Fn(String) + Send + Sync>,
) -> Result<CommandRunOutput, String> {
    let mut cmd = build_platform_command(executable, args);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn update command '{executable}': {e}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let progress_state: Arc<Mutex<(Option<Instant>, Option<String>)>> =
        Arc::new(Mutex::new((None, None)));

    let stdout_task = {
        let progress_state = progress_state.clone();
        let on_progress = on_progress.clone();
        tokio::spawn(async move {
            match stdout_pipe {
                Some(pipe) => {
                    read_stream_capped(pipe, UPDATE_OUTPUT_MAX_BYTES, progress_state, on_progress)
                        .await
                }
                None => Vec::new(),
            }
        })
    };

    let stderr_task = {
        let progress_state = progress_state.clone();
        let on_progress = on_progress.clone();
        tokio::spawn(async move {
            match stderr_pipe {
                Some(pipe) => {
                    read_stream_capped(pipe, UPDATE_OUTPUT_MAX_BYTES, progress_state, on_progress)
                        .await
                }
                None => Vec::new(),
            }
        })
    };

    let wait_res = tokio::time::timeout(timeout, child.wait()).await;
    match wait_res {
        Ok(Ok(status)) => {
            let stdout_bytes = stdout_task.await.unwrap_or_default();
            let stderr_bytes = stderr_task.await.unwrap_or_default();
            Ok(CommandRunOutput {
                exit_code: status.code(),
                stdout: truncate_tail_utf8(&stdout_bytes, UPDATE_OUTPUT_MAX_BYTES),
                stderr: truncate_tail_utf8(&stderr_bytes, UPDATE_OUTPUT_MAX_BYTES),
                timed_out: false,
            })
        }
        Ok(Err(e)) => {
            stdout_task.abort();
            stderr_task.abort();
            Err(format!("Failed while waiting for update command: {e}"))
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let stdout_bytes = tokio::time::timeout(Duration::from_secs(2), stdout_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            let stderr_bytes = tokio::time::timeout(Duration::from_secs(2), stderr_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            Ok(CommandRunOutput {
                exit_code: None,
                stdout: truncate_tail_utf8(&stdout_bytes, UPDATE_OUTPUT_MAX_BYTES),
                stderr: truncate_tail_utf8(&stderr_bytes, UPDATE_OUTPUT_MAX_BYTES),
                timed_out: true,
            })
        }
    }
}

fn emit_progress(sink: Option<&Arc<dyn EventSink>>, event: AcpProviderUpdateProgressEvent) {
    if let Some(sink) = sink {
        if let Ok(payload) = serde_json::to_value(event) {
            sink.emit(ACP_PROVIDER_UPDATE_PROGRESS_EVENT, payload);
        }
    }
}

/// Execute a provider update using an explicit `ProviderUpdatePlan` and timeout.
/// Emits `acp:provider-update-progress` events and re-probes the installed version on success.
pub async fn update_detected_provider_with_plan(
    detected: &DetectedAcpAgent,
    plan: ProviderUpdatePlan,
    target_version: Option<String>,
    timeout: Duration,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> AcpProviderUpdateResult {
    let previous_version = detected
        .version
        .as_deref()
        .and_then(extract_semver)
        .or_else(|| detected.version.clone());

    if !plan.can_auto_update || plan.strategy == AcpProviderUpdateStrategy::ManualOnly {
        let msg = plan.manual_instructions.clone().unwrap_or_else(|| {
            format!(
                "{} does not support automatic updates.",
                detected.label
            )
        });
        emit_progress(
            event_sink,
            AcpProviderUpdateProgressEvent {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                stage: "failed".to_string(),
                message: Some(msg.clone()),
                output_line: None,
                installed_version: previous_version.clone(),
                target_version,
                error: Some(msg.clone()),
            },
        );
        return AcpProviderUpdateResult {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            ok: false,
            previous_version: previous_version.clone(),
            new_version: previous_version,
            strategy: plan.strategy,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(msg),
            finished_at: Utc::now().to_rfc3339(),
        };
    }

    let Some(_lock_guard) = try_acquire_preset_update_lock(&detected.preset_id) else {
        let msg = format!("An update for {} is already in progress.", detected.label);
        emit_progress(
            event_sink,
            AcpProviderUpdateProgressEvent {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                stage: "failed".to_string(),
                message: Some(msg.clone()),
                output_line: None,
                installed_version: previous_version.clone(),
                target_version,
                error: Some(msg.clone()),
            },
        );
        return AcpProviderUpdateResult {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            ok: false,
            previous_version: previous_version.clone(),
            new_version: previous_version,
            strategy: plan.strategy,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(msg),
            finished_at: Utc::now().to_rfc3339(),
        };
    };

    let Some(executable) = plan.executable.clone() else {
        let msg = format!(
            "No update command could be resolved for {}.",
            detected.label
        );
        emit_progress(
            event_sink,
            AcpProviderUpdateProgressEvent {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                stage: "failed".to_string(),
                message: Some(msg.clone()),
                output_line: None,
                installed_version: previous_version.clone(),
                target_version,
                error: Some(msg.clone()),
            },
        );
        return AcpProviderUpdateResult {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            ok: false,
            previous_version: previous_version.clone(),
            new_version: previous_version,
            strategy: plan.strategy,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(msg),
            finished_at: Utc::now().to_rfc3339(),
        };
    };

    emit_progress(
        event_sink,
        AcpProviderUpdateProgressEvent {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            stage: "starting".to_string(),
            message: Some(format!("Starting update for {}...", detected.label)),
            output_line: None,
            installed_version: previous_version.clone(),
            target_version: target_version.clone(),
            error: None,
        },
    );

    let preview = plan
        .update_command_preview
        .clone()
        .unwrap_or_else(|| format!("{} {}", executable, plan.args.join(" ")));
    emit_progress(
        event_sink,
        AcpProviderUpdateProgressEvent {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            stage: "running".to_string(),
            message: Some(format!("Running {preview}")),
            output_line: None,
            installed_version: previous_version.clone(),
            target_version: target_version.clone(),
            error: None,
        },
    );

    let progress_cb: Arc<dyn Fn(String) + Send + Sync> = {
        let sink = event_sink.cloned();
        let preset_id = detected.preset_id.clone();
        let label = detected.label.clone();
        let installed_version = previous_version.clone();
        let target_version = target_version.clone();
        Arc::new(move |line: String| {
            emit_progress(
                sink.as_ref(),
                AcpProviderUpdateProgressEvent {
                    preset_id: preset_id.clone(),
                    label: label.clone(),
                    stage: "running".to_string(),
                    message: Some(line.clone()),
                    output_line: Some(line),
                    installed_version: installed_version.clone(),
                    target_version: target_version.clone(),
                    error: None,
                },
            );
        })
    };

    let run = match run_update_command_with_timeout(&executable, &plan.args, timeout, progress_cb)
        .await
    {
        Ok(out) => out,
        Err(err) => {
            emit_progress(
                event_sink,
                AcpProviderUpdateProgressEvent {
                    preset_id: detected.preset_id.clone(),
                    label: detected.label.clone(),
                    stage: "failed".to_string(),
                    message: Some(err.clone()),
                    output_line: None,
                    installed_version: previous_version.clone(),
                    target_version,
                    error: Some(err.clone()),
                },
            );
            return AcpProviderUpdateResult {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                ok: false,
                previous_version: previous_version.clone(),
                new_version: previous_version,
                strategy: plan.strategy,
                stdout: String::new(),
                stderr: String::new(),
                error: Some(err),
                finished_at: Utc::now().to_rfc3339(),
            };
        }
    };

    if run.timed_out {
        let msg = format!(
            "Update command timed out after {} seconds.",
            timeout.as_secs()
        );
        emit_progress(
            event_sink,
            AcpProviderUpdateProgressEvent {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                stage: "failed".to_string(),
                message: Some(msg.clone()),
                output_line: None,
                installed_version: previous_version.clone(),
                target_version,
                error: Some(msg.clone()),
            },
        );
        return AcpProviderUpdateResult {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            ok: false,
            previous_version: previous_version.clone(),
            new_version: previous_version,
            strategy: plan.strategy,
            stdout: run.stdout,
            stderr: run.stderr,
            error: Some(msg),
            finished_at: Utc::now().to_rfc3339(),
        };
    }

    if run.exit_code != Some(0) {
        let code_summary = match run.exit_code {
            Some(code) => format!("Update command exited with code {code}"),
            None => "Update command terminated unexpectedly".to_string(),
        };
        let err = match extract_failure_reason(&run.stdout, &run.stderr) {
            Some(reason) => format!("{code_summary}: {reason}"),
            None => format!("{code_summary}."),
        };
        emit_progress(
            event_sink,
            AcpProviderUpdateProgressEvent {
                preset_id: detected.preset_id.clone(),
                label: detected.label.clone(),
                stage: "failed".to_string(),
                message: Some(err.clone()),
                output_line: None,
                installed_version: previous_version.clone(),
                target_version,
                error: Some(err.clone()),
            },
        );
        return AcpProviderUpdateResult {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            ok: false,
            previous_version: previous_version.clone(),
            new_version: previous_version,
            strategy: plan.strategy,
            stdout: run.stdout,
            stderr: run.stderr,
            error: Some(err),
            finished_at: Utc::now().to_rfc3339(),
        };
    }

    emit_progress(
        event_sink,
        AcpProviderUpdateProgressEvent {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            stage: "verifying".to_string(),
            message: Some("Verifying installed version...".to_string()),
            output_line: None,
            installed_version: previous_version.clone(),
            target_version: target_version.clone(),
            error: None,
        },
    );

    let new_version = if plan.strategy == AcpProviderUpdateStrategy::NpxEphemeral {
        extract_semver(&run.stdout)
            .or_else(|| extract_semver(&run.stderr))
            .or(target_version.clone())
    } else {
        probe_cli_version(&detected.command)
            .await
            .and_then(|raw| extract_semver(&raw).or(Some(raw)))
            .or_else(|| previous_version.clone())
    };

    let done_msg = match new_version.as_deref() {
        Some(ver) => format!("Updated {} to v{ver}.", detected.label),
        None => format!("Updated {}.", detected.label),
    };

    emit_progress(
        event_sink,
        AcpProviderUpdateProgressEvent {
            preset_id: detected.preset_id.clone(),
            label: detected.label.clone(),
            stage: "completed".to_string(),
            message: Some(done_msg),
            output_line: None,
            installed_version: new_version.clone(),
            target_version,
            error: None,
        },
    );

    AcpProviderUpdateResult {
        preset_id: detected.preset_id.clone(),
        label: detected.label.clone(),
        ok: true,
        previous_version,
        new_version,
        strategy: plan.strategy,
        stdout: run.stdout,
        stderr: run.stderr,
        error: None,
        finished_at: Utc::now().to_rfc3339(),
    }
}

/// Update a single installed ACP provider by `preset_id`.
pub async fn update_acp_provider(
    existing: &[AgentConnection],
    preset_id: &str,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<AcpProviderUpdateResult, String> {
    let detected = detect_installed_agents(existing).await;
    let Some(agent) = detected.into_iter().find(|d| d.preset_id == preset_id) else {
        return Err(format!(
            "ACP provider '{preset_id}' is not installed on this machine."
        ));
    };

    let plan = resolve_provider_update_plan(&agent.preset_id, &agent.command, &agent.source);
    Ok(update_detected_provider_with_plan(
        &agent,
        plan,
        None,
        Duration::from_secs(UPDATE_COMMAND_TIMEOUT_SECS),
        event_sink,
    )
    .await)
}

/// Update all outdated auto-updatable ACP providers (or the requested `preset_ids` subset).
pub async fn update_all_acp_providers(
    existing: &[AgentConnection],
    preset_ids: Option<&[String]>,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Vec<AcpProviderUpdateResult> {
    let detected = detect_installed_agents(existing).await;
    let checks = check_detected_provider_updates(
        &detected,
        preset_ids,
        &RegistryEndpoints::default(),
    )
    .await;

    let mut results = Vec::new();
    for check in checks {
        if !check.can_auto_update || !check.update_available {
            continue;
        }
        let Some(agent) = detected.iter().find(|d| d.preset_id == check.preset_id) else {
            continue;
        };
        let plan = resolve_provider_update_plan(&agent.preset_id, &agent.command, &agent.source);
        let outcome = update_detected_provider_with_plan(
            agent,
            plan,
            check.latest_version.clone(),
            Duration::from_secs(UPDATE_COMMAND_TIMEOUT_SECS),
            event_sink,
        )
        .await;
        results.push(outcome);
    }

    results
}
