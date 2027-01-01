use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::json;
use sqlx::query;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::db::{init_memory_db, Db};
use helix_core::models::Project;
use helix_core::service;
use helix_core::workflows::{
    delete_workflow_with_dirs, fork_workflow_with_dirs, get_workflow, get_workflow_with_dirs,
    list_all_workflows_with_dirs, list_workflows, list_workflows_with_dirs,
    list_workflows_with_scope, save_workflow, save_workflow_with_dirs, validate_workflow_with_db,
    ForkWorkflowInput, SaveWorkflowInput, WorkflowDiagnosticSeverity, WorkflowFormat,
    WorkflowRecord, WorkflowSourceKind, WorkflowSummary, WorkflowTargetScope, BUILTIN_BLUEPRINTS,
};

struct TempDir {
    path: PathBuf,
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let unique = format!(
            "{}-{}-{}-{}",
            prefix,
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
            seq
        );
        let path = std::env::temp_dir().join(unique);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn check_workflow_yaml(id: &str, name: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {id}
name: {name}
version: 1
category: release
mode: strict
stages:
  - id: preflight
    name: Preflight
    steps:
      - id: {id}_check
        kind: check
        title: Verify Checkout
        command: "echo ok"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#
    )
}

fn model_pin_yaml(model: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: model-pin
name: Model Pin
version: 1
category: release
mode: strict
team:
  defaultModel: {model}
stages:
  - id: work
    name: Work
    steps:
      - id: do_work
        kind: agent
        title: Do Work
        role: engineer
        prompt: "Do the work"
"#
    )
}

fn write_repo_workflow(dir: &Path, file_name: &str, raw: &str) {
    let workflows_dir = dir.join(".helix").join("workflows");
    fs::create_dir_all(&workflows_dir).expect("create repo workflows dir");
    fs::write(workflows_dir.join(file_name), raw).expect("write repo workflow");
}

fn write_home_workflow(home: &Path, file_name: &str, raw: &str) {
    let workflows_dir = home.join(".helix").join("workflows");
    fs::create_dir_all(&workflows_dir).expect("create home workflows dir");
    fs::write(workflows_dir.join(file_name), raw).expect("write home workflow");
}

async fn create_project_with_dir(db: &Db, name: &str, dir: &Path) -> Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project")
}

async fn create_project_with_default_agent(
    db: &Db,
    name: &str,
    dir: &Path,
    agent_id: &str,
) -> Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        dir.to_string_lossy().to_string(),
        Some(agent_id.to_string()),
        None,
        None,
    )
    .await
    .expect("create project with default agent")
}

async fn create_archived_project(db: &Db, name: &str, dir: &Path) -> Project {
    let project = create_project_with_dir(db, name, dir).await;
    query("UPDATE projects SET lifecycle_status = 'archived' WHERE id = ?")
        .bind(&project.id)
        .execute(db)
        .await
        .expect("archive project");
    project
}

async fn save_workspace_workflow(db: &Db, project_id: Option<&str>, slug: &str) -> WorkflowRecord {
    save_workflow(
        db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: project_id.map(str::to_string),
            slug: Some(slug.to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: check_workflow_yaml(slug, slug),
        },
    )
    .await
    .expect("save workspace workflow")
}

async fn seed_agent(db: &Db, name: &str) -> String {
    let agent = service::create_agent_connection(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-agent", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create agent connection");
    agent.id
}

fn choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

async fn seed_model_catalog(db: &Db, agent_id: &str, default_model: &str, models: &[&str]) {
    let options = vec![SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: default_model.to_string(),
        options: models.iter().map(|m| choice(m, m)).collect(),
    }];
    let options_json = serde_json::to_string(&options).expect("serialize catalog");
    query(
        "INSERT INTO agent_config_catalogs \
         (agent_connection_id, options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms) \
         VALUES (?, ?, '[]', 0, 0, '', 'test-fingerprint', 1) \
         ON CONFLICT(agent_connection_id) DO UPDATE SET \
         options_json = excluded.options_json, available_commands_json = excluded.available_commands_json, \
         supports_images = excluded.supports_images, supports_mcp_http = excluded.supports_mcp_http, \
         probe_cwd = excluded.probe_cwd, fingerprint = excluded.fingerprint, fetched_at_ms = excluded.fetched_at_ms",
    )
    .bind(agent_id)
    .bind(&options_json)
    .execute(db)
    .await
    .expect("seed agent catalog");
}

fn ids(list: &[WorkflowSummary]) -> Vec<String> {
    list.iter().map(|w| w.workflow_id.clone()).collect()
}

fn find_by_id<'a>(list: &'a [WorkflowSummary], workflow_id: &str) -> &'a WorkflowSummary {
    list.iter()
        .find(|w| w.workflow_id == workflow_id)
        .unwrap_or_else(|| panic!("expected workflow '{}' in {:?}", workflow_id, ids(list)))
}

fn count_by_id(list: &[WorkflowSummary], workflow_id: &str) -> usize {
    list.iter().filter(|w| w.workflow_id == workflow_id).count()
}

fn error_codes(summary: &WorkflowSummary) -> Vec<&str> {
    summary
        .diagnostics
        .iter()
        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
        .map(|d| d.code.as_str())
        .collect()
}

#[tokio::test]
async fn project_scoped_listing_unchanged() {
    let db = init_memory_db().await.expect("init memory db");
    let home = TempDir::new("helix-all-scope-home");
    let dir_a = TempDir::new("helix-all-scope-a");
    let dir_b = TempDir::new("helix-all-scope-b");

    write_repo_workflow(&dir_a.path, "alpha.yaml", &check_workflow_yaml("alpha", "Alpha"));
    write_repo_workflow(&dir_b.path, "beta.yaml", &check_workflow_yaml("beta", "Beta"));
    let project_a = create_project_with_dir(&db, "Project A", &dir_a.path).await;
    let project_b = create_project_with_dir(&db, "Project B", &dir_b.path).await;
    let global_ws = save_workspace_workflow(&db, None, "global-ws").await;
    let a_ws = save_workspace_workflow(&db, Some(&project_a.id), "a-ws").await;
    write_home_workflow(
        &home.path,
        "home-only.yaml",
        &check_workflow_yaml("home-only", "Home Only"),
    );

    // Project-scoped listing keeps legacy repo ids and only A's repo workflows.
    let a_scope = list_workflows_with_dirs(
        &db,
        Some(&project_a.id),
        Some(&dir_a.path),
        Some(&home.path),
    )
    .await
    .expect("project-scoped listing");
    let a_ids = ids(&a_scope);
    assert!(a_ids.contains(&"repo:alpha".to_string()), "ids={:?}", a_ids);
    assert!(!a_ids.contains(&"repo:beta".to_string()), "ids={:?}", a_ids);
    assert!(a_ids.contains(&a_ws.summary.workflow_id), "ids={:?}", a_ids);
    assert!(a_ids.contains(&global_ws.summary.workflow_id), "ids={:?}", a_ids);
    assert!(a_ids.contains(&"workspace-file:home-only".to_string()), "ids={:?}", a_ids);
    assert!(a_ids.contains(&"builtin:feature-ship".to_string()), "ids={:?}", a_ids);
    let alpha = find_by_id(&a_scope, "repo:alpha");
    assert_eq!(alpha.source_kind, WorkflowSourceKind::Repo);
    assert_eq!(alpha.project_id.as_deref(), Some(project_a.id.as_str()));
    assert_eq!(alpha.valid, true);
    // No B-scoped workspace rows leak into the project-scoped listing.
    assert!(!a_ids.iter().any(|id| id.starts_with("repo:beta")));
    let _ = project_b;

    // Global legacy listing still has zero repo entries.
    let global_scope =
        list_workflows_with_dirs(&db, None, None, Some(&home.path)).await.expect("global listing");
    assert!(global_scope.iter().all(|w| w.source_kind != WorkflowSourceKind::Repo));
    let global_ids = ids(&global_scope);
    assert!(global_ids.contains(&global_ws.summary.workflow_id), "ids={:?}", global_ids);
    assert!(!global_ids.contains(&a_ws.summary.workflow_id), "ids={:?}", global_ids);
    assert!(global_ids.contains(&"workspace-file:home-only".to_string()), "ids={:?}", global_ids);
    assert!(global_ids.contains(&"builtin:feature-ship".to_string()), "ids={:?}", global_ids);
    let default_global = list_workflows(&db, None).await.expect("default global listing");
    assert!(default_global.iter().all(|w| w.source_kind != WorkflowSourceKind::Repo));

    // allProjects=false delegates exactly to the legacy project-scoped listing.
    let scope_false =
        list_workflows_with_scope(&db, Some(&project_a.id), false).await.expect("scope false");
    let legacy_a = list_workflows(&db, Some(&project_a.id)).await.expect("legacy project listing");
    assert_eq!(ids(&scope_false), ids(&legacy_a));
    assert!(ids(&scope_false).contains(&"repo:alpha".to_string()));
}

#[tokio::test]
async fn all_projects_repo_aggregation_and_per_project_validation() {
    let db = init_memory_db().await.expect("init memory db");
    let home = TempDir::new("helix-all-scope-home");
    let dir_a = TempDir::new("helix-all-projects-a");
    let dir_b = TempDir::new("helix-all-projects-b");
    let dir_c = TempDir::new("helix-all-projects-c");
    let dir_d = TempDir::new("helix-all-projects-d");

    let agent_a = seed_agent(&db, "Claude Agent").await;
    let agent_b = seed_agent(&db, "Gemini Agent").await;
    seed_model_catalog(&db, &agent_a, "claude-opus-4-5", &["claude-opus-4-5"]).await;
    seed_model_catalog(&db, &agent_b, "gemini-2.5-pro", &["gemini-2.5-pro"]).await;

    let project_a =
        create_project_with_default_agent(&db, "Project A", &dir_a.path, &agent_a).await;
    let project_b =
        create_project_with_default_agent(&db, "Project B", &dir_b.path, &agent_b).await;
    let project_c = create_archived_project(&db, "Archived Project C", &dir_c.path).await;
    // Non-archived project with an empty working dir is not eligible for repo discovery.
    let project_d = service::create_project(
        &db,
        "Empty Dir Project D".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("create empty-dir project");

    // Same slug in both projects must stay distinct and unshadowed across projects.
    write_repo_workflow(
        &dir_a.path,
        "shared-skip.yaml",
        &check_workflow_yaml("shared-skip", "Shared Skip A"),
    );
    write_repo_workflow(
        &dir_b.path,
        "shared-skip.yaml",
        &check_workflow_yaml("shared-skip", "Shared Skip B"),
    );
    // Local extension shadowing inside project A (yaml wins over yml).
    write_repo_workflow(&dir_a.path, "dup.yaml", &check_workflow_yaml("dup", "Dup Yaml"));
    write_repo_workflow(&dir_a.path, "dup.yml", &check_workflow_yaml("dup", "Dup Yml"));
    // Per-project DB-aware validation: the model pin only exists on B's default agent.
    write_repo_workflow(&dir_a.path, "model-pin.yaml", &model_pin_yaml("gemini-2.5-pro"));
    write_repo_workflow(&dir_b.path, "model-pin.yaml", &model_pin_yaml("gemini-2.5-pro"));
    // Archived project C and empty-working-dir project D repo workflows must not appear.
    write_repo_workflow(
        &dir_c.path,
        "archived-one.yaml",
        &check_workflow_yaml("archived-one", "Archived One"),
    );
    write_repo_workflow(
        &dir_d.path,
        "empty-dir-one.yaml",
        &check_workflow_yaml("empty-dir-one", "Empty Dir One"),
    );

    let all = list_all_workflows_with_dirs(&db, Some(&home.path)).await.expect("all listing");
    let repo: Vec<&WorkflowSummary> =
        all.iter().filter(|w| w.source_kind == WorkflowSourceKind::Repo).collect();

    let shared_a_id = format!("repo:{}:shared-skip", project_a.id);
    let shared_b_id = format!("repo:{}:shared-skip", project_b.id);
    let shared_a = find_by_id(&all, &shared_a_id);
    let shared_b = find_by_id(&all, &shared_b_id);
    assert_eq!(shared_a.project_id.as_deref(), Some(project_a.id.as_str()));
    assert_eq!(shared_b.project_id.as_deref(), Some(project_b.id.as_str()));
    assert_eq!(shared_a.slug, "shared-skip");
    assert_eq!(shared_b.slug, "shared-skip");
    assert!(shared_a.shadowed_by.is_none());
    assert!(shared_b.shadowed_by.is_none());
    assert_eq!(shared_a.valid, true);
    assert_eq!(shared_b.valid, true);

    // Local extension duplicate keeps the composite prefix and local shadowing.
    let dup_yaml_id = format!("repo:{}:dup", project_a.id);
    let dup_yml_id = format!("repo:{}:dup.yml", project_a.id);
    let dup_yaml = find_by_id(&all, &dup_yaml_id);
    let dup_yml = find_by_id(&all, &dup_yml_id);
    assert_eq!(dup_yaml.project_id.as_deref(), Some(project_a.id.as_str()));
    assert_eq!(dup_yml.project_id.as_deref(), Some(project_a.id.as_str()));
    assert!(dup_yaml.shadowed_by.is_none());
    assert_eq!(dup_yml.shadowed_by.as_deref(), Some(dup_yaml_id.as_str()));

    // Per-project DB-aware validation: A's pin is invalid against A's default agent,
    // while the equivalent workflow in B validates against B's default agent.
    let model_pin_a_id = format!("repo:{}:model-pin", project_a.id);
    let model_pin_b_id = format!("repo:{}:model-pin", project_b.id);
    let model_pin_a = find_by_id(&all, &model_pin_a_id);
    let model_pin_b = find_by_id(&all, &model_pin_b_id);
    assert_eq!(model_pin_a.project_id.as_deref(), Some(project_a.id.as_str()));
    assert_eq!(model_pin_b.project_id.as_deref(), Some(project_b.id.as_str()));
    assert!(!model_pin_a.valid, "A's model pin must be invalid against A: {:?}", model_pin_a.diagnostics);
    assert!(
        error_codes(model_pin_a).contains(&"UNKNOWN_MODEL"),
        "codes={:?}",
        error_codes(model_pin_a)
    );
    assert!(model_pin_b.valid, "B's model pin must validate against B: {:?}", model_pin_b.diagnostics);
    assert!(error_codes(model_pin_b).is_empty());
    // Cross-check: the same A definition is valid when validated with B's project context.
    let pinned = validate_workflow_with_db(
        &db,
        &model_pin_yaml("gemini-2.5-pro"),
        Some(WorkflowFormat::Yaml),
        Some(&project_b.id),
    )
    .await;
    assert!(pinned.valid, "pin valid only in B must validate with B: {:?}", pinned.diagnostics);

    // Archived C, empty-dir D, and their repo workflows are absent.
    for forbidden in [
        project_c.id.as_str(),
        project_d.id.as_str(),
        "archived-one",
        "empty-dir-one",
    ] {
        assert!(
            !repo.iter().any(|w| w.project_id.as_deref() == Some(forbidden)
                || w.workflow_id.contains(forbidden)
                || w.slug == forbidden),
            "unexpected entry for '{}': {:?}",
            forbidden,
            repo.iter().map(|w| &w.workflow_id).collect::<Vec<_>>()
        );
    }

    // Every repo card carries its owning project and a project-qualified id.
    let mut seen_repo_ids: HashSet<&str> = HashSet::new();
    for card in &repo {
        let project_id = card.project_id.as_deref().expect("repo card has project attribution");
        assert!(
            card.workflow_id.starts_with(&format!("repo:{}:", project_id)),
            "repo id '{}' must be qualified with project '{}'",
            card.workflow_id,
            project_id
        );
        assert!(seen_repo_ids.insert(card.workflow_id.as_str()), "duplicate id {}", card.workflow_id);
    }

    // The scoped entry point returns the same repo cards.
    let scoped = list_workflows_with_scope(&db, None, true).await.expect("all scope");
    assert!(scoped.iter().any(|w| w.workflow_id == shared_a_id));
    assert!(scoped.iter().any(|w| w.workflow_id == shared_b_id));
    assert!(!scoped.iter().any(|w| w.source_kind == WorkflowSourceKind::Repo
        && w.project_id.as_deref() == Some(project_c.id.as_str())));
}

#[tokio::test]
async fn workspace_and_builtins_listed_once_with_deterministic_shadowing() {
    let db = init_memory_db().await.expect("init memory db");
    let home = TempDir::new("helix-all-scope-home");
    let dir_a = TempDir::new("helix-all-scope-ws-a");
    let dir_b = TempDir::new("helix-all-scope-ws-b");
    let dir_c = TempDir::new("helix-all-scope-ws-c");

    let project_a = create_project_with_dir(&db, "Project A", &dir_a.path).await;
    let project_b = create_project_with_dir(&db, "Project B", &dir_b.path).await;
    let project_c = create_archived_project(&db, "Archived Project C", &dir_c.path).await;
    // Non-archived project with an empty working dir is not in the eligible project set.
    let project_d = service::create_project(
        &db,
        "Empty Dir Project D".to_string(),
        String::new(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .expect("create empty-dir project");

    // Repo workflows shadow same-slug workspace/home/builtin records.
    write_repo_workflow(
        &dir_a.path,
        "feature-ship.yaml",
        &check_workflow_yaml("feature-ship", "Feature Ship Repo"),
    );
    write_repo_workflow(
        &dir_a.path,
        "shared-ws.yaml",
        &check_workflow_yaml("shared-ws", "Shared WS Repo"),
    );

    let global_ws = save_workspace_workflow(&db, None, "global-ws").await;
    let a_ws = save_workspace_workflow(&db, Some(&project_a.id), "a-ws").await;
    let b_ws = save_workspace_workflow(&db, Some(&project_b.id), "b-ws").await;
    let c_ws = save_workspace_workflow(&db, Some(&project_c.id), "c-ws").await;
    let d_ws = save_workspace_workflow(&db, Some(&project_d.id), "d-ws").await;
    let shared_a_ws = save_workspace_workflow(&db, Some(&project_a.id), "shared-ws").await;

    write_home_workflow(
        &home.path,
        "home-only.yaml",
        &check_workflow_yaml("home-only", "Home Only"),
    );

    let all = list_all_workflows_with_dirs(&db, Some(&home.path)).await.expect("all listing");

    // Every card id is unique.
    let unique_ids: HashSet<&str> = all.iter().map(|w| w.workflow_id.as_str()).collect();
    assert_eq!(unique_ids.len(), all.len(), "duplicate workflow ids: {:?}", ids(&all));

    // Workspace rows: each expected id once, attribution preserved, archived project excluded.
    assert_eq!(count_by_id(&all, &global_ws.summary.workflow_id), 1);
    assert_eq!(count_by_id(&all, &a_ws.summary.workflow_id), 1);
    assert_eq!(count_by_id(&all, &b_ws.summary.workflow_id), 1);
    assert_eq!(count_by_id(&all, &c_ws.summary.workflow_id), 0);
    assert_eq!(count_by_id(&all, &d_ws.summary.workflow_id), 0);
    assert_eq!(count_by_id(&all, &shared_a_ws.summary.workflow_id), 1);
    let global_ws_card = find_by_id(&all, &global_ws.summary.workflow_id);
    let a_ws_card = find_by_id(&all, &a_ws.summary.workflow_id);
    let b_ws_card = find_by_id(&all, &b_ws.summary.workflow_id);
    assert_eq!(global_ws_card.source_kind, WorkflowSourceKind::Workspace);
    assert_eq!(global_ws_card.project_id, None);
    assert_eq!(a_ws_card.project_id.as_deref(), Some(project_a.id.as_str()));
    assert_eq!(b_ws_card.project_id.as_deref(), Some(project_b.id.as_str()));

    // Home file once.
    assert_eq!(count_by_id(&all, "workspace-file:home-only"), 1);

    // Builtins: each blueprint exactly once; repo shadows feature-ship deterministically.
    for bp in BUILTIN_BLUEPRINTS {
        let builtin_id = format!("builtin:{}", bp.slug);
        assert_eq!(count_by_id(&all, &builtin_id), 1, "builtin {} count", bp.slug);
    }
    let repo_feature_ship = format!("repo:{}:feature-ship", project_a.id);
    let builtin_feature_ship = find_by_id(&all, "builtin:feature-ship");
    assert_eq!(builtin_feature_ship.shadowed_by.as_deref(), Some(repo_feature_ship.as_str()));
    let repo_shared_ws = format!("repo:{}:shared-ws", project_a.id);
    let shared_ws_card = find_by_id(&all, &shared_a_ws.summary.workflow_id);
    assert_eq!(shared_ws_card.shadowed_by.as_deref(), Some(repo_shared_ws.as_str()));
    // The repo cards themselves stay unshadowed.
    let repo_card = find_by_id(&all, &repo_feature_ship);
    assert!(repo_card.shadowed_by.is_none());
    assert_eq!(repo_card.project_id.as_deref(), Some(project_a.id.as_str()));

    // Cross-layer precedence among non-repo layers (workspace -> home -> builtin) still applies.
    let home_ids: Vec<&str> = all
        .iter()
        .filter(|w| w.workflow_id.starts_with("workspace-file:"))
        .map(|w| w.workflow_id.as_str())
        .collect();
    assert_eq!(home_ids, vec!["workspace-file:home-only"]);

    // Repo shadow targets stay deterministic across layers.
    let repo_shared_card = find_by_id(&all, &repo_shared_ws);
    assert_eq!(repo_shared_card.project_id.as_deref(), Some(project_a.id.as_str()));
    assert!(repo_shared_card.shadowed_by.is_none());
}

#[tokio::test]
async fn scope_validation_rejects_project_with_all_projects() {
    let db = init_memory_db().await.expect("init memory db");
    let err = list_workflows_with_scope(&db, Some("project-a"), true)
        .await
        .expect_err("projectId + allProjects must be rejected");
    assert_eq!(err, "projectId cannot be combined with allProjects");

    // Whitespace-only project ids count as absent and allow the all-projects listing.
    let scoped = list_workflows_with_scope(&db, Some("   "), true)
        .await
        .expect("whitespace projectId is treated as absent");
    assert!(scoped.iter().any(|w| w.workflow_id == "builtin:feature-ship"));
}

#[tokio::test]
async fn composite_repo_ids_resolve_get_delete_fork_and_save() {
    let db = init_memory_db().await.expect("init memory db");
    let home = TempDir::new("helix-composite-home");
    let dir_a = TempDir::new("helix-composite-a");
    let dir_b = TempDir::new("helix-composite-b");
    let project_a = create_project_with_dir(&db, "Project A", &dir_a.path).await;
    let project_b = create_project_with_dir(&db, "Project B", &dir_b.path).await;

    let shared_a_yaml = check_workflow_yaml("shared", "Shared A");
    let shared_b_yaml = check_workflow_yaml("shared", "Shared B");
    write_repo_workflow(&dir_a.path, "shared.yaml", &shared_a_yaml);
    write_repo_workflow(&dir_b.path, "shared.yaml", &shared_b_yaml);

    let composite_a = format!("repo:{}:shared", project_a.id);
    let composite_b = format!("repo:{}:shared", project_b.id);

    // get_workflow_with_dirs resolves composite ids against the embedded project, even
    // when no projectId/dir is supplied by the caller.
    let fetched = get_workflow_with_dirs(&db, &composite_a, None, None, Some(&home.path))
        .await
        .expect("get composite workflow");
    assert_eq!(fetched.summary.workflow_id, "repo:shared");
    assert_eq!(fetched.summary.project_id.as_deref(), Some(project_a.id.as_str()));
    let fetched_path = fetched.summary.file_path.as_deref().expect("file path");
    assert!(
        fetched_path.starts_with(&dir_a.path.to_string_lossy().to_string()),
        "expected project A path, got {}",
        fetched_path
    );

    // get_workflow resolves composite ids with projectId: null via DB project lookup.
    let fetched_db = get_workflow(&db, &composite_a, None)
        .await
        .expect("get_workflow composite with null project");
    assert_eq!(fetched_db.summary.project_id.as_deref(), Some(project_a.id.as_str()));
    assert!(fetched_db
        .summary
        .file_path
        .as_deref()
        .is_some_and(|p| p.starts_with(&dir_a.path.to_string_lossy().to_string())));

    // A composite id cannot be resolved inside a different project scope.
    let mismatch = get_workflow(&db, &composite_a, Some(&project_b.id))
        .await
        .expect_err("composite id must reject a mismatched project scope");
    assert!(mismatch.contains("belongs to project"), "unexpected error: {}", mismatch);

    // delete_workflow_with_dirs deletes only project A's file.
    let file_a = dir_a.path.join(".helix").join("workflows").join("shared.yaml");
    let file_b = dir_b.path.join(".helix").join("workflows").join("shared.yaml");
    delete_workflow_with_dirs(&db, &composite_a, None, None, Some(&home.path))
        .await
        .expect("delete composite repo workflow");
    assert!(!file_a.exists(), "project A shared.yaml must be removed");
    assert!(file_b.exists(), "project B shared.yaml must be untouched");
    assert_eq!(get_workflow_with_dirs(&db, &composite_b, None, None, Some(&home.path)).await.unwrap().summary.workflow_id, "repo:shared");

    // Recreate A's file and fork from the composite source; only A's directory changes.
    write_repo_workflow(&dir_a.path, "shared.yaml", &shared_a_yaml);
    let forked = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: composite_a.clone(),
            target_scope: WorkflowTargetScope::Repo,
            slug: Some("forked-shared".to_string()),
            project_id: Some(project_a.id.clone()),
        },
        Some(&dir_a.path),
        Some(&home.path),
    )
    .await
    .expect("fork composite repo workflow");
    assert_eq!(forked.summary.workflow_id, "repo:forked-shared");
    assert_eq!(forked.summary.project_id.as_deref(), Some(project_a.id.as_str()));
    assert!(dir_a.path.join(".helix").join("workflows").join("forked-shared.yaml").is_file());
    assert!(!dir_b.path.join(".helix").join("workflows").join("forked-shared.yaml").exists());
    assert!(file_a.exists(), "source workflow in project A stays in place");
    assert!(file_b.exists(), "project B workflow stays in place");

    // save_workflow_with_dirs with a composite workflow_id removes the old extension file.
    let old_yml = dir_a.path.join(".helix").join("workflows").join("rename-me.yml");
    fs::write(&old_yml, check_workflow_yaml("rename-me", "Rename Me Old")).expect("write old yml");
    let saved = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: Some(project_a.id.clone()),
            slug: Some("rename-me".to_string()),
            workflow_id: Some(format!("repo:{}:rename-me", project_a.id)),
            format: Some(WorkflowFormat::Yaml),
            raw_content: check_workflow_yaml("rename-me", "Rename Me New"),
        },
        Some(&dir_a.path),
        Some(&home.path),
    )
    .await
    .expect("save repo workflow over composite id");
    let new_yaml = dir_a.path.join(".helix").join("workflows").join("rename-me.yaml");
    assert_eq!(saved.summary.workflow_id, "repo:rename-me");
    assert!(new_yaml.is_file(), "new yaml file must exist");
    assert!(!old_yml.exists(), "old .yml file must be removed for composite workflow_id");
    assert!(!dir_b.path.join(".helix").join("workflows").join("rename-me.yaml").exists());
}
