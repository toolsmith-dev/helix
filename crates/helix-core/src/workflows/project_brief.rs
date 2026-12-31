//! Bounded, deterministic, read-only project context injected into AI Workflow Builder
//! prompts. Never reads secret-bearing files, never follows symlinks out of the project
//! root, and caps every dimension so prompts stay bounded even on huge repositories.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::generator::safe_resolve_child_path;

pub const MAX_PROJECT_BRIEF_NAME_CHARS: usize = 160;
pub const MAX_PROJECT_BRIEF_DESCRIPTION_CHARS: usize = 600;
pub const MAX_PROJECT_BRIEF_INSTRUCTIONS_CHARS: usize = 2000;
pub const MAX_PROJECT_BRIEF_FILE_PATHS: usize = 150;
pub const MAX_PROJECT_BRIEF_PATH_CHARS: usize = 160;
pub const MAX_PROJECT_BRIEF_COMMANDS: usize = 12;
pub const MAX_PROJECT_BRIEF_COMMAND_CHARS: usize = 240;
pub const MAX_PROJECT_BRIEF_EXAMPLES: usize = 2;
pub const MAX_PROJECT_BRIEF_EXAMPLE_BYTES: usize = 8 * 1024;
const MAX_PROJECT_BRIEF_TREE_DEPTH: usize = 6;
const MAX_PROJECT_BRIEF_TREE_ENTRIES: usize = 5000;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    ".helix",
    ".idea",
    ".vscode",
    ".aws",
    ".ssh",
    ".gnupg",
    ".kube",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    ".parcel-cache",
    "coverage",
    ".nyc_output",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".tox",
    ".venv",
    "venv",
    "env",
    ".gradle",
    ".eggs",
    "site-packages",
    "vendor",
    "Pods",
    "DerivedData",
];

fn ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d))
}

fn sensitive_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == ".env" || lower.starts_with(".env.") || lower == ".envrc" {
        return true;
    }
    if matches!(
        lower.as_str(),
        ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".git-credentials"
            | ".htpasswd"
            | ".pgpass"
            | "credentials"
            | "credentials.json"
            | "credentials.yaml"
            | "credentials.yml"
            | "secrets.json"
            | "secrets.yaml"
            | "secrets.yml"
            | "secrets.toml"
            | "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
    ) {
        return true;
    }
    if lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || lower.starts_with("id_ecdsa")
        || lower.starts_with("id_dsa")
    {
        return true;
    }
    if lower.ends_with(".secret") || lower.ends_with(".secrets") {
        return true;
    }
    if lower.ends_with(".json")
        && (lower.contains("service-account") || lower.contains("service_account"))
    {
        return true;
    }
    const SECRET_EXTENSIONS: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk"];
    SECRET_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorkflowExample {
    /// Relative POSIX path under `.helix/workflows/`.
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBrief {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub examples: Vec<ProjectWorkflowExample>,
}

impl ProjectBrief {
    pub fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.description.is_none()
            && self.instructions.is_none()
            && self.file_paths.is_empty()
            && self.commands.is_empty()
            && self.examples.is_empty()
    }
}

fn clamp_chars(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn sanitize_single_line(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let raw = raw?;
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let clamped = clamp_chars(&collapsed, max_chars);
    let trimmed = clamped.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn sanitize_multiline(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let raw = raw?;
    let mut out = String::new();
    let mut used = 0usize;
    for ch in raw.chars() {
        if used >= max_chars {
            break;
        }
        if ch == '\r' {
            continue;
        }
        if ch == '\n' || ch == '\t' || !ch.is_control() {
            out.push(ch);
            used += 1;
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn sanitize_commands(commands: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for command in commands {
        if out.len() >= MAX_PROJECT_BRIEF_COMMANDS {
            break;
        }
        let collapsed = command.split_whitespace().collect::<Vec<_>>().join(" ");
        let clamped = clamp_chars(&collapsed, MAX_PROJECT_BRIEF_COMMAND_CHARS);
        let trimmed = clamped.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn collect_file_paths(canonical_root: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    let mut visited = 0usize;
    collect_file_paths_recursive(
        canonical_root,
        Path::new(""),
        0,
        &mut visited,
        &mut paths,
    );
    paths
}

fn collect_file_paths_recursive(
    canonical_root: &Path,
    relative_dir: &Path,
    depth: usize,
    visited: &mut usize,
    out: &mut Vec<String>,
) {
    if depth > MAX_PROJECT_BRIEF_TREE_DEPTH
        || out.len() >= MAX_PROJECT_BRIEF_FILE_PATHS
        || *visited >= MAX_PROJECT_BRIEF_TREE_ENTRIES
    {
        return;
    }

    let dir = canonical_root.join(relative_dir);
    let Ok(read_dir) = fs::read_dir(&dir) else {
        return;
    };
    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        *visited += 1;
        if *visited > MAX_PROJECT_BRIEF_TREE_ENTRIES {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().into_owned();
        entries.push((file_name, entry.path()));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    for (file_name, full_path) in entries {
        if out.len() >= MAX_PROJECT_BRIEF_FILE_PATHS {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&full_path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if ignored_dir(&file_name) {
                continue;
            }
            let next_rel = relative_dir.join(&file_name);
            collect_file_paths_recursive(canonical_root, &next_rel, depth + 1, visited, out);
            continue;
        }
        if !meta.is_file() || sensitive_file(&file_name) {
            continue;
        }
        let rel = relative_dir.join(&file_name);
        let rel_posix = rel
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("/");
        if rel_posix.is_empty() || rel_posix.chars().count() > MAX_PROJECT_BRIEF_PATH_CHARS {
            continue;
        }
        // Defense in depth: only include paths that still canonically live under the root.
        let Ok(canonical) = fs::canonicalize(&full_path) else {
            continue;
        };
        if !canonical.starts_with(canonical_root) {
            continue;
        }
        out.push(rel_posix);
    }
}

fn read_bounded_example(path: &Path, max_bytes: usize) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::with_capacity(max_bytes.min(8 * 1024));
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > max_bytes {
        return None;
    }
    let content = String::from_utf8(bytes).ok()?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn collect_workflow_examples(canonical_root: &Path) -> Vec<ProjectWorkflowExample> {
    let Some(workflows_dir) = safe_resolve_child_path(canonical_root, ".helix/workflows") else {
        return Vec::new();
    };
    let Ok(read_dir) = fs::read_dir(&workflows_dir) else {
        return Vec::new();
    };
    let mut candidates: Vec<(String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let lower = file_name.to_ascii_lowercase();
        if !(lower.ends_with(".yaml") || lower.ends_with(".yml") || lower.ends_with(".md")) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_PROJECT_BRIEF_EXAMPLE_BYTES as u64 {
            continue;
        }
        candidates.push((file_name, entry.path()));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0));

    let mut examples = Vec::new();
    for (file_name, path) in candidates {
        if examples.len() >= MAX_PROJECT_BRIEF_EXAMPLES {
            break;
        }
        let Ok(canonical) = fs::canonicalize(&path) else {
            continue;
        };
        if !canonical.starts_with(canonical_root) {
            continue;
        }
        let Some(content) = read_bounded_example(&canonical, MAX_PROJECT_BRIEF_EXAMPLE_BYTES) else {
            continue;
        };
        examples.push(ProjectWorkflowExample {
            path: format!(".helix/workflows/{}", file_name),
            content,
        });
    }
    examples
}

/// Builds a bounded, deterministic project brief from a project's resolved working
/// directory + metadata. All filesystem access is read-only and root-sandboxed.
pub fn build_project_brief(
    working_dir: &Path,
    name: Option<&str>,
    description: Option<&str>,
    instructions: Option<&str>,
    commands: &[String],
) -> ProjectBrief {
    let mut brief = ProjectBrief {
        name: sanitize_single_line(name, MAX_PROJECT_BRIEF_NAME_CHARS),
        description: sanitize_single_line(description, MAX_PROJECT_BRIEF_DESCRIPTION_CHARS),
        instructions: sanitize_multiline(instructions, MAX_PROJECT_BRIEF_INSTRUCTIONS_CHARS),
        file_paths: Vec::new(),
        commands: sanitize_commands(commands),
        examples: Vec::new(),
    };

    let Ok(canonical_root) = fs::canonicalize(working_dir) else {
        return brief;
    };
    if !canonical_root.is_dir() {
        return brief;
    }

    brief.file_paths = collect_file_paths(&canonical_root);
    brief.examples = collect_workflow_examples(&canonical_root);
    brief
}
