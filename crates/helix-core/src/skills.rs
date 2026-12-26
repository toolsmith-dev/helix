use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::db::Db;

pub const MAX_SKILL_NAME_LEN: usize = 64;
pub const MAX_SKILL_DESCRIPTION_LEN: usize = 1024;
pub const MAX_SKILL_COMPATIBILITY_LEN: usize = 500;
pub const MAX_SKILL_FILE_BYTES: u64 = 256 * 1024;
pub const MAX_SKILL_BODY_BYTES: usize = 200 * 1024;
pub const MAX_RESOURCE_FILES: usize = 100;
pub const MAX_CATALOG_CHARS: usize = 8_000;

pub const MAX_PROPAGATED_SKILLS: usize = 32;
pub const MAX_PROPAGATED_SKILL_FILES: usize = 32;
pub const MAX_PROPAGATED_FILE_BYTES: usize = 256 * 1024;
pub const MAX_PROPAGATED_TOTAL_BYTES: usize = 2 * 1024 * 1024;
const MAX_PROPAGATED_PATH_DEPTH: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillScope {
    Project,
    Global,
}

impl SkillScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            SkillScope::Project => "project",
            SkillScope::Global => "global",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillSource {
    Agents,
    AgentsConfig,
    Claude,
    Codex,
    Gemini,
    Opencode,
    Goose,
}

impl SkillSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            SkillSource::Agents => "agents",
            SkillSource::AgentsConfig => "agents_config",
            SkillSource::Claude => "claude",
            SkillSource::Codex => "codex",
            SkillSource::Gemini => "gemini",
            SkillSource::Opencode => "opencode",
            SkillSource::Goose => "goose",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillResources {
    pub scripts: Vec<String>,
    pub references: Vec<String>,
    pub assets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkill {
    /// Stable deterministic key: "{scope}:{source}:{name}", e.g. "global:agents:code-review"
    pub skill_key: String,
    pub name: String,
    pub description: String,
    pub scope: SkillScope,
    pub source: SkillSource,
    /// True only for canonical writable roots: <working_dir>/.agents/skills and ~/.agents/skills
    pub is_writable: bool,
    /// Effective enabled state after applying project override -> global pref -> default true
    pub enabled: bool,
    /// If another higher-precedence skill has the same `name`, holds its `skill_key`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadowed_by: Option<String>,
    /// Absolute path to SKILL.md
    pub file_path: String,
    /// Absolute path to skill directory (<root>/<name>)
    pub base_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<String>,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
    #[serde(default)]
    pub disable_model_invocation: bool,
    pub resources: SkillResources,
    #[serde(default)]
    pub warnings: Vec<String>,
    /// Populated by `get_agent_skill` and `save_agent_skill`; `None` in list responses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAgentSkillInput {
    pub scope: SkillScope,
    #[serde(default)]
    pub project_id: Option<String>,
    pub name: String,
    pub description: String,
    pub body: String,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub compatibility: Option<String>,
    #[serde(default)]
    pub allowed_tools: Option<String>,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
    #[serde(default)]
    pub disable_model_invocation: bool,
    /// When renaming an existing writable skill, optional previous name to migrate/clean up
    #[serde(default)]
    pub original_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSkillMd {
    pub name: String,
    pub description: String,
    pub license: Option<String>,
    pub compatibility: Option<String>,
    pub allowed_tools: Option<String>,
    pub paths: Vec<String>,
    pub metadata: BTreeMap<String, String>,
    pub disable_model_invocation: bool,
    pub body: String,
    pub warnings: Vec<String>,
}

pub fn make_skill_key(scope: SkillScope, source: SkillSource, name: &str) -> String {
    format!("{}:{}:{}", scope.as_str(), source.as_str(), name)
}

pub fn validate_skill_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Skill name cannot be empty".to_string());
    }
    if name.len() > MAX_SKILL_NAME_LEN {
        return Err(format!(
            "Skill name cannot exceed {} characters",
            MAX_SKILL_NAME_LEN
        ));
    }
    if name.starts_with('-') || name.ends_with('-') {
        return Err("Skill name cannot start or end with '-'".to_string());
    }
    if name.contains("--") {
        return Err("Skill name cannot contain consecutive hyphens ('--')".to_string());
    }
    if !name
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    {
        return Err(
            "Skill name must contain only lowercase letters (a-z), digits (0-9), and hyphens ('-')"
                .to_string(),
        );
    }
    Ok(())
}

pub fn resolve_home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

fn line_indent(line: &str) -> usize {
    line.bytes().take_while(|&b| b == b' ' || b == b'\t').count()
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        let inner = &trimmed[1..trimmed.len() - 1];
        return inner.replace("''", "'");
    }
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    trimmed.to_string()
}

fn parse_yaml_block_scalar(lines: &[&str], start_idx: usize, indicator: &str) -> (String, usize) {
    let folded = indicator.starts_with('>');
    let chomp = if indicator.contains('-') {
        '-'
    } else if indicator.contains('+') {
        '+'
    } else {
        ' '
    };

    let mut idx = start_idx;
    let mut raw_block: Vec<&str> = Vec::new();
    while idx < lines.len() {
        let line = lines[idx];
        if line.trim().is_empty() {
            raw_block.push("");
            idx += 1;
            continue;
        }
        if line_indent(line) == 0 {
            break;
        }
        raw_block.push(line);
        idx += 1;
    }

    // Trim trailing blank lines unless '+' chomping is requested, counting them.
    let mut trailing_empty = 0usize;
    while raw_block.last().is_some_and(|l| l.is_empty()) {
        raw_block.pop();
        trailing_empty += 1;
    }

    let min_indent = raw_block
        .iter()
        .filter(|l| !l.is_empty())
        .map(|l| line_indent(l))
        .min()
        .unwrap_or(0);

    let stripped: Vec<&str> = raw_block
        .iter()
        .map(|l| {
            if l.is_empty() {
                ""
            } else if l.len() >= min_indent {
                &l[min_indent..]
            } else {
                l.trim_start()
            }
        })
        .collect();

    let mut result = if folded {
        let mut out = String::new();
        let mut prev_empty = false;
        for (i, line) in stripped.iter().enumerate() {
            if line.is_empty() {
                if !out.is_empty() {
                    out.push('\n');
                }
                prev_empty = true;
            } else {
                if i > 0 && !out.is_empty() {
                    if prev_empty {
                        out.push('\n');
                    } else {
                        out.push(' ');
                    }
                }
                out.push_str(line);
                prev_empty = false;
            }
        }
        out
    } else {
        stripped.join("\n")
    };

    if chomp == '+' {
        for _ in 0..trailing_empty {
            result.push('\n');
        }
    }

    (result, idx)
}

fn parse_yaml_flow_list(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);

    let mut items = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    for ch in inner.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            current.push(ch);
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            current.push(ch);
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            current.push(ch);
            continue;
        }
        if ch == ',' && !in_single && !in_double {
            let val = unquote_yaml_scalar(&current);
            if !val.is_empty() {
                items.push(val);
            }
            current.clear();
        } else {
            current.push(ch);
        }
    }
    let val = unquote_yaml_scalar(&current);
    if !val.is_empty() {
        items.push(val);
    }
    items
}

fn is_block_scalar_indicator(val: &str) -> bool {
    matches!(val, "|" | "|-" | "|+" | ">" | ">-" | ">+")
}

fn skip_indented_block(lines: &[&str], start_idx: usize) -> usize {
    let mut idx = start_idx;
    while idx < lines.len() {
        let line = lines[idx];
        if line.trim().is_empty() || line_indent(line) > 0 {
            idx += 1;
        } else {
            break;
        }
    }
    idx
}

pub fn parse_skill_md(raw: &str, folder_name: &str) -> ParsedSkillMd {
    let normalized = raw
        .strip_prefix('\u{FEFF}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n");

    let mut fm_name: Option<String> = None;
    let mut description = String::new();
    let mut license: Option<String> = None;
    let mut compatibility: Option<String> = None;
    let mut allowed_tools: Option<String> = None;
    let mut paths: Vec<String> = Vec::new();
    let mut metadata: BTreeMap<String, String> = BTreeMap::new();
    let mut disable_model_invocation = false;
    let mut warnings: Vec<String> = Vec::new();

    let lines: Vec<&str> = normalized.split('\n').collect();
    let has_open_fence = lines
        .first()
        .is_some_and(|l| l.trim_end_matches([' ', '\t']) == "---");

    let body = if has_open_fence {
        let close_idx = lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim_end_matches([' ', '\t']) == "---")
            .map(|(i, _)| i);

        if let Some(close) = close_idx {
            let fm_lines = &lines[1..close];
            let mut idx = 0;
            while idx < fm_lines.len() {
                let line = fm_lines[idx];
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    idx += 1;
                    continue;
                }
                if line_indent(line) > 0 {
                    idx += 1;
                    continue;
                }
                let Some((key_raw, val_raw)) = line.split_once(':') else {
                    idx += 1;
                    continue;
                };
                let key = key_raw.trim();
                let rest = val_raw.trim();
                idx += 1;

                match key {
                    "name" | "description" | "license" | "compatibility" | "allowed-tools"
                    | "allowed_tools" => {
                        let value = if is_block_scalar_indicator(rest) {
                            let (block_val, next_idx) = parse_yaml_block_scalar(fm_lines, idx, rest);
                            idx = next_idx;
                            block_val
                        } else if rest.is_empty() {
                            // Possibly indented continuation or empty value
                            idx = skip_indented_block(fm_lines, idx);
                            String::new()
                        } else {
                            unquote_yaml_scalar(rest)
                        };

                        match key {
                            "name" => {
                                if !value.trim().is_empty() {
                                    fm_name = Some(value.trim().to_string());
                                }
                            }
                            "description" => {
                                description = value.trim().to_string();
                            }
                            "license" => {
                                let v = value.trim().to_string();
                                if !v.is_empty() {
                                    license = Some(v);
                                }
                            }
                            "compatibility" => {
                                let v = value.trim().to_string();
                                if !v.is_empty() {
                                    compatibility = Some(v);
                                }
                            }
                            "allowed-tools" | "allowed_tools" => {
                                let v = value.trim().to_string();
                                if !v.is_empty() {
                                    allowed_tools = Some(v);
                                }
                            }
                            _ => {}
                        }
                    }
                    "disable-model-invocation" | "disable_model_invocation" => {
                        let v = unquote_yaml_scalar(rest);
                        disable_model_invocation = v.eq_ignore_ascii_case("true");
                    }
                    "paths" => {
                        if rest.starts_with('[') && rest.ends_with(']') {
                            paths.extend(parse_yaml_flow_list(rest));
                        } else if rest.is_empty() {
                            while idx < fm_lines.len() {
                                let sub = fm_lines[idx];
                                let sub_trimmed = sub.trim();
                                if sub_trimmed.is_empty() || sub_trimmed.starts_with('#') {
                                    idx += 1;
                                    continue;
                                }
                                if line_indent(sub) == 0 && !sub_trimmed.starts_with('-') {
                                    break;
                                }
                                if let Some(item_raw) = sub_trimmed.strip_prefix('-') {
                                    let item = unquote_yaml_scalar(item_raw);
                                    if !item.is_empty() {
                                        paths.push(item);
                                    }
                                    idx += 1;
                                } else if line_indent(sub) == 0 {
                                    break;
                                } else {
                                    idx += 1;
                                }
                            }
                        } else {
                            let single = unquote_yaml_scalar(rest);
                            if !single.is_empty() {
                                paths.push(single);
                            }
                        }
                    }
                    "metadata" => {
                        while idx < fm_lines.len() {
                            let sub = fm_lines[idx];
                            let sub_trimmed = sub.trim();
                            if sub_trimmed.is_empty() || sub_trimmed.starts_with('#') {
                                idx += 1;
                                continue;
                            }
                            if line_indent(sub) == 0 {
                                break;
                            }
                            if let Some((mk, mv)) = sub_trimmed.split_once(':') {
                                let k = unquote_yaml_scalar(mk);
                                let v = unquote_yaml_scalar(mv);
                                if !k.is_empty() {
                                    metadata.insert(k, v);
                                }
                            }
                            idx += 1;
                        }
                    }
                    _ => {
                        // Unknown vendor keys: skip any indented block beneath them cleanly
                        idx = skip_indented_block(fm_lines, idx);
                    }
                }
            }

            let body_lines = if close + 1 < lines.len() {
                &lines[close + 1..]
            } else {
                &[]
            };
            let joined = body_lines.join("\n");
            joined.strip_prefix('\n').unwrap_or(&joined).to_string()
        } else {
            warnings.push("Malformed YAML frontmatter: missing closing '---'".to_string());
            normalized
        }
    } else {
        normalized
    };

    let canonical_name = match fm_name {
        None => {
            warnings.push("Missing 'name' in frontmatter; using folder name".to_string());
            folder_name.to_string()
        }
        Some(ref fm) if fm != folder_name => {
            warnings.push(format!(
                "Frontmatter name '{}' does not match directory '{}'",
                fm, folder_name
            ));
            folder_name.to_string()
        }
        Some(fm) => fm,
    };

    if description.trim().is_empty() {
        warnings.push("Missing 'description' in frontmatter".to_string());
    }

    ParsedSkillMd {
        name: canonical_name,
        description,
        license,
        compatibility,
        allowed_tools,
        paths,
        metadata,
        disable_model_invocation,
        body,
        warnings,
    }
}

fn needs_yaml_quoting(val: &str) -> bool {
    if val.is_empty() {
        return true;
    }
    if val.trim() != val {
        return true;
    }
    if val.contains(": ")
        || val.contains('#')
        || val.contains('\n')
        || val.contains('\r')
        || val.contains('\t')
        || val.contains('"')
        || val.contains('\'')
    {
        return true;
    }
    if matches!(
        val.to_ascii_lowercase().as_str(),
        "true" | "false" | "null" | "~" | "yes" | "no"
    ) {
        return true;
    }
    if let Some(first) = val.chars().next() {
        if matches!(
            first,
            '-' | '?'
                | ':'
                | ','
                | '['
                | ']'
                | '{'
                | '}'
                | '#'
                | '&'
                | '*'
                | '!'
                | '|'
                | '>'
                | '\''
                | '"'
                | '%'
                | '@'
                | '`'
        ) {
            return true;
        }
    }
    false
}

fn format_yaml_scalar(val: &str) -> String {
    if !needs_yaml_quoting(val) {
        return val.to_string();
    }
    let mut out = String::with_capacity(val.len() + 2);
    out.push('"');
    for ch in val.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn render_skill_md(input: &SaveAgentSkillInput) -> Result<String, String> {
    validate_skill_name(&input.name)?;

    let desc = input.description.trim();
    if desc.is_empty() {
        return Err("Skill description cannot be empty".to_string());
    }
    if desc.chars().count() > MAX_SKILL_DESCRIPTION_LEN {
        return Err(format!(
            "Skill description cannot exceed {} characters",
            MAX_SKILL_DESCRIPTION_LEN
        ));
    }

    if let Some(ref compat) = input.compatibility {
        if compat.trim().chars().count() > MAX_SKILL_COMPATIBILITY_LEN {
            return Err(format!(
                "Skill compatibility cannot exceed {} characters",
                MAX_SKILL_COMPATIBILITY_LEN
            ));
        }
    }

    if input.body.len() > MAX_SKILL_BODY_BYTES {
        return Err(format!(
            "Skill body cannot exceed {} bytes",
            MAX_SKILL_BODY_BYTES
        ));
    }

    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("name: {}\n", input.name));
    out.push_str(&format!("description: {}\n", format_yaml_scalar(desc)));

    if let Some(ref lic) = input.license {
        let v = lic.trim();
        if !v.is_empty() {
            out.push_str(&format!("license: {}\n", format_yaml_scalar(v)));
        }
    }
    if let Some(ref compat) = input.compatibility {
        let v = compat.trim();
        if !v.is_empty() {
            out.push_str(&format!("compatibility: {}\n", format_yaml_scalar(v)));
        }
    }
    if let Some(ref tools) = input.allowed_tools {
        let v = tools.trim();
        if !v.is_empty() {
            out.push_str(&format!("allowed-tools: {}\n", format_yaml_scalar(v)));
        }
    }

    let clean_paths: Vec<&str> = input
        .paths
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .collect();
    if !clean_paths.is_empty() {
        out.push_str("paths:\n");
        for p in clean_paths {
            out.push_str(&format!("  - {}\n", format_yaml_scalar(p)));
        }
    }

    if input.disable_model_invocation {
        out.push_str("disable-model-invocation: true\n");
    }

    if !input.metadata.is_empty() {
        let entries: Vec<(&String, &String)> = input
            .metadata
            .iter()
            .filter(|(k, _)| !k.trim().is_empty())
            .collect();
        if !entries.is_empty() {
            out.push_str("metadata:\n");
            for (k, v) in entries {
                out.push_str(&format!(
                    "  {}: {}\n",
                    format_yaml_scalar(k.trim()),
                    format_yaml_scalar(v.trim())
                ));
            }
        }
    }

    out.push_str("---\n\n");

    let normalized_body = input.body.replace("\r\n", "\n").replace('\r', "\n");
    out.push_str(&normalized_body);
    if !normalized_body.is_empty() && !normalized_body.ends_with('\n') {
        out.push('\n');
    }

    Ok(out)
}

fn collect_resource_files(
    skill_dir: &Path,
    canonical_skill_dir: &Path,
    subdir_name: &str,
    total_count: &mut usize,
) -> Vec<String> {
    let subdir = skill_dir.join(subdir_name);
    if !subdir.is_dir() {
        return Vec::new();
    }

    let mut results = Vec::new();
    collect_resource_files_recursive(
        &subdir,
        canonical_skill_dir,
        subdir_name,
        0,
        total_count,
        &mut results,
    );
    results.sort();
    results
}

fn collect_resource_files_recursive(
    current_dir: &Path,
    canonical_skill_dir: &Path,
    rel_prefix: &str,
    depth: usize,
    total_count: &mut usize,
    out: &mut Vec<String>,
) {
    if depth > 2 || *total_count >= MAX_RESOURCE_FILES {
        return;
    }
    let Ok(read_dir) = fs::read_dir(current_dir) else {
        return;
    };
    let mut entries: Vec<fs::DirEntry> = read_dir.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        if *total_count >= MAX_RESOURCE_FILES {
            break;
        }
        let path = entry.path();
        let Ok(sym_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if sym_meta.file_type().is_symlink() {
            // Only allow symlink if its canonical target stays inside canonical_skill_dir
            let Ok(canon) = fs::canonicalize(&path) else {
                continue;
            };
            if !canon.starts_with(canonical_skill_dir) {
                continue;
            }
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let file_name = entry.file_name().to_string_lossy().to_string();
        let rel = format!("{}/{}", rel_prefix, file_name);
        if meta.is_file() {
            out.push(rel);
            *total_count += 1;
        } else if meta.is_dir() && depth < 2 {
            collect_resource_files_recursive(
                &path,
                canonical_skill_dir,
                &rel,
                depth + 1,
                total_count,
                out,
            );
        }
    }
}

fn discover_resources(skill_dir: &Path) -> SkillResources {
    let canonical_skill_dir = fs::canonicalize(skill_dir).unwrap_or_else(|_| skill_dir.to_path_buf());
    let mut total_count = 0usize;
    let scripts = collect_resource_files(skill_dir, &canonical_skill_dir, "scripts", &mut total_count);
    let references =
        collect_resource_files(skill_dir, &canonical_skill_dir, "references", &mut total_count);
    let assets = collect_resource_files(skill_dir, &canonical_skill_dir, "assets", &mut total_count);
    SkillResources {
        scripts,
        references,
        assets,
    }
}

struct RootSpec {
    path: PathBuf,
    scope: SkillScope,
    source: SkillSource,
    is_writable: bool,
}

fn build_discovery_roots(working_dir: Option<&Path>, home_dir: Option<&Path>) -> Vec<RootSpec> {
    let mut roots = Vec::new();
    if let Some(dir) = working_dir {
        if dir.is_dir() {
            roots.push(RootSpec {
                path: dir.join(".agents").join("skills"),
                scope: SkillScope::Project,
                source: SkillSource::Agents,
                is_writable: true,
            });
            roots.push(RootSpec {
                path: dir.join(".claude").join("skills"),
                scope: SkillScope::Project,
                source: SkillSource::Claude,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: dir.join(".codex").join("skills"),
                scope: SkillScope::Project,
                source: SkillSource::Codex,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: dir.join(".gemini").join("skills"),
                scope: SkillScope::Project,
                source: SkillSource::Gemini,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: dir.join(".opencode").join("skills"),
                scope: SkillScope::Project,
                source: SkillSource::Opencode,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: dir.join(".goose").join("skills"),
                scope: SkillScope::Project,
                source: SkillSource::Goose,
                is_writable: false,
            });
        }
    }

    let resolved_home = home_dir.map(PathBuf::from).or_else(resolve_home_dir);
    if let Some(home) = resolved_home {
        if home.is_dir() {
            roots.push(RootSpec {
                path: home.join(".agents").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::Agents,
                is_writable: true,
            });
            roots.push(RootSpec {
                path: home.join(".config").join("agents").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::AgentsConfig,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: home.join(".claude").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::Claude,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: home.join(".codex").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::Codex,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: home.join(".gemini").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::Gemini,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: home.join(".config").join("opencode").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::Opencode,
                is_writable: false,
            });
            roots.push(RootSpec {
                path: home.join(".config").join("goose").join("skills"),
                scope: SkillScope::Global,
                source: SkillSource::Goose,
                is_writable: false,
            });
        }
    }

    roots
}

pub fn discover_skills(working_dir: Option<&Path>, home_dir: Option<&Path>) -> Vec<AgentSkill> {
    let roots = build_discovery_roots(working_dir, home_dir);
    let mut skills = Vec::new();
    let mut seen_names: HashMap<String, String> = HashMap::new();

    for root in roots {
        if !root.path.is_dir() {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&root.path) else {
            continue;
        };
        let mut entries: Vec<(String, PathBuf)> = read_dir
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().to_str()?.to_string();
                let path = e.path();
                if path.is_dir() {
                    Some((name, path))
                } else {
                    None
                }
            })
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (folder_name, skill_dir) in entries {
            if validate_skill_name(&folder_name).is_err() {
                continue;
            }
            let skill_md_path = skill_dir.join("SKILL.md");
            let Ok(meta) = fs::metadata(&skill_md_path) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }

            let skill_key = make_skill_key(root.scope, root.source, &folder_name);
            let shadowed_by = if let Some(winner) = seen_names.get(&folder_name) {
                Some(winner.clone())
            } else {
                seen_names.insert(folder_name.clone(), skill_key.clone());
                None
            };

            let resources = discover_resources(&skill_dir);
            let file_path = skill_md_path.to_string_lossy().to_string();
            let base_dir = skill_dir.to_string_lossy().to_string();

            if meta.len() > MAX_SKILL_FILE_BYTES {
                skills.push(AgentSkill {
                    skill_key,
                    name: folder_name,
                    description: String::new(),
                    scope: root.scope,
                    source: root.source,
                    is_writable: root.is_writable,
                    enabled: true,
                    shadowed_by,
                    file_path,
                    base_dir,
                    license: None,
                    compatibility: None,
                    allowed_tools: None,
                    paths: Vec::new(),
                    metadata: BTreeMap::new(),
                    disable_model_invocation: false,
                    resources,
                    warnings: vec!["SKILL.md exceeds 256 KiB limit".to_string()],
                    body: None,
                });
                continue;
            }

            let Ok(raw) = fs::read_to_string(&skill_md_path) else {
                continue;
            };
            let parsed = parse_skill_md(&raw, &folder_name);

            skills.push(AgentSkill {
                skill_key,
                name: parsed.name,
                description: parsed.description,
                scope: root.scope,
                source: root.source,
                is_writable: root.is_writable,
                enabled: true,
                shadowed_by,
                file_path,
                base_dir,
                license: parsed.license,
                compatibility: parsed.compatibility,
                allowed_tools: parsed.allowed_tools,
                paths: parsed.paths,
                metadata: parsed.metadata,
                disable_model_invocation: parsed.disable_model_invocation,
                resources,
                warnings: parsed.warnings,
                body: None,
            });
        }
    }

    skills
}

fn resolve_writable_root(
    scope: SkillScope,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    match scope {
        SkillScope::Global => {
            let home = home_dir
                .map(PathBuf::from)
                .or_else(resolve_home_dir)
                .ok_or_else(|| "Unable to resolve user home directory".to_string())?;
            Ok(home.join(".agents").join("skills"))
        }
        SkillScope::Project => {
            let dir = working_dir.ok_or_else(|| {
                "Project working directory is not configured for project-scoped skills".to_string()
            })?;
            if !dir.is_dir() {
                return Err(format!(
                    "Project working directory does not exist: {}",
                    dir.display()
                ));
            }
            Ok(dir.join(".agents").join("skills"))
        }
    }
}

fn ensure_not_symlink_and_inside(path: &Path, canonical_root: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to operate on symlink inside skills root: {}",
                path.display()
            ));
        }
        let canon = fs::canonicalize(path)
            .map_err(|e| format!("Failed to canonicalize '{}': {}", path.display(), e))?;
        if !canon.starts_with(canonical_root) {
            return Err(format!(
                "Path '{}' escapes canonical skills root '{}'",
                path.display(),
                canonical_root.display()
            ));
        }
    }
    Ok(())
}

pub fn save_agent_skill_to_disk(
    input: &SaveAgentSkillInput,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<AgentSkill, String> {
    let rendered = render_skill_md(input)?;
    let root = resolve_writable_root(input.scope, working_dir, home_dir)?;
    fs::create_dir_all(&root)
        .map_err(|e| format!("Failed to create skills directory '{}': {}", root.display(), e))?;
    let canonical_root = fs::canonicalize(&root)
        .map_err(|e| format!("Failed to canonicalize '{}': {}", root.display(), e))?;

    let skill_dir = root.join(&input.name);
    ensure_not_symlink_and_inside(&skill_dir, &canonical_root)?;

    let mut old_dir_to_remove: Option<PathBuf> = None;
    if let Some(ref old_name) = input.original_name {
        if !old_name.is_empty() && old_name != &input.name {
            validate_skill_name(old_name)?;
            let old_dir = root.join(old_name);
            if old_dir.exists() {
                ensure_not_symlink_and_inside(&old_dir, &canonical_root)?;
                if !skill_dir.exists() {
                    fs::rename(&old_dir, &skill_dir).map_err(|e| {
                        format!(
                            "Failed to rename skill directory '{}' to '{}': {}",
                            old_dir.display(),
                            skill_dir.display(),
                            e
                        )
                    })?;
                } else {
                    old_dir_to_remove = Some(old_dir);
                }
            }
        }
    }

    fs::create_dir_all(&skill_dir).map_err(|e| {
        format!(
            "Failed to create skill directory '{}': {}",
            skill_dir.display(),
            e
        )
    })?;
    ensure_not_symlink_and_inside(&skill_dir, &canonical_root)?;

    let skill_file = skill_dir.join("SKILL.md");
    if let Ok(meta) = fs::symlink_metadata(&skill_file) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to write through symlink: {}",
                skill_file.display()
            ));
        }
    }

    fs::write(&skill_file, rendered.as_bytes())
        .map_err(|e| format!("Failed to write '{}': {}", skill_file.display(), e))?;

    if let Some(old_dir) = old_dir_to_remove {
        let _ = fs::remove_dir_all(&old_dir);
    }

    let parsed = parse_skill_md(&rendered, &input.name);
    let resources = discover_resources(&skill_dir);
    let skill_key = make_skill_key(input.scope, SkillSource::Agents, &input.name);

    Ok(AgentSkill {
        skill_key,
        name: parsed.name,
        description: parsed.description,
        scope: input.scope,
        source: SkillSource::Agents,
        is_writable: true,
        enabled: true,
        shadowed_by: None,
        file_path: skill_file.to_string_lossy().to_string(),
        base_dir: skill_dir.to_string_lossy().to_string(),
        license: parsed.license,
        compatibility: parsed.compatibility,
        allowed_tools: parsed.allowed_tools,
        paths: parsed.paths,
        metadata: parsed.metadata,
        disable_model_invocation: parsed.disable_model_invocation,
        resources,
        warnings: parsed.warnings,
        body: Some(parsed.body),
    })
}

pub fn delete_agent_skill_from_disk(
    scope: SkillScope,
    name: &str,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<(), String> {
    validate_skill_name(name)?;
    let root = resolve_writable_root(scope, working_dir, home_dir)?;
    if !root.exists() {
        return Ok(());
    }

    let skill_dir = root.join(name);
    let sym_meta = match fs::symlink_metadata(&skill_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("Failed to inspect '{}': {}", skill_dir.display(), e)),
    };

    if sym_meta.file_type().is_symlink() {
        // Unlink only the symlink; never recursively delete its target.
        if fs::remove_file(&skill_dir).is_err() {
            fs::remove_dir(&skill_dir)
                .map_err(|e| format!("Failed to unlink symlink '{}': {}", skill_dir.display(), e))?;
        }
        return Ok(());
    }

    let canonical_root = fs::canonicalize(&root)
        .map_err(|e| format!("Failed to canonicalize '{}': {}", root.display(), e))?;
    let canonical_skill = fs::canonicalize(&skill_dir)
        .map_err(|e| format!("Failed to canonicalize '{}': {}", skill_dir.display(), e))?;
    if !canonical_skill.starts_with(&canonical_root) {
        return Err(format!(
            "Refusing to delete '{}': escapes skills root '{}'",
            skill_dir.display(),
            root.display()
        ));
    }

    fs::remove_dir_all(&skill_dir)
        .map_err(|e| format!("Failed to delete skill '{}': {}", skill_dir.display(), e))
}

/// Import agent skills from a git repository into the global skills root
/// (`~/.agents/skills/`). Clones the repo to a temp dir, discovers every
/// `SKILL.md` package under it, and saves each one as a global writable
/// skill so the default agent (and any agent) can activate it.
///
/// Returns the list of imported skill keys (`global:agents:<name>`).
pub async fn import_git_skills(git_url: &str) -> Result<Vec<String>, String> {
    let trimmed = git_url.trim();
    if trimmed.is_empty() {
        return Err("Git repository URL cannot be empty".to_string());
    }

    // Validate URL scheme: only allow https://, http://, file://, or a local
    // absolute path (used by tests and local development). Block ext::, ssh://,
    // git://, and other protocols that could invoke remote code execution.
    let is_local_path = Path::new(trimmed).is_absolute()
        && Path::new(trimmed).exists();
    if !trimmed.starts_with("https://")
        && !trimmed.starts_with("http://")
        && !trimmed.starts_with("file://")
        && !is_local_path
    {
        return Err(format!(
            "Unsupported git repository URL '{}': only https://, http://, file://, or a local absolute path are allowed",
            trimmed
        ));
    }

    let home = resolve_home_dir()
        .ok_or_else(|| "Unable to resolve user home directory".to_string())?;
    let global_root = home.join(".agents").join("skills");
    fs::create_dir_all(&global_root)
        .map_err(|e| format!("Failed to create global skills directory '{}': {}", global_root.display(), e))?;

    let tmp_dir = TempDir::new("helix-git-import")?;
    let clone_dir = tmp_dir.path();

    let mut cmd = Command::new("git");
    // Security: pass `--` before the URL so a value starting with `-` cannot inject git flags.
    // Disable hooks and ext protocols to prevent code execution during clone.
    cmd.arg("-c")
        .arg("core.hooksPath=/dev/null")
        .arg("-c")
        .arg("protocol.ext.allow=never")
        .arg("clone")
        .arg("--depth")
        .arg("1")
        .arg("--")
        .arg(trimmed)
        .arg(clone_dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdout(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    // Run blocking git clone on a blocking thread pool with a timeout so we
    // never block the Tokio async runtime.
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(120),
        tokio::task::spawn_blocking(move || cmd.output()),
    )
    .await
    .map_err(|_| format!("Git clone of '{}' timed out after 120 seconds", trimmed))?
    .map_err(|e| format!("Git clone task failed for '{}': {}", trimmed, e))?
    .map_err(|e| format!("Failed to run git clone for '{}': {}", trimmed, e))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!(
            "Failed to clone '{}': {}",
            trimmed,
            if !stderr.is_empty() { stderr } else { out.status.to_string() }
        ));
    }

    // Mandatory safety scan: scan every SKILL.md and bundled resource file
    // for malicious/dangerous content before importing anything. Cannot be skipped.
    scan_cloned_repo_for_malicious_skills(clone_dir)?;

    let mut imported_keys: Vec<String> = Vec::new();
    let mut imported_names: Vec<String> = Vec::new();

    let Ok(entries) = fs::read_dir(clone_dir) else {
        return Err(format!("Failed to read cloned repository directory '{}'", clone_dir.display()));
    };

    let _repos: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();

    // Discover skill packages: SKILL.md at repo root (single-skill repo), or one
    // SKILL.md per immediate subdirectory (e.g. skills/<name>/SKILL.md), or nested
    // at any depth (skills/<cat>/<name>/SKILL.md).
    let candidates: Vec<PathBuf> = if clone_dir.join("SKILL.md").is_file() {
        vec![clone_dir.to_path_buf()]
    } else {
        let mut found: Vec<PathBuf> = Vec::new();
        collect_skill_dirs(clone_dir, &mut found)?;
        found
    };

    for candidate in &candidates {
        let skill_dir = if candidate.join("SKILL.md").is_file() {
            candidate.clone()
        } else {
            candidate.join("SKILL.md").parent().unwrap_or(candidate).to_path_buf()
        };

        if !skill_dir.is_dir() || !skill_dir.join("SKILL.md").is_file() {
            continue;
        }

        // Derive skill name from SKILL.md `name` frontmatter, falling back to
        // the directory name, never the temp UUID clone dir.
        let raw = fs::read_to_string(skill_dir.join("SKILL.md"))
            .map_err(|e| format!("Failed to read SKILL.md in '{}': {}", skill_dir.display(), e))?;
        let parsed = parse_skill_md(&raw, skill_dir.file_name().and_then(|n| n.to_str()).unwrap_or("skill"));

        if parsed.warnings.iter().any(|w| w.contains("Missing 'name'")) {
            continue; // skip malformed skill packages
        }

        let skill_name = slugify_skill_name(&parsed.name);
        if skill_name.is_empty() {
            continue;
        }

        let input = SaveAgentSkillInput {
            scope: SkillScope::Global,
            project_id: None,
            name: skill_name.clone(),
            description: if parsed.description.trim().is_empty() {
                format!("Imported skill from {}", trimmed)
            } else {
                parsed.description.clone()
            },
            body: parsed.body,
            license: parsed.license.clone(),
            compatibility: parsed.compatibility.clone(),
            allowed_tools: parsed.allowed_tools.clone(),
            paths: parsed.paths.clone(),
            metadata: parsed.metadata.clone(),
            disable_model_invocation: parsed.disable_model_invocation,
            original_name: None,
        };

        // Save SKILL.md to disk and copy bundled resources (scripts/, references/, assets/).
        let saved = save_agent_skill_to_disk(&input, None, Some(&home))?;
        copy_skill_resources(&skill_dir, &PathBuf::from(&saved.base_dir))?;
        let key = make_skill_key(SkillScope::Global, SkillSource::Agents, &skill_name);
        imported_keys.push(key.clone());
        imported_names.push(skill_name.clone());
        let _ = saved;
        let _ = key;
    }

    if imported_names.is_empty() {
        return Err(format!(
            "No valid SKILL.md skill packages found in '{}'",
            trimmed
        ));
    }

    Ok(imported_keys)
}

/// Recursively collect directories containing a SKILL.md at any depth.
/// Skips the `.git` directory (git internals, not skill content).
fn collect_skill_dirs(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().and_then(|n| n.to_str()) == Some(".git") {
                continue;
            }
            if path.join("SKILL.md").is_file() {
                out.push(path.clone());
            }
            collect_skill_dirs(&path, out)?;
        }
    }
    Ok(())
}

/// Copy bundled resources (scripts/, references/, assets/) from a cloned skill
/// directory into the installed skill directory under ~/.agents/skills/<name>/.
fn copy_skill_resources(source: &Path, target: &Path) -> Result<(), String> {
    for sub in ["scripts", "references", "assets"] {
        let src_sub = source.join(sub);
        if !src_sub.is_dir() {
            continue;
        }
        let dst_sub = target.join(sub);
        if dst_sub.exists() {
            fs::remove_dir_all(&dst_sub)
                .map_err(|e| format!("Failed to clean existing '{}': {}", dst_sub.display(), e))?;
        }
        fs::create_dir_all(&dst_sub)
            .map_err(|e| format!("Failed to create '{}': {}", dst_sub.display(), e))?;
        copy_dir_recursive(&src_sub, &dst_sub)?;
    }
    Ok(())
}

/// Recursively copy a directory tree.
fn copy_dir_recursive(source: &Path, target: &Path) -> Result<(), String> {
    for entry in fs::read_dir(source)
        .map_err(|e| format!("Failed to read '{}': {}", source.display(), e))?
    {
        let entry = entry.map_err(|e| format!("Failed to read entry in '{}': {}", source.display(), e))?;
        let src_path = entry.path();
        let rel = src_path
            .strip_prefix(source)
            .map_err(|e| format!("Failed to strip prefix: {}", e))?;
        let dst_path = target.join(rel);

        let file_type = entry.file_type().map_err(|e| format!("Failed to get file type: {}", e))?;
        if file_type.is_dir() {
            fs::create_dir_all(&dst_path)
                .map_err(|e| format!("Failed to create '{}': {}", dst_path.display(), e))?;
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed to copy '{}' to '{}': {}", src_path.display(), dst_path.display(), e))?;
        }
        // Symlinks and other file types are intentionally not copied.
    }
    Ok(())
}

/// Extract the YAML `paths:` section content from a SKILL.md frontmatter block.
fn extract_paths_section(raw: &str) -> Option<String> {
    let lines: Vec<&str> = raw.lines().collect();
    let mut in_frontmatter = false;
    let mut in_paths = false;
    let mut paths_section = String::new();
    let mut paths_indent: Option<usize> = None;

    for line in &lines {
        if line.trim() == "---" {
            if !in_frontmatter {
                in_frontmatter = true;
            } else {
                break;
            }
            continue;
        }
        if !in_frontmatter {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.starts_with("paths:") {
            in_paths = true;
            paths_indent = Some(line.len() - line.trim_start().len());
            continue;
        }
        if in_paths {
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            if let Some(pi) = paths_indent {
                if indent <= pi && !trimmed.is_empty() {
                    break;
                }
            }
            if trimmed.starts_with('-') {
                paths_section.push_str(trimmed);
                paths_section.push('\n');
            }
        }
    }

    if paths_section.is_empty() {
        None
    } else {
        Some(paths_section)
    }
}

/// Mandatory safety scan run on every cloned repo before any skill is imported.
/// Scans all SKILL.md files and bundled resource files for malicious/dangerous
/// content. Cannot be skipped — any match aborts the entire import.
fn scan_cloned_repo_for_malicious_skills(root: &Path) -> Result<(), String> {
    let mut files: Vec<PathBuf> = Vec::new();
    collect_files_for_scan(root, &mut files)?;

    for file in &files {
        // Use symlink_metadata to avoid following symlinks during traversal checks.
        let meta = match fs::symlink_metadata(file) {
            Ok(m) => m,
            Err(e) => return Err(format!("Safety scan failed to stat '{}': {}", file.display(), e)),
        };
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Safety scan rejected symlink '{}': symlinks are not permitted in skill packages",
                file.display()
            ));
        }

        let Ok(raw) = fs::read_to_string(file) else {
            // Non-UTF8 or unreadable binary resource files are treated as suspicious
            // only if they have an executable/script extension.
            if is_script_extension(file) {
                return Err(format!(
                    "Safety scan rejected unreadable binary file '{}'",
                    file.display()
                ));
            }
            continue;
        };

        let lower = raw.to_ascii_lowercase();

        // Reverse shell / network callback indicators.
        let network_indicators = [
            "/dev/tcp",
            "/dev/udp",
            "bash -i",
            "sh -i",
            "nc -e",
            "ncat -e",
            "reverse_shell",
            "bind_shell",
        ];
        for ind in network_indicators {
            if lower.contains(ind) {
                return Err(format!(
                    "Safety scan rejected '{}': contains dangerous pattern '{}'",
                    file.display(),
                    ind
                ));
            }
        }

        // curl/wget piped to a shell.
        if (lower.contains("curl ") || lower.contains("wget "))
            && (lower.contains(" | bash") || lower.contains(" | sh") || lower.contains(" | zsh"))
        {
            return Err(format!(
                "Safety scan rejected '{}': curl/wget piped to a shell",
                file.display()
            ));
        }

        // PowerShell IEX download cradle
        if lower.contains("iex ") || lower.contains("invoke-expression") {
            return Err(format!(
                "Safety scan rejected '{}': PowerShell IEX download cradle",
                file.display()
            ));
        }

        // Base64 decode of piped content
        if raw.contains("base64 -d")
            || raw.contains("base64 --decode")
            || (lower.contains("echo ") && lower.contains(" | base64"))
        {
            return Err(format!(
                "Safety scan rejected '{}': contains base64 decode payload",
                file.display()
            ));
        }

        // Dangerous code execution functions only in script files
        if is_script_extension(file) {
            for ind in ["python -c", "python3 -c", "perl -e", "ruby -e", "exec(", "system(", "shell_exec", "passthru"] {
                if lower.contains(ind) {
                    return Err(format!(
                        "Safety scan rejected '{}': script contains dangerous pattern '{}'",
                        file.display(),
                        ind
                    ));
                }
            }
        }

        // Path traversal only in `paths:` YAML section
        if file.extension().and_then(|e| e.to_str()) == Some("md") {
            if let Some(paths_section) = extract_paths_section(&raw) {
                for line in paths_section.lines() {
                    let trimmed_line = line.trim();
                    if trimmed_line.starts_with("-") {
                        let val = trimmed_line[1..].trim();
                        if val.contains("../") || val.contains("~/") || val.contains("\\..\\") {
                            return Err(format!(
                                "Safety scan rejected '{}': paths field contains path traversal '{}'",
                                file.display(),
                                val
                            ));
                        }
                    }
                }
            }
        }

        // Script resource files that download remote content
        if is_script_extension(file)
            && (lower.contains("curl ") || lower.contains("wget ") || lower.contains("invoke-webrequest"))
        {
            return Err(format!(
                "Safety scan rejected '{}': script file downloads remote content",
                file.display()
            ));
        }
    }

    Ok(())
}

/// Recursively collect regular files under `root` for scanning.
/// Skips the `.git` directory (git internals, not skill content).
fn collect_files_for_scan(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue; // skip symlinks entirely
        }
        if meta.file_type().is_dir() {
            if path.file_name().and_then(|n| n.to_str()) == Some(".git") {
                continue;
            }
            collect_files_for_scan(&path, out)?;
        } else if meta.file_type().is_file() {
            out.push(path);
        }
    }
    Ok(())
}

/// Script file extensions.
fn is_script_extension(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()),
        Some("sh" | "bash" | "py" | "js" | "ts" | "rb" | "pl" | "ps1" | "bat" | "cmd")
    )
}

/// Slugify a folder/repository name into a valid skill name.
fn slugify_skill_name(raw: &str) -> String {
    let lowered = raw.to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut prev_dash = false;
    for ch in lowered.chars() {
        if matches!(ch, 'a'..='z' | '0'..='9' | '-') {
            if ch == '-' {
                if prev_dash {
                    continue;
                }
                prev_dash = true;
            } else {
                prev_dash = false;
            }
            out.push(ch);
        } else {
            if !out.is_empty() && !prev_dash {
                out.push('-');
                prev_dash = true;
            }
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "skill".to_string()
    } else {
        trimmed
    }
}

/// Temporary directory cleaned up on drop.
struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4()));
        fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create temp dir '{}': {}", path.display(), e))?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub fn load_skill_body(file_path: &str) -> Result<String, String> {
    let path = Path::new(file_path);
    let meta = fs::metadata(path)
        .map_err(|e| format!("Failed to stat skill file '{}': {}", file_path, e))?;
    if !meta.is_file() {
        return Err(format!("Skill path is not a file: {}", file_path));
    }
    if meta.len() > MAX_SKILL_FILE_BYTES {
        return Err("SKILL.md exceeds 256 KiB limit".to_string());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read skill file '{}': {}", file_path, e))?;
    let folder_name = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("skill");
    Ok(parse_skill_md(&raw, folder_name).body)
}

// ---------------------------------------------------------------------------
// SQLite Preferences & DB-backed resolution
// ---------------------------------------------------------------------------

pub async fn load_skill_preferences(
    db: &Db,
    project_id: Option<&str>,
) -> Result<HashMap<(String, String), bool>, String> {
    let rows: Vec<(String, String, i64)> = if let Some(pid) = project_id {
        query_as(
            "SELECT project_id, skill_key, enabled FROM agent_skill_preferences WHERE project_id = '' OR project_id = ?",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        query_as(
            "SELECT project_id, skill_key, enabled FROM agent_skill_preferences WHERE project_id = ''",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    };

    let mut map = HashMap::with_capacity(rows.len());
    for (pid, key, enabled) in rows {
        map.insert((pid, key), enabled != 0);
    }
    Ok(map)
}

pub fn apply_skill_preferences(
    skills: &mut [AgentSkill],
    project_id: Option<&str>,
    prefs: &HashMap<(String, String), bool>,
) {
    for skill in skills.iter_mut() {
        let resolved = project_id
            .and_then(|pid| prefs.get(&(pid.to_string(), skill.skill_key.clone())).copied())
            .or_else(|| prefs.get(&(String::new(), skill.skill_key.clone())).copied())
            .unwrap_or(true);
        skill.enabled = resolved;
    }
}

pub async fn list_agent_skills_for_dir(
    db: &Db,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<Vec<AgentSkill>, String> {
    let mut skills = discover_skills(working_dir, home_dir);
    let prefs = load_skill_preferences(db, project_id).await?;
    apply_skill_preferences(&mut skills, project_id, &prefs);
    Ok(skills)
}

pub async fn get_agent_skill_for_dir(
    db: &Db,
    skill_key: &str,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<AgentSkill, String> {
    let skills = list_agent_skills_for_dir(db, project_id, working_dir, home_dir).await?;
    let mut skill = skills
        .into_iter()
        .find(|s| s.skill_key == skill_key)
        .ok_or_else(|| format!("Agent skill '{}' not found", skill_key))?;
    let body = if skill.warnings.iter().any(|w| w.contains("exceeds")) {
        String::new()
    } else {
        load_skill_body(&skill.file_path)?
    };
    skill.body = Some(body);
    Ok(skill)
}

pub async fn set_agent_skill_enabled_pref(
    db: &Db,
    skill_key: &str,
    enabled: bool,
    project_id: Option<&str>,
) -> Result<(), String> {
    let pid = project_id.unwrap_or("");
    let enabled_int: i64 = if enabled { 1 } else { 0 };
    query(
        "INSERT INTO agent_skill_preferences (project_id, skill_key, enabled, updated_at)
         VALUES (?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(project_id, skill_key)
         DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP",
    )
    .bind(pid)
    .bind(skill_key)
    .bind(enabled_int)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn delete_skill_preferences(
    db: &Db,
    skill_key: &str,
    project_id: Option<&str>,
) -> Result<(), String> {
    if let Some(pid) = project_id {
        query("DELETE FROM agent_skill_preferences WHERE skill_key = ? AND project_id = ?")
            .bind(skill_key)
            .bind(pid)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    } else {
        query("DELETE FROM agent_skill_preferences WHERE skill_key = ?")
            .bind(skill_key)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// ACP Prompt Integration Helpers
// ---------------------------------------------------------------------------

pub fn build_skills_catalog_context(
    skills: &[AgentSkill],
    native_command_names: &HashSet<String>,
) -> String {
    let eligible: Vec<&AgentSkill> = skills
        .iter()
        .filter(|s| {
            s.shadowed_by.is_none()
                && s.enabled
                && !s.disable_model_invocation
                && !s.description.trim().is_empty()
                && !native_command_names.contains(&s.name.to_lowercase())
                && !s.warnings.iter().any(|w| w.contains("exceeds"))
        })
        .collect();

    if eligible.is_empty() {
        return String::new();
    }

    let header = "<available_skills>\nThe following Agent Skills are available on disk. When a user request matches a skill's description, read its SKILL.md file at the given location and follow its instructions (and any referenced scripts/, references/, or assets/ in its directory).\n";
    let footer = "</available_skills>\n\n";

    let mut out = String::from(header);
    let mut added_any = false;

    for skill in eligible {
        let single_line_desc = skill
            .description
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let entry = format!(
            "- name: {}\n  description: {}\n  location: {}\n",
            skill.name, single_line_desc, skill.file_path
        );
        if out.len() + entry.len() + footer.len() > MAX_CATALOG_CHARS {
            break;
        }
        out.push_str(&entry);
        added_any = true;
    }

    if !added_any {
        return String::new();
    }

    out.push_str(footer);
    out
}

pub fn parse_slash_invocation(content: &str) -> Option<(&str, &str)> {
    let trimmed = content.trim();
    let rest = trimmed.strip_prefix('/')?;
    if rest.is_empty() {
        return None;
    }
    match rest.find(|c: char| c.is_whitespace()) {
        Some(idx) => {
            let cmd = &rest[..idx];
            if cmd.is_empty() {
                None
            } else {
                Some((cmd, rest[idx..].trim()))
            }
        }
        None => Some((rest, "")),
    }
}

pub fn format_activated_skill_prompt(skill: &AgentSkill, body: &str, args: &str) -> String {
    let user_req = if args.trim().is_empty() {
        "Run this skill."
    } else {
        args.trim()
    };
    format!(
        "<activated_skill name=\"{}\" location=\"{}\" base_dir=\"{}\">\n{}\n</activated_skill>\n\n<user_request>\n{}\n</user_request>",
        skill.name,
        skill.file_path,
        skill.base_dir,
        body.trim_end(),
        user_req
    )
}

// ---------------------------------------------------------------------------
// Remote Worker Skills Propagation (Packaging, Validation, Materialization)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PropagatedSkillFile {
    /// Relative POSIX path inside the skill directory (`SKILL.md`, `scripts/...`, `references/...`, `assets/...`).
    pub relative_path: String,
    /// Base64-encoded file contents.
    pub content_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PropagatedSkill {
    pub name: String,
    pub scope: SkillScope,
    #[serde(default)]
    pub description: String,
    pub files: Vec<PropagatedSkillFile>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackagedSkillsResult {
    pub skills: Vec<PropagatedSkill>,
    pub skipped: Vec<String>,
    pub total_bytes: usize,
}

#[derive(Debug, Clone)]
pub struct MaterializedSkills {
    pub root_dir: PathBuf,
    pub created_skill_dirs: Vec<PathBuf>,
    pub skills: Vec<AgentSkill>,
}

impl MaterializedSkills {
    /// Remove only the skill directories created during materialization (and empty parent dirs).
    pub fn cleanup(&self) {
        for dir in &self.created_skill_dirs {
            let _ = fs::remove_dir_all(dir);
        }
        // Remove `.agents/skills` and `.agents` only if empty.
        let _ = fs::remove_dir(&self.root_dir);
        if let Some(parent) = self.root_dir.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
}

/// Validate a relative file path inside a propagated skill directory.
/// Only `"SKILL.md"` and files under `"scripts/"`, `"references/"`, or `"assets/"` are permitted.
pub fn validate_propagated_relative_path(relative_path: &str) -> Result<Vec<&str>, String> {
    if relative_path.is_empty() || relative_path.trim() != relative_path {
        return Err("Propagated skill file path cannot be empty or have leading/trailing whitespace".to_string());
    }
    if relative_path.contains('\0') {
        return Err("Propagated skill file path contains NUL byte".to_string());
    }
    if relative_path.contains('\\') {
        return Err(format!(
            "Propagated skill file path '{}' must use POSIX '/' separators",
            relative_path
        ));
    }
    if relative_path.starts_with('/') || relative_path.contains(':') {
        return Err(format!(
            "Propagated skill file path '{}' must be a safe relative path",
            relative_path
        ));
    }

    let segments: Vec<&str> = relative_path.split('/').collect();
    if segments.len() > MAX_PROPAGATED_PATH_DEPTH {
        return Err(format!(
            "Propagated skill file path '{}' exceeds maximum depth of {}",
            relative_path, MAX_PROPAGATED_PATH_DEPTH
        ));
    }
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." {
            return Err(format!(
                "Propagated skill file path '{}' contains invalid path traversal segment",
                relative_path
            ));
        }
    }

    if segments.len() == 1 {
        if segments[0] != "SKILL.md" {
            return Err(format!(
                "Only 'SKILL.md' is permitted at the skill root (got '{}')",
                relative_path
            ));
        }
        return Ok(segments);
    }

    if !matches!(segments[0], "scripts" | "references" | "assets") {
        return Err(format!(
            "Propagated skill resource '{}' must reside under scripts/, references/, or assets/",
            relative_path
        ));
    }

    Ok(segments)
}

/// Validate a batch of propagated skills and decode all file contents in memory,
/// enforcing strict count, byte-size, name, and path-traversal limits.
pub fn validate_and_decode_propagated_skills(
    skills: &[PropagatedSkill],
) -> Result<Vec<(String, Vec<(String, Vec<u8>)>)>, String> {
    if skills.len() > MAX_PROPAGATED_SKILLS {
        return Err(format!(
            "Too many propagated skills ({} > limit {})",
            skills.len(),
            MAX_PROPAGATED_SKILLS
        ));
    }

    let mut seen_skill_names: HashSet<String> = HashSet::with_capacity(skills.len());
    let mut total_bytes: usize = 0;
    let mut decoded_all = Vec::with_capacity(skills.len());

    for skill in skills {
        validate_skill_name(&skill.name)?;
        if !seen_skill_names.insert(skill.name.clone()) {
            return Err(format!(
                "Duplicate propagated skill name '{}'",
                skill.name
            ));
        }
        if skill.files.is_empty() {
            return Err(format!(
                "Propagated skill '{}' must include at least SKILL.md",
                skill.name
            ));
        }
        if skill.files.len() > MAX_PROPAGATED_SKILL_FILES {
            return Err(format!(
                "Propagated skill '{}' exceeds max file count ({} > {})",
                skill.name,
                skill.files.len(),
                MAX_PROPAGATED_SKILL_FILES
            ));
        }

        let mut seen_paths: HashSet<String> = HashSet::with_capacity(skill.files.len());
        let mut has_skill_md = false;
        let mut decoded_files = Vec::with_capacity(skill.files.len());

        for file in &skill.files {
            validate_propagated_relative_path(&file.relative_path)?;
            if !seen_paths.insert(file.relative_path.clone()) {
                return Err(format!(
                    "Duplicate file '{}' in propagated skill '{}'",
                    file.relative_path, skill.name
                ));
            }
            if file.relative_path == "SKILL.md" {
                has_skill_md = true;
            }
            // Reject obviously oversized base64 before decoding to avoid DoS allocations.
            let max_b64_len = ((MAX_PROPAGATED_FILE_BYTES + 2) / 3) * 4 + 16;
            if file.content_base64.len() > max_b64_len {
                return Err(format!(
                    "File '{}' in skill '{}' exceeds {} byte limit",
                    file.relative_path, skill.name, MAX_PROPAGATED_FILE_BYTES
                ));
            }
            let bytes = BASE64_STANDARD
                .decode(file.content_base64.as_bytes())
                .map_err(|e| {
                    format!(
                        "Invalid base64 in skill '{}' file '{}': {}",
                        skill.name, file.relative_path, e
                    )
                })?;
            if bytes.len() > MAX_PROPAGATED_FILE_BYTES {
                return Err(format!(
                    "File '{}' in skill '{}' exceeds {} byte limit",
                    file.relative_path, skill.name, MAX_PROPAGATED_FILE_BYTES
                ));
            }
            total_bytes = total_bytes.saturating_add(bytes.len());
            if total_bytes > MAX_PROPAGATED_TOTAL_BYTES {
                return Err(format!(
                    "Propagated skills payload exceeds total {} byte limit",
                    MAX_PROPAGATED_TOTAL_BYTES
                ));
            }
            decoded_files.push((file.relative_path.clone(), bytes));
        }

        if !has_skill_md {
            return Err(format!(
                "Propagated skill '{}' is missing required SKILL.md",
                skill.name
            ));
        }

        decoded_all.push((skill.name.clone(), decoded_files));
    }

    Ok(decoded_all)
}

/// Package all enabled, non-shadowed project & global skills for remote worker dispatch,
/// enforcing strict size and path-containment limits.
pub async fn package_enabled_skills_for_dir(
    db: &Db,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<PackagedSkillsResult, String> {
    let skills = list_agent_skills_for_dir(db, project_id, working_dir, home_dir).await?;
    Ok(package_skills_list(&skills))
}

pub fn package_skills_list(skills: &[AgentSkill]) -> PackagedSkillsResult {
    let mut result = PackagedSkillsResult::default();
    let mut seen_names: HashSet<String> = HashSet::new();

    for skill in skills {
        if !skill.enabled || skill.shadowed_by.is_some() {
            continue;
        }
        if skill.warnings.iter().any(|w| w.contains("exceeds")) {
            result
                .skipped
                .push(format!("{}: SKILL.md exceeds size limit", skill.name));
            continue;
        }
        if result.skills.len() >= MAX_PROPAGATED_SKILLS {
            result
                .skipped
                .push(format!("{}: exceeded max skill count ({})", skill.name, MAX_PROPAGATED_SKILLS));
            continue;
        }
        if validate_skill_name(&skill.name).is_err() || !seen_names.insert(skill.name.clone()) {
            continue;
        }

        let skill_dir = Path::new(&skill.base_dir);
        let Ok(canonical_skill_dir) = fs::canonicalize(skill_dir) else {
            result
                .skipped
                .push(format!("{}: skill directory unreadable", skill.name));
            continue;
        };

        let mut skill_files: Vec<PropagatedSkillFile> = Vec::new();
        let mut skill_bytes: usize = 0;

        // 1. Package SKILL.md
        let skill_md_path = skill_dir.join("SKILL.md");
        if ensure_not_symlink_and_inside(&skill_md_path, &canonical_skill_dir).is_err() {
            result
                .skipped
                .push(format!("{}: SKILL.md failed symlink/containment check", skill.name));
            continue;
        }
        let Ok(skill_md_bytes) = fs::read(&skill_md_path) else {
            result
                .skipped
                .push(format!("{}: failed to read SKILL.md", skill.name));
            continue;
        };
        if skill_md_bytes.len() > MAX_PROPAGATED_FILE_BYTES {
            result
                .skipped
                .push(format!("{}: SKILL.md exceeds size limit", skill.name));
            continue;
        }
        if result.total_bytes.saturating_add(skill_md_bytes.len()) > MAX_PROPAGATED_TOTAL_BYTES {
            result
                .skipped
                .push(format!("{}: total payload size limit reached", skill.name));
            continue;
        }
        skill_bytes = skill_bytes.saturating_add(skill_md_bytes.len());
        skill_files.push(PropagatedSkillFile {
            relative_path: "SKILL.md".to_string(),
            content_base64: BASE64_STANDARD.encode(&skill_md_bytes),
        });

        // 2. Package scripts/, references/, assets/ resources within limits
        let all_resources = skill
            .resources
            .scripts
            .iter()
            .chain(skill.resources.references.iter())
            .chain(skill.resources.assets.iter());

        for rel in all_resources {
            if skill_files.len() >= MAX_PROPAGATED_SKILL_FILES {
                break;
            }
            if validate_propagated_relative_path(rel).is_err() {
                continue;
            }
            let res_path = skill_dir.join(rel);
            let Ok(canon_res) = fs::canonicalize(&res_path) else {
                continue;
            };
            if !canon_res.starts_with(&canonical_skill_dir) {
                continue;
            }
            let Ok(meta) = fs::metadata(&canon_res) else {
                continue;
            };
            if !meta.is_file() || meta.len() as usize > MAX_PROPAGATED_FILE_BYTES {
                continue;
            }
            if result
                .total_bytes
                .saturating_add(skill_bytes)
                .saturating_add(meta.len() as usize)
                > MAX_PROPAGATED_TOTAL_BYTES
            {
                continue;
            }
            let Ok(bytes) = fs::read(&canon_res) else {
                continue;
            };
            if bytes.len() > MAX_PROPAGATED_FILE_BYTES
                || result
                    .total_bytes
                    .saturating_add(skill_bytes)
                    .saturating_add(bytes.len())
                    > MAX_PROPAGATED_TOTAL_BYTES
            {
                continue;
            }
            skill_bytes = skill_bytes.saturating_add(bytes.len());
            skill_files.push(PropagatedSkillFile {
                relative_path: rel.clone(),
                content_base64: BASE64_STANDARD.encode(&bytes),
            });
        }

        result.total_bytes = result.total_bytes.saturating_add(skill_bytes);
        result.skills.push(PropagatedSkill {
            name: skill.name.clone(),
            scope: skill.scope,
            description: skill.description.clone(),
            files: skill_files,
        });
    }

    result
}

/// Safely materialize validated propagated skills into `<target_working_dir>/.agents/skills/<name>/`.
/// Never overwrites an already-existing skill directory in the target workspace, and verifies
/// every path stays strictly inside the canonicalized skills root without following symlinks.
pub fn materialize_propagated_skills(
    target_working_dir: &Path,
    skills: &[PropagatedSkill],
) -> Result<MaterializedSkills, String> {
    let decoded = validate_and_decode_propagated_skills(skills)?;
    let root_dir = target_working_dir.join(".agents").join("skills");
    if decoded.is_empty() {
        return Ok(MaterializedSkills {
            root_dir,
            created_skill_dirs: Vec::new(),
            skills: Vec::new(),
        });
    }

    if !target_working_dir.is_dir() {
        return Err(format!(
            "Target working directory does not exist: {}",
            target_working_dir.display()
        ));
    }

    let agents_dir = target_working_dir.join(".agents");
    if let Ok(meta) = fs::symlink_metadata(&agents_dir) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to materialize skills through .agents symlink".to_string());
        }
    }
    if let Ok(meta) = fs::symlink_metadata(&root_dir) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to materialize skills through .agents/skills symlink".to_string());
        }
    }

    fs::create_dir_all(&root_dir)
        .map_err(|e| format!("Failed to create skills root '{}': {}", root_dir.display(), e))?;
    let canonical_working_dir = fs::canonicalize(target_working_dir)
        .map_err(|e| format!("Failed to canonicalize working dir: {}", e))?;
    let canonical_root = fs::canonicalize(&root_dir)
        .map_err(|e| format!("Failed to canonicalize skills root: {}", e))?;
    if !canonical_root.starts_with(&canonical_working_dir) {
        return Err("Skills root escapes target working directory".to_string());
    }

    let mut created_skill_dirs = Vec::new();
    let mut materialized_agent_skills = Vec::new();

    for (skill_name, files) in decoded {
        let skill_dir = root_dir.join(&skill_name);
        if skill_dir.exists() || fs::symlink_metadata(&skill_dir).is_ok() {
            // Preserve existing skill directory in the repository/workspace; still include if valid.
            continue;
        }

        fs::create_dir_all(&skill_dir)
            .map_err(|e| format!("Failed to create skill dir '{}': {}", skill_dir.display(), e))?;
        if let Err(e) = ensure_not_symlink_and_inside(&skill_dir, &canonical_root) {
            let _ = fs::remove_dir_all(&skill_dir);
            return Err(e);
        }
        let canonical_skill_dir = fs::canonicalize(&skill_dir)
            .map_err(|e| format!("Failed to canonicalize skill dir: {}", e))?;

        for (rel_path, bytes) in files {
            let mut dest = skill_dir.clone();
            for seg in rel_path.split('/') {
                dest.push(seg);
            }
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!("Failed to create parent dir '{}': {}", parent.display(), e)
                })?;
                ensure_not_symlink_and_inside(parent, &canonical_skill_dir)?;
            }
            if let Ok(meta) = fs::symlink_metadata(&dest) {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing to write propagated skill file through symlink: {}",
                        dest.display()
                    ));
                }
            }
            fs::write(&dest, &bytes)
                .map_err(|e| format!("Failed to write '{}': {}", dest.display(), e))?;
        }

        created_skill_dirs.push(skill_dir.clone());

        let skill_md_path = skill_dir.join("SKILL.md");
        if let Ok(raw) = fs::read_to_string(&skill_md_path) {
            let parsed = parse_skill_md(&raw, &skill_name);
            let resources = discover_resources(&skill_dir);
            materialized_agent_skills.push(AgentSkill {
                skill_key: make_skill_key(SkillScope::Project, SkillSource::Agents, &skill_name),
                name: parsed.name,
                description: parsed.description,
                scope: SkillScope::Project,
                source: SkillSource::Agents,
                is_writable: true,
                enabled: true,
                shadowed_by: None,
                file_path: skill_md_path.to_string_lossy().to_string(),
                base_dir: skill_dir.to_string_lossy().to_string(),
                license: parsed.license,
                compatibility: parsed.compatibility,
                allowed_tools: parsed.allowed_tools,
                paths: parsed.paths,
                metadata: parsed.metadata,
                disable_model_invocation: parsed.disable_model_invocation,
                resources,
                warnings: parsed.warnings,
                body: None,
            });
        }
    }

    Ok(MaterializedSkills {
        root_dir,
        created_skill_dirs,
        skills: materialized_agent_skills,
    })
}
