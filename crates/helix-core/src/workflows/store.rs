use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::db::Db;
use crate::models::Project;
use crate::skills::resolve_home_dir;

use super::discovery::{
    discover_all_workflows, discover_workflows, make_repo_workflow_id,
    make_workspace_db_workflow_id, parse_repo_workflow_id, WorkflowDbRow,
};
use super::parser::{
    detect_workflow_format, normalize_line_endings, parse_workflow, rewrite_workflow_id,
};
use super::schema::{
    validate_workflow_slug, ForkWorkflowInput, SaveWorkflowInput, WorkflowDefinition,
    WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowRecord, WorkflowSourceKind, WorkflowStepKind,
    WorkflowSummary, WorkflowTargetScope, WorkflowValidationResult, MAX_WORKFLOW_FILE_BYTES,
    MAX_WORKFLOW_SLUG_LEN,
};
use super::validator::validate_definition_with_db_scoped;
use super::validator::validate_workflow as run_validate_workflow;
use super::validator::validate_workflow_with_db;
use super::validator::validate_workflow_with_db_scoped;

/// Pure/static workflow validation (no database context). Used by discovery, generation,
/// and callers that do not have a DB handle.
pub fn validate_workflow(
    raw_content: &str,
    format: Option<WorkflowFormat>,
) -> WorkflowValidationResult {
    run_validate_workflow(raw_content, format)
}

/// DB-aware validation: static checks plus agent-reference resolution and persisted
/// catalog model validation. `project_id` supplies runtime project default agent context.
pub async fn validate_workflow_with_context(
    db: &Db,
    raw_content: &str,
    format: Option<WorkflowFormat>,
    project_id: Option<&str>,
) -> WorkflowValidationResult {
    validate_workflow_with_db(db, raw_content, format, project_id).await
}


async fn resolve_project_working_dir(
    db: &Db,
    project_id: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let project: Project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(pid)
        .fetch_one(db)
        .await
        .map_err(|e| format!("Project '{}' not found: {}", pid, e))?;
    let wd = project.working_dir.trim();
    if wd.is_empty() {
        Ok(None)
    } else {
        Ok(Some(PathBuf::from(wd)))
    }
}

pub async fn list_workflows(
    db: &Db,
    project_id: Option<&str>,
) -> Result<Vec<WorkflowSummary>, String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let working_dir = resolve_project_working_dir(db, pid).await?;
    list_workflows_with_dirs(db, pid, working_dir.as_deref(), None).await
}

/// Resolves the listing scope used by the library and composer pickers.
///
/// - `all_projects == false`: exact legacy behavior (`list_workflows`).
/// - `all_projects == true`: All-projects discovery (repo workflows from every non-archived
///   project with a non-empty working directory plus workspace, home, and builtin
///   workflows). Passing a non-empty `project_id` with `all_projects` is rejected.
pub async fn list_workflows_with_scope(
    db: &Db,
    project_id: Option<&str>,
    all_projects: bool,
) -> Result<Vec<WorkflowSummary>, String> {
    if !all_projects {
        return list_workflows(db, project_id).await;
    }
    if project_id.map(str::trim).is_some_and(|s| !s.is_empty()) {
        return Err("projectId cannot be combined with allProjects".to_string());
    }
    list_all_workflows(db).await
}

/// All-projects listing using the default home directory.
pub async fn list_all_workflows(db: &Db) -> Result<Vec<WorkflowSummary>, String> {
    list_all_workflows_with_dirs(db, None).await
}

/// All-projects listing with an injected home directory (tests). Repo workflows from each
/// eligible project are refreshed with that project's own DB-aware repo-scope validation.
pub async fn list_all_workflows_with_dirs(
    db: &Db,
    home_dir: Option<&Path>,
) -> Result<Vec<WorkflowSummary>, String> {
    let mut records = discover_all_workflows(db, home_dir).await?;
    refresh_repo_db_validation(db, &mut records, |rec| rec.summary.project_id.clone()).await;
    Ok(records.into_iter().map(|r| r.summary).collect())
}

pub async fn list_workflows_with_dirs(
    db: &Db,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<Vec<WorkflowSummary>, String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let mut records = discover_workflows(db, project_id, working_dir, home_dir).await?;
    let scoped_pid = pid.map(str::to_string);
    refresh_repo_db_validation(db, &mut records, |_| scoped_pid.clone()).await;
    Ok(records.into_iter().map(|r| r.summary).collect())
}

/// Repo workflows are shared across machines: refresh their validity with DB-aware,
/// repo-scope validation so UUID-bearing/preset-dependent workflows are not listed as
/// valid with a misleading green status. Preserve discovery diagnostics for records
/// that are already statically invalid or declare no binding/target dependency, and
/// keep the source line map so DB diagnostics retain their `L{line}` location.
///
/// `project_id_for` supplies the validation project scope per repo record; all-projects
/// listings pass each record's own project so pins from one project never validate
/// against another project's presets or default agent.
async fn refresh_repo_db_validation<F>(
    db: &Db,
    records: &mut [WorkflowRecord],
    project_id_for: F,
) where
    F: Fn(&WorkflowRecord) -> Option<String>,
{
    for rec in records {
        if rec.summary.source_kind != WorkflowSourceKind::Repo {
            continue;
        }
        let Some(def) = rec.definition.as_ref() else {
            continue;
        };
        let statically_invalid = rec
            .summary
            .diagnostics
            .iter()
            .any(|d| d.severity == WorkflowDiagnosticSeverity::Error);
        if statically_invalid || !definition_has_binding_or_target_declarations(def) {
            continue;
        }
        let scoped_pid = project_id_for(rec);
        let line_map = parse_workflow(&rec.raw_content, Some(rec.summary.format))
            .map(|parsed| parsed.line_map)
            .unwrap_or_default();
        let diagnostics = validate_definition_with_db_scoped(
            db,
            def,
            &line_map,
            scoped_pid.as_deref(),
            Some(WorkflowTargetScope::Repo),
            Some(WorkflowSourceKind::Repo),
        )
        .await;
        let valid = !diagnostics
            .iter()
            .any(|d| d.severity == WorkflowDiagnosticSeverity::Error);
        rec.summary.diagnostics = diagnostics;
        rec.summary.valid = valid;
    }
}

/// Cheap structural check used by repo-scope listing to skip redundant DB-aware
/// resolution for workflows that declare no agent/model/team-preset/target-node
/// bindings (their discovery/static diagnostics are already complete).
fn definition_has_binding_or_target_declarations(def: &WorkflowDefinition) -> bool {
    fn non_empty(raw: Option<&str>) -> bool {
        raw.map(str::trim).is_some_and(|s| !s.is_empty())
    }
    if def.team.as_ref().is_some_and(|team| {
        non_empty(team.preset.as_deref())
            || non_empty(team.default_agent_connection_id.as_deref())
            || non_empty(team.default_agent_kind.as_deref())
            || non_empty(team.default_agent_name.as_deref())
            || non_empty(team.default_model.as_deref())
            || !team.default_config_options.is_empty()
    }) {
        return true;
    }
    if !def.roles.is_empty() {
        return true;
    }
    for stage in &def.stages {
        for step in &stage.steps {
            if non_empty(step.target_node_id.as_deref())
                || non_empty(step.target_node_name.as_deref())
            {
                return true;
            }
            if matches!(step.kind, WorkflowStepKind::Agent | WorkflowStepKind::Loop)
                && (non_empty(step.agent_connection_id.as_deref())
                    || non_empty(step.agent_kind.as_deref())
                    || non_empty(step.agent_name.as_deref())
                    || non_empty(step.model.as_deref())
                    || !step.config_options.is_empty())
            {
                return true;
            }
            for spec in [step.evaluator.as_ref(), step.optimizer.as_ref()]
                .into_iter()
                .flatten()
            {
                if non_empty(spec.agent_connection_id.as_deref())
                    || non_empty(spec.agent_kind.as_deref())
                    || non_empty(spec.agent_name.as_deref())
                    || non_empty(spec.model.as_deref())
                    || non_empty(spec.target_node_id.as_deref())
                    || non_empty(spec.target_node_name.as_deref())
                    || !spec.config_options.is_empty()
                {
                    return true;
                }
            }
            if let Some(check) = step.post_fix_check.as_ref() {
                if non_empty(check.target_node_id.as_deref())
                    || non_empty(check.target_node_name.as_deref())
                {
                    return true;
                }
            }
        }
    }
    false
}

pub async fn get_workflow(
    db: &Db,
    workflow_id: &str,
    project_id: Option<&str>,
) -> Result<WorkflowRecord, String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let working_dir = resolve_project_working_dir(db, pid).await?;
    get_workflow_with_dirs(db, workflow_id, pid, working_dir.as_deref(), None).await
}

pub async fn get_workflow_with_dirs(
    db: &Db,
    workflow_id: &str,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<WorkflowRecord, String> {
    let needle = workflow_id.trim();
    if needle.is_empty() {
        return Err("workflowId cannot be empty".to_string());
    }

    // Project-qualified repo ids (`repo:<project_id>:<slug>`) resolve against the embedded
    // project instead of the caller-supplied scope. A composite whose embedded project
    // differs from an explicitly provided `projectId` scope is rejected so callers can never
    // silently resolve or launch another project's same-slug workflow.
    if let Some((Some(embedded_pid), repo_key)) = parse_repo_workflow_id(needle) {
        let provided_pid = project_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(provided) = provided_pid {
            if provided != embedded_pid {
                return Err(format!(
                    "Workflow '{}' belongs to project '{}' and cannot be resolved in project '{}'",
                    needle, embedded_pid, provided
                ));
            }
        }
        let effective_dir = match resolve_project_working_dir(db, Some(embedded_pid)).await {
            Ok(dir) => dir.or_else(|| working_dir.map(Path::to_path_buf)),
            Err(err) => match working_dir {
                Some(dir) => Some(dir.to_path_buf()),
                None => return Err(err),
            },
        };
        let records = discover_workflows(
            db,
            Some(embedded_pid),
            effective_dir.as_deref(),
            home_dir,
        )
        .await?;
        if let Some(found) = find_repo_record_for_key(&records, repo_key) {
            return Ok(found);
        }
        return Err(format!("Workflow '{}' not found", needle));
    }

    let records = discover_workflows(db, project_id, working_dir, home_dir).await?;

    // 1. Exact workflow_id match (e.g. "repo:feature-ship", "workspace:<uuid>", "builtin:feature-ship")
    if let Some(found) = records.iter().find(|r| r.summary.workflow_id == needle) {
        return Ok(found.clone());
    }

    // 2. Bare DB UUID fallback (e.g. "<uuid>" -> "workspace:<uuid>")
    let workspace_prefixed = make_workspace_db_workflow_id(needle);
    if let Some(found) = records
        .iter()
        .find(|r| r.summary.workflow_id == workspace_prefixed)
    {
        return Ok(found.clone());
    }

    // 3. Bare slug resolution -> highest-precedence non-shadowed winner
    if let Some(found) = records
        .iter()
        .find(|r| r.summary.slug == needle && r.summary.shadowed_by.is_none())
    {
        return Ok(found.clone());
    }

    Err(format!("Workflow '{}' not found", needle))
}

/// Resolves a repo record from a single-project discovery result by parsed repo key:
/// legacy id (`repo:<key>`), effective slug, or source path (for duplicate-extension keys).
fn find_repo_record_for_key(records: &[WorkflowRecord], repo_key: &str) -> Option<WorkflowRecord> {
    let legacy_id = make_repo_workflow_id(repo_key);
    if let Some(found) = records.iter().find(|r| {
        r.summary.source_kind == WorkflowSourceKind::Repo && r.summary.workflow_id == legacy_id
    }) {
        return Some(found.clone());
    }
    if let Some(found) = records.iter().find(|r| {
        r.summary.source_kind == WorkflowSourceKind::Repo
            && r.summary.slug == repo_key
            && r.summary.shadowed_by.is_none()
    }) {
        return Some(found.clone());
    }
    let rel_path = format!(".helix/workflows/{}", repo_key);
    records
        .iter()
        .find(|r| {
            r.summary.source_kind == WorkflowSourceKind::Repo
                && r.summary.relative_path.as_deref() == Some(rel_path.as_str())
        })
        .cloned()
}

fn ensure_dir_inside_base(dir: &Path, canonical_base: &Path) -> Result<PathBuf, String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to operate through symlink '{}'",
                dir.display()
            ));
        }
    }
    let canon = fs::canonicalize(dir)
        .map_err(|e| format!("Failed to canonicalize '{}': {}", dir.display(), e))?;
    if !canon.starts_with(canonical_base) {
        return Err(format!(
            "Path '{}' escapes base directory '{}'",
            dir.display(),
            canonical_base.display()
        ));
    }
    Ok(canon)
}

fn ensure_file_not_symlink_and_inside(path: &Path, canonical_root: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to operate on symlink inside workflows root: {}",
                path.display()
            ));
        }
        let canon = fs::canonicalize(path)
            .map_err(|e| format!("Failed to canonicalize '{}': {}", path.display(), e))?;
        if !canon.starts_with(canonical_root) {
            return Err(format!(
                "Path '{}' escapes workflows root '{}'",
                path.display(),
                canonical_root.display()
            ));
        }
    }
    let Some(parent) = path.parent() else {
        return Err(format!("Invalid workflow file path '{}'", path.display()));
    };
    let canon_parent = fs::canonicalize(parent)
        .map_err(|e| format!("Failed to canonicalize '{}': {}", parent.display(), e))?;
    if canon_parent != canonical_root {
        return Err(format!(
            "Workflow file '{}' must reside directly inside '{}'",
            path.display(),
            canonical_root.display()
        ));
    }
    Ok(())
}

fn resolve_repo_workflows_root(
    working_dir: Option<&Path>,
    create_if_missing: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let wd = working_dir.ok_or_else(|| {
        "Project working directory is required for repo-scoped workflows".to_string()
    })?;
    if !wd.is_dir() {
        return Err(format!(
            "Project working directory does not exist: {}",
            wd.display()
        ));
    }
    let canonical_wd = fs::canonicalize(wd)
        .map_err(|e| format!("Failed to canonicalize '{}': {}", wd.display(), e))?;

    let helix_dir = wd.join(".helix");
    if fs::symlink_metadata(&helix_dir).is_ok() {
        ensure_dir_inside_base(&helix_dir, &canonical_wd)?;
    } else if create_if_missing {
        fs::create_dir_all(&helix_dir).map_err(|e| {
            format!(
                "Failed to create '.helix' directory '{}': {}",
                helix_dir.display(),
                e
            )
        })?;
        ensure_dir_inside_base(&helix_dir, &canonical_wd)?;
    }

    let workflows_dir = helix_dir.join("workflows");
    if fs::symlink_metadata(&workflows_dir).is_ok() {
        let canonical_root = ensure_dir_inside_base(&workflows_dir, &canonical_wd)?;
        Ok((workflows_dir, canonical_root))
    } else if create_if_missing {
        fs::create_dir_all(&workflows_dir).map_err(|e| {
            format!(
                "Failed to create '.helix/workflows' directory '{}': {}",
                workflows_dir.display(),
                e
            )
        })?;
        let canonical_root = ensure_dir_inside_base(&workflows_dir, &canonical_wd)?;
        Ok((workflows_dir, canonical_root))
    } else {
        Err(format!(
            "Repo workflows directory does not exist: {}",
            workflows_dir.display()
        ))
    }
}

pub async fn save_workflow(db: &Db, input: SaveWorkflowInput) -> Result<WorkflowRecord, String> {
    let pid = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let working_dir = match input.target_scope {
        WorkflowTargetScope::Repo => {
            if pid.is_none() {
                return Err("projectId is required when saving a repo workflow".to_string());
            }
            resolve_project_working_dir(db, pid).await?
        }
        WorkflowTargetScope::Workspace => resolve_project_working_dir(db, pid).await?,
    };
    save_workflow_with_dirs(db, input, working_dir.as_deref(), None).await
}

pub async fn save_workflow_with_dirs(
    db: &Db,
    input: SaveWorkflowInput,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<WorkflowRecord, String> {
    if input.raw_content.len() as u64 > MAX_WORKFLOW_FILE_BYTES {
        return Err(format!(
            "Workflow content exceeds {} byte limit",
            MAX_WORKFLOW_FILE_BYTES
        ));
    }

    // Validate explicit slug up front so path traversal attempts fail immediately.
    if let Some(ref explicit_slug) = input.slug {
        validate_workflow_slug(explicit_slug.trim())?;
    }

    let format = input
        .format
        .unwrap_or_else(|| detect_workflow_format(&input.raw_content, None));
    let pid = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let validation = validate_workflow_with_db_scoped(
        db,
        &input.raw_content,
        Some(format),
        pid,
        Some(input.target_scope),
        Some(match input.target_scope {
            WorkflowTargetScope::Repo => WorkflowSourceKind::Repo,
            WorkflowTargetScope::Workspace => WorkflowSourceKind::Workspace,
        }),
    )
    .await;
    if !validation.valid {
        let error_summary = validation
            .diagnostics
            .iter()
            .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
            .map(|d| {
                let loc = d
                    .line
                    .map(|l| format!(" (line {})", l))
                    .unwrap_or_default();
                if d.path.is_empty() {
                    format!("[{}]{}: {}", d.code, loc, d.message)
                } else {
                    format!("[{}] {}{}: {}", d.code, d.path, loc, d.message)
                }
            })
            .collect::<Vec<_>>()
            .join("; ");
        return Err(format!("Workflow validation failed: {}", error_summary));
    }

    let def = validation
        .definition
        .ok_or_else(|| "Workflow validation failed to produce a definition".to_string())?;

    let slug = input
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(def.id.trim())
        .to_string();
    validate_workflow_slug(&slug)?;

    let normalized_content = if slug != def.id.trim() {
        rewrite_workflow_id(&input.raw_content, format, &slug)
    } else {
        normalize_line_endings(&input.raw_content)
    };

    match input.target_scope {
        WorkflowTargetScope::Repo => {
            let (workflows_dir, canonical_root) = resolve_repo_workflows_root(working_dir, true)?;
            let target_file = workflows_dir.join(format!("{}.{}", slug, format.file_extension()));
            ensure_file_not_symlink_and_inside(&target_file, &canonical_root)?;

            let old_path_to_remove = match input.workflow_id.as_deref() {
                Some(existing_id) => match parse_repo_workflow_id(existing_id) {
                    Some((embedded_pid, old_key))
                        if embedded_pid
                            .map(str::trim)
                            .map_or(true, |embedded| Some(embedded) == pid) =>
                    {
                        find_existing_repo_file(&workflows_dir, &canonical_root, old_key)?
                            .filter(|p| p != &target_file)
                    }
                    _ => None,
                },
                None => None,
            };

            let mut to_write = normalized_content;
            if !to_write.ends_with('\n') {
                to_write.push('\n');
            }
            fs::write(&target_file, to_write.as_bytes()).map_err(|e| {
                format!(
                    "Failed to write workflow file '{}': {}",
                    target_file.display(),
                    e
                )
            })?;

            // Remove old file only after new file has been written cleanly.
            if let Some(old_path) = old_path_to_remove {
                let _ = fs::remove_file(&old_path);
            }

            let canonical_target =
                fs::canonicalize(&target_file).unwrap_or_else(|_| target_file.clone());
            let records = discover_workflows(db, pid, working_dir, home_dir).await?;
            if let Some(found) = records.into_iter().find(|r| {
                r.summary.source_kind == WorkflowSourceKind::Repo
                    && r.summary.file_path.as_deref().is_some_and(|fp| {
                        let p = Path::new(fp);
                        fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()) == canonical_target
                    })
            }) {
                return Ok(found);
            }

            let target_wf_id = make_repo_workflow_id(&slug);
            get_workflow_with_dirs(db, &target_wf_id, pid, working_dir, home_dir).await
        }
        WorkflowTargetScope::Workspace => {
            let now = Utc::now();
            let existing_db_id = resolve_existing_workspace_db_id(
                db,
                input.workflow_id.as_deref(),
                pid,
                &slug,
            )
            .await?;

            let db_id = if let Some(id) = existing_db_id {
                query(
                    "UPDATE workflows
                     SET slug = ?, project_id = ?, name = ?, description = ?, category = ?,
                         version = ?, mode = ?, definition_yaml = ?, source_kind = 'workspace', updated_at = ?
                     WHERE id = ?",
                )
                .bind(&slug)
                .bind(pid)
                .bind(&def.name)
                .bind(&def.description)
                .bind(&def.category)
                .bind(def.version)
                .bind(def.mode.as_str())
                .bind(&normalized_content)
                .bind(&now)
                .bind(&id)
                .execute(db)
                .await
                .map_err(|e| format!("Failed to update workspace workflow: {}", e))?;
                id
            } else {
                let id = Uuid::new_v4().to_string();
                query(
                    "INSERT INTO workflows
                     (id, slug, project_id, name, description, category, version, mode, definition_yaml, source_kind, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'workspace', ?, ?)",
                )
                .bind(&id)
                .bind(&slug)
                .bind(pid)
                .bind(&def.name)
                .bind(&def.description)
                .bind(&def.category)
                .bind(def.version)
                .bind(def.mode.as_str())
                .bind(&normalized_content)
                .bind(&now)
                .bind(&now)
                .execute(db)
                .await
                .map_err(|e| format!("Failed to save workspace workflow: {}", e))?;
                id
            };

            let wf_id = make_workspace_db_workflow_id(&db_id);
            get_workflow_with_dirs(db, &wf_id, pid, working_dir, home_dir).await
        }
    }
}

async fn resolve_existing_workspace_db_id(
    db: &Db,
    workflow_id: Option<&str>,
    project_id: Option<&str>,
    slug: &str,
) -> Result<Option<String>, String> {
    if let Some(wf_id) = workflow_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(raw_id) = wf_id.strip_prefix("workspace:") {
            let existing: Option<(String,)> =
                query_as("SELECT id FROM workflows WHERE id = ?")
                    .bind(raw_id)
                    .fetch_optional(db)
                    .await
                    .map_err(|e| e.to_string())?;
            if let Some((id,)) = existing {
                return Ok(Some(id));
            }
        }
    }

    let existing: Option<(String,)> = if let Some(pid) = project_id {
        query_as("SELECT id FROM workflows WHERE project_id = ? AND slug = ?")
            .bind(pid)
            .bind(slug)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?
    } else {
        query_as("SELECT id FROM workflows WHERE project_id IS NULL AND slug = ?")
            .bind(slug)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?
    };

    Ok(existing.map(|(id,)| id))
}

fn find_existing_repo_file(
    workflows_dir: &Path,
    canonical_root: &Path,
    key: &str,
) -> Result<Option<PathBuf>, String> {
    // key is either `<slug>` or `<slug>.<ext>`
    if let Some((slug, ext)) = key.rsplit_once('.') {
        if matches!(ext, "yaml" | "yml" | "md") {
            validate_workflow_slug(slug)?;
            let candidate = workflows_dir.join(format!("{}.{}", slug, ext));
            if candidate.exists() {
                ensure_file_not_symlink_and_inside(&candidate, canonical_root)?;
                return Ok(Some(candidate));
            }
            return Ok(None);
        }
    }

    validate_workflow_slug(key)?;
    for ext in ["yaml", "yml", "md"] {
        let candidate = workflows_dir.join(format!("{}.{}", key, ext));
        if candidate.exists() {
            ensure_file_not_symlink_and_inside(&candidate, canonical_root)?;
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

pub async fn delete_workflow(
    db: &Db,
    workflow_id: &str,
    project_id: Option<&str>,
) -> Result<(), String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let working_dir = resolve_project_working_dir(db, pid).await?;
    delete_workflow_with_dirs(db, workflow_id, pid, working_dir.as_deref(), None).await
}

pub async fn delete_workflow_with_dirs(
    db: &Db,
    workflow_id: &str,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<(), String> {
    let needle = workflow_id.trim();
    if needle.is_empty() {
        return Err("workflowId cannot be empty".to_string());
    }

    if needle.starts_with("builtin:") {
        return Err("Built-in blueprints are read-only and cannot be deleted".to_string());
    }

    if let Some((embedded_pid, repo_key)) = parse_repo_workflow_id(needle) {
        let provided_pid = project_id.map(str::trim).filter(|s| !s.is_empty());
        let effective_pid = match embedded_pid {
            Some(embedded) => {
                if let Some(provided) = provided_pid {
                    if provided != embedded {
                        return Err(format!(
                            "Workflow '{}' belongs to project '{}' and cannot be deleted from project '{}'",
                            needle, embedded, provided
                        ));
                    }
                }
                Some(embedded.to_string())
            }
            None => provided_pid.map(str::to_string),
        };
        let effective_dir = match effective_pid.as_deref() {
            Some(pid) => match resolve_project_working_dir(db, Some(pid)).await {
                Ok(dir) => dir.or_else(|| working_dir.map(Path::to_path_buf)),
                Err(err) => match working_dir {
                    Some(dir) => Some(dir.to_path_buf()),
                    None => return Err(err),
                },
            },
            None => working_dir.map(Path::to_path_buf),
        };
        let (workflows_dir, canonical_root) =
            resolve_repo_workflows_root(effective_dir.as_deref(), false)?;
        let target = find_existing_repo_file(&workflows_dir, &canonical_root, repo_key)?
            .ok_or_else(|| format!("Repo workflow '{}' not found", needle))?;
        ensure_file_not_symlink_and_inside(&target, &canonical_root)?;
        fs::remove_file(&target)
            .map_err(|e| format!("Failed to delete workflow '{}': {}", target.display(), e))?;
        return Ok(());
    }

    if let Some(db_id) = needle.strip_prefix("workspace:") {
        let res = query("DELETE FROM workflows WHERE id = ?")
            .bind(db_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        if res.rows_affected() == 0 {
            return Err(format!("Workspace workflow '{}' not found", needle));
        }
        return Ok(());
    }

    if let Some(home_key) = needle.strip_prefix("workspace-file:") {
        let home = home_dir
            .map(PathBuf::from)
            .or_else(resolve_home_dir)
            .ok_or_else(|| "Unable to resolve user home directory".to_string())?;
        let canonical_home = fs::canonicalize(&home)
            .map_err(|e| format!("Failed to canonicalize '{}': {}", home.display(), e))?;
        let home_helix = home.join(".helix");
        if fs::symlink_metadata(&home_helix).is_ok() {
            ensure_dir_inside_base(&home_helix, &canonical_home)?;
        } else {
            return Err(format!("Workspace file workflow '{}' not found", needle));
        }
        let workflows_dir = home_helix.join("workflows");
        if fs::symlink_metadata(&workflows_dir).is_err() {
            return Err(format!("Workspace file workflow '{}' not found", needle));
        }
        let canonical_root = ensure_dir_inside_base(&workflows_dir, &canonical_home)?;
        let target = find_existing_repo_file(&workflows_dir, &canonical_root, home_key)?
            .ok_or_else(|| format!("Workspace file workflow '{}' not found", needle))?;
        ensure_file_not_symlink_and_inside(&target, &canonical_root)?;
        fs::remove_file(&target)
            .map_err(|e| format!("Failed to delete workflow '{}': {}", target.display(), e))?;
        return Ok(());
    }

    // Bare slug or bare DB UUID: resolve first to enforce read-only check on built-ins
    let resolved = get_workflow_with_dirs(db, needle, project_id, working_dir, home_dir).await?;
    if resolved.summary.source_kind == WorkflowSourceKind::Builtin {
        return Err("Built-in blueprints are read-only and cannot be deleted".to_string());
    }
    Box::pin(delete_workflow_with_dirs(
        db,
        &resolved.summary.workflow_id,
        project_id,
        working_dir,
        home_dir,
    ))
    .await
}

pub async fn fork_workflow(db: &Db, input: ForkWorkflowInput) -> Result<WorkflowRecord, String> {
    let pid = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let working_dir = match input.target_scope {
        WorkflowTargetScope::Repo => {
            if pid.is_none() {
                return Err("projectId is required when forking a workflow to repo".to_string());
            }
            resolve_project_working_dir(db, pid).await?
        }
        WorkflowTargetScope::Workspace => resolve_project_working_dir(db, pid).await?,
    };
    fork_workflow_with_dirs(db, input, working_dir.as_deref(), None).await
}

pub async fn fork_workflow_with_dirs(
    db: &Db,
    input: ForkWorkflowInput,
    working_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Result<WorkflowRecord, String> {
    let pid = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(ref custom_slug) = input.slug {
        validate_workflow_slug(custom_slug.trim())?;
    }

    // Composite repo source ids resolve against their embedded project, never against the
    // fork target's project/working dir. Legacy ids keep the caller-provided source scope.
    let (source_scope, source_dir): (Option<String>, Option<PathBuf>) =
        match parse_repo_workflow_id(&input.source_workflow_id) {
            Some((Some(embedded_pid), _)) => (Some(embedded_pid.to_string()), None),
            _ => (
                pid.map(str::to_string),
                working_dir.map(Path::to_path_buf),
            ),
        };
    let source = get_workflow_with_dirs(
        db,
        &input.source_workflow_id,
        source_scope.as_deref(),
        source_dir.as_deref(),
        home_dir,
    )
    .await?;

    let target_slug = if let Some(ref custom_slug) = input.slug {
        custom_slug.trim().to_string()
    } else {
        choose_fork_slug(
            db,
            &source.summary.slug,
            input.target_scope,
            source.summary.source_kind,
            pid,
            working_dir,
        )
        .await?
    };
    validate_workflow_slug(&target_slug)?;

    let format = source.summary.format;
    let forked_content = if target_slug != source.summary.slug {
        rewrite_workflow_id(&source.raw_content, format, &target_slug)
    } else {
        source.raw_content
    };

    save_workflow_with_dirs(
        db,
        SaveWorkflowInput {
            target_scope: input.target_scope,
            project_id: pid.map(str::to_string),
            slug: Some(target_slug),
            workflow_id: None,
            format: Some(format),
            raw_content: forked_content,
        },
        working_dir,
        home_dir,
    )
    .await
}

async fn choose_fork_slug(
    db: &Db,
    base_slug: &str,
    target_scope: WorkflowTargetScope,
    source_kind: WorkflowSourceKind,
    project_id: Option<&str>,
    working_dir: Option<&Path>,
) -> Result<String, String> {
    // Forking a Built-in blueprint to Repo or Workspace keeps the original slug when unoccupied
    // so it intentionally shadows the read-only blueprint.
    let mut candidate = base_slug.to_string();
    let exists_in_target = |slug: &str| {
        let slug = slug.to_string();
        let pid = project_id.map(str::to_string);
        let wd = working_dir.map(PathBuf::from);
        async move {
            match target_scope {
                WorkflowTargetScope::Repo => {
                    let Some(dir) = wd else { return Ok::<bool, String>(false) };
                    let wf_dir = dir.join(".helix").join("workflows");
                    Ok(["yaml", "yml", "md"]
                        .iter()
                        .any(|ext| wf_dir.join(format!("{}.{}", slug, ext)).exists()))
                }
                WorkflowTargetScope::Workspace => {
                    let row: Option<WorkflowDbRow> = if let Some(ref p) = pid {
                        query_as("SELECT * FROM workflows WHERE project_id = ? AND slug = ?")
                            .bind(p)
                            .bind(&slug)
                            .fetch_optional(db)
                            .await
                            .map_err(|e| e.to_string())?
                    } else {
                        query_as("SELECT * FROM workflows WHERE project_id IS NULL AND slug = ?")
                            .bind(&slug)
                            .fetch_optional(db)
                            .await
                            .map_err(|e| e.to_string())?
                    };
                    Ok(row.is_some())
                }
            }
        }
    };

    if source_kind != WorkflowSourceKind::Builtin || exists_in_target(&candidate).await? {
        if exists_in_target(&candidate).await? {
            let mut n = 2u32;
            loop {
                let suffix = format!("-{}", n);
                let max_prefix = MAX_WORKFLOW_SLUG_LEN.saturating_sub(suffix.len());
                let prefix = base_slug
                    .get(..max_prefix)
                    .unwrap_or(base_slug)
                    .trim_end_matches('-');
                let next = format!("{}{}", prefix, suffix);
                if !exists_in_target(&next).await? {
                    candidate = next;
                    break;
                }
                n += 1;
                if n > 1000 {
                    return Err("Unable to allocate unique forked workflow slug".to_string());
                }
            }
        }
    }

    Ok(candidate)
}
