use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use sqlx::query_as;

use crate::db::Db;
use crate::skills::resolve_home_dir;

use super::blueprints::BUILTIN_BLUEPRINTS;
use super::parser::detect_workflow_format;
use super::schema::{
    validate_workflow_slug, WorkflowBindingPolicy, WorkflowDefinition,
    WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowMode, WorkflowRecord, WorkflowSourceKind,
    WorkflowSummary, WorkflowValidationDiagnostic, MAX_WORKFLOW_FILE_BYTES,
};
use super::validator::validate_workflow;

#[derive(Debug, Clone, sqlx::FromRow)]
pub(crate) struct WorkflowDbRow {
    pub id: String,
    pub slug: String,
    pub project_id: Option<String>,
    pub name: String,
    pub description: String,
    pub category: String,
    pub version: i64,
    pub mode: String,
    pub definition_yaml: String,
    #[allow(dead_code)]
    pub source_kind: String,
    #[allow(dead_code)]
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub fn make_repo_workflow_id(slug: &str) -> String {
    format!("repo:{}", slug)
}

/// Project-qualified repo workflow id used by all-projects listings so two projects can
/// expose the same file stem without colliding.
pub fn make_scoped_repo_workflow_id(project_id: &str, slug: &str) -> String {
    format!("repo:{}:{}", project_id, slug)
}

/// Parses a repo workflow id into `(project_id, key)`:
/// - `repo:<slug>` -> `(None, "<slug>")`
/// - `repo:<project_id>:<slug>` -> `(Some("<project_id>"), "<slug>")`
///
/// `key` may carry `.yaml`/`.yml`/`.md` for duplicate-extension ids.
pub fn parse_repo_workflow_id(workflow_id: &str) -> Option<(Option<&str>, &str)> {
    let rest = workflow_id.trim().strip_prefix("repo:")?;
    if rest.is_empty() {
        return None;
    }
    match rest.split_once(':') {
        Some((project_id, slug)) => {
            let project_id = project_id.trim();
            let slug = slug.trim();
            if project_id.is_empty() || slug.is_empty() {
                None
            } else {
                Some((Some(project_id), slug))
            }
        }
        None => Some((None, rest)),
    }
}

pub fn make_workspace_db_workflow_id(db_id: &str) -> String {
    format!("workspace:{}", db_id)
}

pub fn make_workspace_file_workflow_id(slug: &str) -> String {
    format!("workspace-file:{}", slug)
}

pub fn make_builtin_workflow_id(slug: &str) -> String {
    format!("builtin:{}", slug)
}

fn extension_priority(ext: &str) -> u8 {
    match ext.to_ascii_lowercase().as_str() {
        "yaml" => 0,
        "yml" => 1,
        "md" => 2,
        _ => 3,
    }
}

fn resolve_safe_workflows_dir(base_dir: &Path) -> Option<PathBuf> {
    if !base_dir.is_dir() {
        return None;
    }
    let canonical_base = fs::canonicalize(base_dir).ok()?;

    let helix_dir = base_dir.join(".helix");
    let helix_meta = fs::symlink_metadata(&helix_dir).ok()?;
    if helix_meta.file_type().is_symlink() || !helix_meta.is_dir() {
        return None;
    }
    let canonical_helix = fs::canonicalize(&helix_dir).ok()?;
    if !canonical_helix.starts_with(&canonical_base) {
        return None;
    }

    let workflows_dir = helix_dir.join("workflows");
    let wf_meta = fs::symlink_metadata(&workflows_dir).ok()?;
    if wf_meta.file_type().is_symlink() || !wf_meta.is_dir() {
        return None;
    }
    let canonical_wf = fs::canonicalize(&workflows_dir).ok()?;
    if !canonical_wf.starts_with(&canonical_base) {
        return None;
    }

    Some(workflows_dir)
}

fn scan_workflow_dir(dir: &Path) -> Vec<(String, String, PathBuf, u64)> {
    let Ok(dir_meta) = fs::symlink_metadata(dir) else {
        return Vec::new();
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Vec::new();
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let Ok(canonical_dir) = fs::canonicalize(dir) else {
        return Vec::new();
    };
    let mut entries: Vec<(String, String, PathBuf, u64)> = Vec::new();

    for entry in read_dir.filter_map(|e| e.ok()) {
        let path = entry.path();
        let Ok(sym_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if sym_meta.file_type().is_symlink() {
            let Ok(canon) = fs::canonicalize(&path) else {
                continue;
            };
            if !canon.starts_with(&canonical_dir) {
                continue;
            }
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !matches!(ext.to_ascii_lowercase().as_str(), "yaml" | "yml" | "md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if validate_workflow_slug(stem).is_err() {
            continue;
        }
        entries.push((
            stem.to_string(),
            ext.to_ascii_lowercase(),
            path,
            meta.len(),
        ));
    }

    entries.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| extension_priority(&a.1).cmp(&extension_priority(&b.1)))
    });
    entries
}

/// Returns relative POSIX paths under `.helix/workflows/...` that have uncommitted git changes
/// (staged, unstaged, or untracked). Gracefully returns empty if not a git repo or git fails.
pub fn detect_dirty_repo_workflow_paths(working_dir: &Path) -> HashSet<String> {
    let mut dirty = HashSet::new();
    let Some(dir_str) = working_dir.to_str() else {
        return dirty;
    };
    let output = crate::worktree::git_cmd(dir_str)
        .args(["status", "--porcelain", "-uall", "--", ".helix/workflows"])
        .output();
    let Ok(out) = output else {
        return dirty;
    };
    if !out.status.success() {
        return dirty;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        if line.len() < 4 {
            continue;
        }
        let raw_path = line[3..].trim();
        // Handle rename lines: `old -> new`
        let target = raw_path
            .rsplit_once(" -> ")
            .map(|(_, new_p)| new_p)
            .unwrap_or(raw_path)
            .trim_matches('"')
            .replace('\\', "/");
        if !target.is_empty() {
            dirty.insert(target);
        }
    }
    dirty
}

fn build_record_from_raw(
    workflow_id: String,
    fallback_slug: String,
    raw_content: String,
    format: WorkflowFormat,
    source_kind: WorkflowSourceKind,
    is_read_only: bool,
    project_id: Option<String>,
    file_path: Option<String>,
    relative_path: Option<String>,
    has_uncommitted_changes: bool,
    updated_at: Option<DateTime<Utc>>,
    shadowed_by: Option<String>,
) -> WorkflowRecord {
    let validation = validate_workflow(&raw_content, Some(format));
    let definition = validation.definition;
    let valid = validation.valid;
    let diagnostics = validation.diagnostics;

    let summary = build_summary_from_parts(
        workflow_id,
        fallback_slug,
        definition.as_ref(),
        valid,
        diagnostics,
        format,
        source_kind,
        is_read_only,
        project_id,
        file_path,
        relative_path,
        has_uncommitted_changes,
        updated_at,
        shadowed_by,
    );

    WorkflowRecord {
        summary,
        raw_content,
        definition,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_summary_from_parts(
    workflow_id: String,
    fallback_slug: String,
    definition: Option<&WorkflowDefinition>,
    valid: bool,
    diagnostics: Vec<WorkflowValidationDiagnostic>,
    format: WorkflowFormat,
    source_kind: WorkflowSourceKind,
    is_read_only: bool,
    project_id: Option<String>,
    file_path: Option<String>,
    relative_path: Option<String>,
    has_uncommitted_changes: bool,
    updated_at: Option<DateTime<Utc>>,
    shadowed_by: Option<String>,
) -> WorkflowSummary {
    if let Some(def) = definition {
        let counts = def.compute_counts();
        let stages = def.stage_previews();
        let slug = if validate_workflow_slug(&def.id).is_ok() {
            def.id.clone()
        } else {
            fallback_slug
        };
        WorkflowSummary {
            workflow_id,
            slug,
            name: def.name.clone(),
            description: def.description.clone(),
            category: def.category.clone(),
            version: def.version,
            mode: def.mode,
            binding_policy: def.binding_policy,
            source_kind,
            format,
            is_read_only,
            project_id,
            file_path,
            relative_path,
            shadowed_by,
            has_uncommitted_changes,
            stage_count: counts.stage_count,
            step_count: counts.step_count,
            agent_count: counts.agent_count,
            check_count: counts.check_count,
            gate_count: counts.gate_count,
            loop_count: counts.loop_count,
            valid,
            diagnostics,
            inputs: def.inputs.clone(),
            team: def.team.clone(),
            stages,
            updated_at,
        }
    } else {
        WorkflowSummary {
            workflow_id,
            slug: fallback_slug.clone(),
            name: fallback_slug,
            description: String::new(),
            category: "general".to_string(),
            version: 1,
            mode: WorkflowMode::Strict,
            binding_policy: WorkflowBindingPolicy::Strict,
            source_kind,
            format,
            is_read_only,
            project_id,
            file_path,
            relative_path,
            shadowed_by,
            has_uncommitted_changes,
            stage_count: 0,
            step_count: 0,
            agent_count: 0,
            check_count: 0,
            gate_count: 0,
            loop_count: 0,
            valid: false,
            diagnostics,
            inputs: BTreeMap::new(),
            team: None,
            stages: Vec::new(),
            updated_at,
        }
    }
}

fn oversized_file_record(
    workflow_id: String,
    slug: String,
    format: WorkflowFormat,
    source_kind: WorkflowSourceKind,
    project_id: Option<String>,
    file_path: String,
    relative_path: Option<String>,
    has_uncommitted_changes: bool,
    shadowed_by: Option<String>,
) -> WorkflowRecord {
    let diag = WorkflowValidationDiagnostic {
        path: String::new(),
        line: Some(1),
        severity: WorkflowDiagnosticSeverity::Error,
        code: "FILE_TOO_LARGE".to_string(),
        message: format!(
            "Workflow file exceeds {} byte limit",
            MAX_WORKFLOW_FILE_BYTES
        ),
    };
    WorkflowRecord {
        summary: build_summary_from_parts(
            workflow_id,
            slug,
            None,
            false,
            vec![diag],
            format,
            source_kind,
            false,
            project_id,
            Some(file_path),
            relative_path,
            has_uncommitted_changes,
            None,
            shadowed_by,
        ),
        raw_content: String::new(),
        definition: None,
    }
}

fn file_updated_at(path: &Path) -> Option<DateTime<Utc>> {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(DateTime::<Utc>::from)
}

fn discover_repo_records(
    working_dir: &Path,
    project_id: Option<&str>,
    scoped_id_project_id: Option<&str>,
) -> Vec<WorkflowRecord> {
    let Some(repo_dir) = resolve_safe_workflows_dir(working_dir) else {
        return Vec::new();
    };
    let files = scan_workflow_dir(&repo_dir);
    let dirty_paths = if files.is_empty() {
        HashSet::new()
    } else {
        detect_dirty_repo_workflow_paths(working_dir)
    };
    let make_id = |stem: &str| match scoped_id_project_id {
        Some(scoped) => make_scoped_repo_workflow_id(scoped, stem),
        None => make_repo_workflow_id(stem),
    };
    let mut records: Vec<WorkflowRecord> = Vec::new();
    let mut seen_slugs: HashMap<String, String> = HashMap::new();
    let mut seen_repo_ids: HashSet<String> = HashSet::new();

    for (stem, ext, path, byte_len) in files {
        let format = detect_workflow_format("", Some(&path));
        let rel_path = format!(".helix/workflows/{}.{}", stem, ext);
        let is_dirty = dirty_paths.contains(&rel_path);
        let file_path_str = path.to_string_lossy().to_string();
        let updated_at = file_updated_at(&path);

        let base_id = make_id(&stem);
        let workflow_id = if seen_repo_ids.insert(base_id.clone()) {
            base_id
        } else {
            format!("{}.{}", base_id, ext)
        };

        if byte_len > MAX_WORKFLOW_FILE_BYTES {
            let shadowed_by = if let Some(winner) = seen_slugs.get(&stem) {
                Some(winner.clone())
            } else {
                seen_slugs.insert(stem.clone(), workflow_id.clone());
                None
            };
            records.push(oversized_file_record(
                workflow_id,
                stem,
                format,
                WorkflowSourceKind::Repo,
                project_id.map(str::to_string),
                file_path_str,
                Some(rel_path),
                is_dirty,
                shadowed_by,
            ));
            continue;
        }

        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };

        let mut rec = build_record_from_raw(
            workflow_id.clone(),
            stem,
            raw,
            format,
            WorkflowSourceKind::Repo,
            false,
            project_id.map(str::to_string),
            Some(file_path_str),
            Some(rel_path),
            is_dirty,
            updated_at,
            None,
        );
        let effective_slug = rec.summary.slug.clone();
        if let Some(winner) = seen_slugs.get(&effective_slug) {
            rec.summary.shadowed_by = Some(winner.clone());
        } else {
            seen_slugs.insert(effective_slug, workflow_id);
        }
        records.push(rec);
    }

    records
}

fn register_repo_slug_winners(
    repo_records: &[WorkflowRecord],
    seen_slugs: &mut HashMap<String, String>,
) {
    for rec in repo_records {
        if rec.summary.shadowed_by.is_none() {
            seen_slugs
                .entry(rec.summary.slug.clone())
                .or_insert_with(|| rec.summary.workflow_id.clone());
        }
    }
}

fn build_workspace_record_from_row(
    row: WorkflowDbRow,
    shadowed_by: Option<String>,
) -> WorkflowRecord {
    let workflow_id = make_workspace_db_workflow_id(&row.id);
    let format = detect_workflow_format(&row.definition_yaml, None);
    let mut rec = build_record_from_raw(
        workflow_id,
        row.slug.clone(),
        row.definition_yaml,
        format,
        WorkflowSourceKind::Workspace,
        false,
        row.project_id,
        None,
        None,
        false,
        Some(row.updated_at),
        shadowed_by,
    );
    // Preserve stored metadata fallbacks if definition failed to parse
    if rec.definition.is_none() {
        rec.summary.name = row.name;
        rec.summary.description = row.description;
        rec.summary.category = row.category;
        rec.summary.version = row.version;
        rec.summary.mode = if row.mode == "guided" {
            WorkflowMode::Guided
        } else {
            WorkflowMode::Strict
        };
    }
    rec
}

fn discover_home_records(
    home_dir: Option<&Path>,
    seen_slugs: &mut HashMap<String, String>,
) -> Vec<WorkflowRecord> {
    let mut records: Vec<WorkflowRecord> = Vec::new();
    let mut seen_home_ids: HashSet<String> = HashSet::new();
    let resolved_home = home_dir.map(PathBuf::from).or_else(resolve_home_dir);
    let Some(home) = resolved_home else {
        return records;
    };
    let Some(home_wf_dir) = resolve_safe_workflows_dir(&home) else {
        return records;
    };
    for (stem, ext, path, byte_len) in scan_workflow_dir(&home_wf_dir) {
        let format = detect_workflow_format("", Some(&path));
        let file_path_str = path.to_string_lossy().to_string();
        let rel_path = format!("~/.helix/workflows/{}.{}", stem, ext);
        let updated_at = file_updated_at(&path);

        if byte_len > MAX_WORKFLOW_FILE_BYTES {
            let base_id = make_workspace_file_workflow_id(&stem);
            let workflow_id = if seen_home_ids.insert(base_id.clone()) {
                base_id
            } else {
                format!("workspace-file:{}.{}", stem, ext)
            };
            let shadowed_by = if let Some(winner) = seen_slugs.get(&stem) {
                Some(winner.clone())
            } else {
                seen_slugs.insert(stem.clone(), workflow_id.clone());
                None
            };
            records.push(oversized_file_record(
                workflow_id,
                stem,
                format,
                WorkflowSourceKind::Workspace,
                None,
                file_path_str,
                Some(rel_path),
                false,
                shadowed_by,
            ));
            continue;
        }

        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };

        let base_id = make_workspace_file_workflow_id(&stem);
        let workflow_id = if seen_home_ids.insert(base_id.clone()) {
            base_id
        } else {
            format!("workspace-file:{}.{}", stem, ext)
        };

        let mut rec = build_record_from_raw(
            workflow_id.clone(),
            stem,
            raw,
            format,
            WorkflowSourceKind::Workspace,
            false,
            None,
            Some(file_path_str),
            Some(rel_path),
            false,
            updated_at,
            None,
        );
        let effective_slug = rec.summary.slug.clone();
        if let Some(winner) = seen_slugs.get(&effective_slug) {
            rec.summary.shadowed_by = Some(winner.clone());
        } else {
            seen_slugs.insert(effective_slug, workflow_id);
        }
        records.push(rec);
    }
    records
}

fn discover_builtin_records(seen_slugs: &mut HashMap<String, String>) -> Vec<WorkflowRecord> {
    let mut records = Vec::with_capacity(BUILTIN_BLUEPRINTS.len());
    for bp in BUILTIN_BLUEPRINTS {
        let workflow_id = make_builtin_workflow_id(bp.slug);
        let shadowed_by = if let Some(winner) = seen_slugs.get(bp.slug) {
            Some(winner.clone())
        } else {
            seen_slugs.insert(bp.slug.to_string(), workflow_id.clone());
            None
        };

        records.push(build_record_from_raw(
            workflow_id,
            bp.slug.to_string(),
            bp.raw_yaml.to_string(),
            WorkflowFormat::Yaml,
            WorkflowSourceKind::Builtin,
            true,
            None,
            None,
            None,
            false,
            None,
            shadowed_by,
        ));
    }
    records
}

/// Discovers all workflows in strict precedence order:
/// 1. Repo: `<working_dir>/.helix/workflows/*.{yaml,yml,md}`
/// 2. Workspace SQLite (project-scoped -> global)
/// 3. Workspace home files: `<home_dir>/.helix/workflows/*.{yaml,yml,md}`
/// 4. Built-in Blueprints (read-only)
///
/// Lower-precedence entries sharing a `slug` with a higher-precedence workflow remain in the
/// returned list with `shadowed_by = Some(<winning_workflow_id>)`, matching `skills.rs`.
pub async fn discover_workflows(
    db: &Db,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<Vec<WorkflowRecord>, String> {
    let mut records: Vec<WorkflowRecord> = Vec::new();
    let mut seen_slugs: HashMap<String, String> = HashMap::new();

    // 1. Repo workflows: <working_dir>/.helix/workflows/*.{yaml,yml,md}
    if let Some(wd) = working_dir {
        let repo_records = discover_repo_records(wd, project_id, None);
        register_repo_slug_winners(&repo_records, &mut seen_slugs);
        records.extend(repo_records);
    }

    // 2. Workspace SQLite workflows: project-scoped first, then global
    let db_rows: Vec<WorkflowDbRow> = if let Some(pid) = project_id.filter(|s| !s.trim().is_empty())
    {
        query_as::<_, WorkflowDbRow>(
            "SELECT * FROM workflows
             WHERE project_id = ? OR project_id IS NULL
             ORDER BY CASE WHEN project_id IS NOT NULL THEN 0 ELSE 1 END ASC, slug ASC, updated_at DESC",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    } else {
        query_as::<_, WorkflowDbRow>(
            "SELECT * FROM workflows
             WHERE project_id IS NULL
             ORDER BY slug ASC, updated_at DESC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?
    };

    for row in db_rows {
        let workflow_id = make_workspace_db_workflow_id(&row.id);
        let shadowed_by = if let Some(winner) = seen_slugs.get(&row.slug) {
            Some(winner.clone())
        } else {
            seen_slugs.insert(row.slug.clone(), workflow_id);
            None
        };
        records.push(build_workspace_record_from_row(row, shadowed_by));
    }

    // 3. Optional user-home workflows: ~/.helix/workflows/*.{yaml,yml,md}
    records.extend(discover_home_records(home_dir, &mut seen_slugs));

    // 4. Built-in Blueprints (lowest precedence, read-only)
    records.extend(discover_builtin_records(&mut seen_slugs));

    Ok(records)
}

/// All-projects discovery for the library "All" scope:
/// 1. Repo workflows from every non-archived project with a non-empty `working_dir`, using
///    project-qualified ids (`repo:<project_id>:<slug>`). Shadowing is computed within each
///    project only, so different projects never shadow each other.
/// 2. Workspace SQLite workflows: global rows plus rows of eligible non-archived projects
///    (non-empty `working_dir`), once each.
/// 3. Home file workflows once.
/// 4. Built-in blueprints once.
///
/// Cross-layer shadowing still applies (workspace/home/builtin records whose slug matches a
/// repo workflow point at the deterministic first repo card), while repo cards themselves
/// stay distinct across projects.
pub async fn discover_all_workflows(
    db: &Db,
    home_dir: Option<&Path>,
) -> Result<Vec<WorkflowRecord>, String> {
    let mut records: Vec<WorkflowRecord> = Vec::new();
    let mut seen_slugs: HashMap<String, String> = HashMap::new();

    let projects: Vec<(String, String)> = query_as(
        "SELECT id, working_dir FROM projects
         WHERE lifecycle_status != 'archived' AND TRIM(working_dir) != ''
         ORDER BY id ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    for (project_id, working_dir) in projects {
        let wd = working_dir.trim();
        if wd.is_empty() {
            continue;
        }
        let repo_records =
            discover_repo_records(Path::new(wd), Some(project_id.as_str()), Some(project_id.as_str()));
        register_repo_slug_winners(&repo_records, &mut seen_slugs);
        records.extend(repo_records);
    }

    let db_rows: Vec<WorkflowDbRow> = query_as(
        "SELECT * FROM workflows
         WHERE project_id IS NULL
            OR project_id IN (
                SELECT id FROM projects
                WHERE lifecycle_status != 'archived' AND TRIM(working_dir) != ''
            )
         ORDER BY slug ASC,
                  CASE WHEN project_id IS NOT NULL THEN 0 ELSE 1 END ASC,
                  updated_at DESC,
                  id ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut seen_row_ids: HashSet<String> = HashSet::new();
    for row in db_rows {
        if !seen_row_ids.insert(row.id.clone()) {
            continue;
        }
        let workflow_id = make_workspace_db_workflow_id(&row.id);
        let shadowed_by = if let Some(winner) = seen_slugs.get(&row.slug) {
            Some(winner.clone())
        } else {
            seen_slugs.insert(row.slug.clone(), workflow_id);
            None
        };
        records.push(build_workspace_record_from_row(row, shadowed_by));
    }

    records.extend(discover_home_records(home_dir, &mut seen_slugs));
    records.extend(discover_builtin_records(&mut seen_slugs));

    Ok(records)
}
