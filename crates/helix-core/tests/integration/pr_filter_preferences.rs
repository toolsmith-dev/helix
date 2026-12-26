use helix_core::db::init_memory_db;
use helix_core::models::PrFilterState;
use helix_core::service::{
    create_pr_filter_preset, delete_pr_filter_preset, get_pr_view_state, list_pr_filter_presets,
    save_pr_view_state, update_pr_filter_preset,
};

#[test]
fn pr_filter_state_defaults_serde_and_sanitization() {
    let default_state = PrFilterState::default();
    let json = serde_json::to_value(&default_state).expect("serialize default");
    assert_eq!(json["queue"], "all");
    assert_eq!(json["stateFilter"], "open");
    assert_eq!(json["projectFilter"], "all");
    assert_eq!(json["providerFilter"], "all");
    assert_eq!(json["ciFilter"], "all");
    assert_eq!(json["reviewFilter"], "all");
    assert_eq!(json["authorFilter"], "all");
    assert_eq!(json["labelFilter"], "all");
    assert_eq!(json["search"], "");
    assert_eq!(json["sortMode"], "triage");
    assert_eq!(json["groupMode"], "triage");
    assert_eq!(json["density"], "comfortable");

    // Partial JSON deserializes missing fields using Default
    let partial: PrFilterState =
        serde_json::from_str(r#"{"queue":"to_review","density":"compact"}"#)
            .expect("deserialize partial");
    assert_eq!(partial.queue, "to_review");
    assert_eq!(partial.density, "compact");
    assert_eq!(partial.state_filter, "open");
    assert_eq!(partial.sort_mode, "triage");

    // Invalid enum values and blank strings sanitize back to defaults
    let dirty = PrFilterState {
        queue: "bogus".into(),
        state_filter: "archived".into(),
        project_filter: "   ".into(),
        provider_filter: "gitlab".into(),
        ci_filter: "unknown".into(),
        review_filter: "lgtm".into(),
        author_filter: "".into(),
        label_filter: "  ".into(),
        search: "fix login ".into(),
        sort_mode: "random".into(),
        group_mode: "repo".into(),
        density: "huge".into(),
    };
    let clean = dirty.sanitized();
    assert_eq!(clean.queue, "all");
    assert_eq!(clean.state_filter, "open");
    assert_eq!(clean.project_filter, "all");
    assert_eq!(clean.provider_filter, "all");
    assert_eq!(clean.ci_filter, "all");
    assert_eq!(clean.review_filter, "all");
    assert_eq!(clean.author_filter, "all");
    assert_eq!(clean.label_filter, "all");
    assert_eq!(clean.search, "fix login ");
    assert_eq!(clean.sort_mode, "triage");
    assert_eq!(clean.group_mode, "triage");
    assert_eq!(clean.density, "comfortable");
}

#[tokio::test]
async fn pr_filter_presets_crud_validation_and_sorting() {
    let db = init_memory_db().await.expect("init memory db");

    // Starts empty
    assert!(list_pr_filter_presets(&db).await.unwrap().is_empty());

    // Name validation: empty, whitespace, >80 chars
    let err = create_pr_filter_preset(&db, "   ".into(), PrFilterState::default())
        .await
        .expect_err("empty name should fail");
    assert!(err.contains("empty"));

    let too_long = "a".repeat(81);
    let err = create_pr_filter_preset(&db, too_long, PrFilterState::default())
        .await
        .expect_err("over-length name should fail");
    assert!(err.contains("80"));

    // Create presets (with surrounding whitespace trimmed and filters sanitized)
    let p_zebra = create_pr_filter_preset(
        &db,
        "  Zebra Reviews  ".into(),
        PrFilterState {
            queue: "to_review".into(),
            ci_filter: "failing".into(),
            density: "compact".into(),
            ..Default::default()
        },
    )
    .await
    .expect("create zebra");
    assert_eq!(p_zebra.name, "Zebra Reviews");
    assert_eq!(p_zebra.filters.queue, "to_review");
    assert_eq!(p_zebra.filters.ci_filter, "failing");
    assert_eq!(p_zebra.filters.density, "compact");

    let p_alpha = create_pr_filter_preset(
        &db,
        "alpha triage".into(),
        PrFilterState {
            queue: "needs_action".into(),
            provider_filter: "github".into(),
            sort_mode: "updated".into(),
            group_mode: "project".into(),
            ..Default::default()
        },
    )
    .await
    .expect("create alpha");

    // Case-insensitive duplicate rejection on create
    let dup_err = create_pr_filter_preset(&db, "ALPHA TRIAGE".into(), PrFilterState::default())
        .await
        .expect_err("duplicate name should fail");
    assert!(dup_err.contains("already exists"));

    // List ordered case-insensitively by name ASC
    let list = list_pr_filter_presets(&db).await.unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].id, p_alpha.id);
    assert_eq!(list[1].id, p_zebra.id);

    // Update preset name & filters (including sanitizing invalid field)
    let updated = update_pr_filter_preset(
        &db,
        p_zebra.id.clone(),
        "Beta Reviews".into(),
        PrFilterState {
            queue: "ready_to_merge".into(),
            review_filter: "approved".into(),
            sort_mode: "invalid_sort".into(),
            ..Default::default()
        },
    )
    .await
    .expect("update preset");
    assert_eq!(updated.id, p_zebra.id);
    assert_eq!(updated.name, "Beta Reviews");
    assert_eq!(updated.filters.queue, "ready_to_merge");
    assert_eq!(updated.filters.review_filter, "approved");
    assert_eq!(updated.filters.sort_mode, "triage");

    // Case-insensitive duplicate rejection on update
    let dup_update = update_pr_filter_preset(
        &db,
        p_zebra.id.clone(),
        "Alpha Triage".into(),
        PrFilterState::default(),
    )
    .await
    .expect_err("duplicate name on update should fail");
    assert!(dup_update.contains("already exists"));

    // Update non-existent id fails cleanly
    let not_found = update_pr_filter_preset(
        &db,
        "non-existent-id".into(),
        "Valid Name".into(),
        PrFilterState::default(),
    )
    .await
    .expect_err("missing preset should fail");
    assert!(not_found.contains("not found"));

    // Delete preset
    delete_pr_filter_preset(&db, p_alpha.id.clone())
        .await
        .expect("delete preset");
    let remaining = list_pr_filter_presets(&db).await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, p_zebra.id);
}

#[tokio::test]
async fn pr_view_state_scope_isolation_and_on_delete_set_null() {
    let db = init_memory_db().await.expect("init memory db");

    // Empty initially
    assert!(get_pr_view_state(&db, "inbox".into())
        .await
        .unwrap()
        .is_none());

    // Empty scope rejected
    assert!(get_pr_view_state(&db, "   ".into()).await.is_err());
    assert!(
        save_pr_view_state(&db, "".into(), PrFilterState::default(), None)
            .await
            .is_err()
    );

    let preset = create_pr_filter_preset(
        &db,
        "My Failing PRs".into(),
        PrFilterState {
            queue: "my_prs".into(),
            ci_filter: "failing".into(),
            ..Default::default()
        },
    )
    .await
    .expect("create preset");

    // Save inbox scope linked to preset
    let inbox_saved = save_pr_view_state(
        &db,
        "inbox".into(),
        PrFilterState {
            queue: "my_prs".into(),
            ci_filter: "failing".into(),
            provider_filter: "azure_devops".into(),
            density: "compact".into(),
            ..Default::default()
        },
        Some(preset.id.clone()),
    )
    .await
    .expect("save inbox state");
    assert_eq!(inbox_saved.scope_key, "inbox");
    assert_eq!(inbox_saved.active_preset_id.as_deref(), Some(preset.id.as_str()));
    assert_eq!(inbox_saved.filters.provider_filter, "azure_devops");

    // Save separate project scope without active preset
    let project_saved = save_pr_view_state(
        &db,
        "project:proj-123".into(),
        PrFilterState {
            state_filter: "merged".into(),
            search: "auth".into(),
            sort_mode: "newest".into(),
            ..Default::default()
        },
        None,
    )
    .await
    .expect("save project state");
    assert_eq!(project_saved.scope_key, "project:proj-123");
    assert_eq!(project_saved.active_preset_id, None);

    // Verify scope isolation
    let inbox_loaded = get_pr_view_state(&db, "inbox".into())
        .await
        .unwrap()
        .expect("inbox exists");
    let project_loaded = get_pr_view_state(&db, "project:proj-123".into())
        .await
        .unwrap()
        .expect("project exists");
    assert_eq!(inbox_loaded.filters.queue, "my_prs");
    assert_eq!(inbox_loaded.filters.state_filter, "open");
    assert_eq!(project_loaded.filters.state_filter, "merged");
    assert_eq!(project_loaded.filters.search, "auth");

    // Deleting the referenced preset clears active_preset_id via ON DELETE SET NULL
    // while keeping the remembered filters intact.
    delete_pr_filter_preset(&db, preset.id.clone())
        .await
        .expect("delete preset");
    let inbox_after_delete = get_pr_view_state(&db, "inbox".into())
        .await
        .unwrap()
        .expect("inbox still exists");
    assert_eq!(inbox_after_delete.active_preset_id, None);
    assert_eq!(inbox_after_delete.filters.queue, "my_prs");
    assert_eq!(inbox_after_delete.filters.ci_filter, "failing");

    // Saving with a stale/non-existent active_preset_id gracefully clears it to None
    let updated_project = save_pr_view_state(
        &db,
        "project:proj-123".into(),
        PrFilterState {
            state_filter: "closed".into(),
            ..Default::default()
        },
        Some("deleted-preset-id".into()),
    )
    .await
    .expect("overwrite project state");
    assert_eq!(updated_project.active_preset_id, None);
    assert_eq!(updated_project.filters.state_filter, "closed");
}
