use chrono::{Duration, Utc};
use helix_core::db::init_memory_db;
use helix_core::service::{
    create_project, create_session, get_session_stats, get_usage_report, record_turn_metric,
    TurnMetricInput,
};
use serde_json::json;

#[tokio::test]
async fn usage_report_aggregates_and_filters_by_timeframe() {
    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "Helix".to_string(),
        "".to_string(),
        "".to_string(),
        "".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let s1 = create_session(
        &db,
        Some(proj.id.clone()),
        "Session One".to_string(),
        None,
    )
    .await
    .unwrap();
    let s2 = create_session(&db, None, "Session Two".to_string(), None)
        .await
        .unwrap();

    let now = Utc::now();

    // 1h ago (included in 24h, 7d, 30d, all)
    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: s1.id.clone(),
            project_id: Some(proj.id.clone()),
            agent_connection_id: Some("a1".to_string()),
            agent_name: Some("OMP".to_string()),
            model_id: Some("kimi-k2.7".to_string()),
            steps: 5,
            llm_ms: 2000,
            tool_ms: 1000,
            ttft_ms: Some(300),
            input_tokens: 1000,
            output_tokens: 400,
            cached_read_tokens: 800,
            total_tokens: 1400,
            context_used: Some(8000),
            context_size: Some(200000),
            created_at: Some((now - Duration::hours(1)).to_rfc3339()),
        },
    )
    .await
    .unwrap();

    // 3d ago (included in 7d, 30d, all)
    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: s2.id.clone(),
            project_id: None,
            agent_connection_id: Some("a2".to_string()),
            agent_name: Some("Claude Code".to_string()),
            model_id: Some("sonnet".to_string()),
            steps: 3,
            llm_ms: 1000,
            tool_ms: 500,
            ttft_ms: Some(500),
            input_tokens: 500,
            output_tokens: 200,
            cached_read_tokens: 100,
            total_tokens: 700,
            context_used: None,
            context_size: None,
            created_at: Some((now - Duration::days(3)).to_rfc3339()),
        },
    )
    .await
    .unwrap();

    // 20d ago (included in 30d, all)
    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: s1.id.clone(),
            project_id: Some(proj.id.clone()),
            agent_connection_id: Some("a1".to_string()),
            agent_name: Some("OMP".to_string()),
            model_id: Some("kimi-k2.7".to_string()),
            steps: 2,
            llm_ms: 1000,
            tool_ms: 200,
            ttft_ms: Some(400),
            input_tokens: 300,
            output_tokens: 100,
            cached_read_tokens: 0,
            total_tokens: 400,
            context_used: Some(4000),
            context_size: Some(200000),
            created_at: Some((now - Duration::days(20)).to_rfc3339()),
        },
    )
    .await
    .unwrap();

    // 60d ago (only in all)
    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: s2.id.clone(),
            project_id: None,
            agent_connection_id: Some("a2".to_string()),
            agent_name: Some("Claude Code".to_string()),
            model_id: Some("sonnet".to_string()),
            steps: 1,
            llm_ms: 500,
            tool_ms: 0,
            ttft_ms: None,
            input_tokens: 100,
            output_tokens: 50,
            cached_read_tokens: 0,
            total_tokens: 150,
            context_used: None,
            context_size: None,
            created_at: Some((now - Duration::days(60)).to_rfc3339()),
        },
    )
    .await
    .unwrap();

    let r24 = get_usage_report(&db, "24h".to_string()).await.unwrap();
    assert_eq!(r24.total_turns, 1);
    assert_eq!(r24.total_steps, 5);
    assert_eq!(r24.total_tokens, 1400);
    assert_eq!(r24.cache_hit_percent, Some(44));
    assert_eq!(r24.by_agent.len(), 1);
    assert_eq!(r24.by_agent[0].input_tokens, 1000);
    assert_eq!(r24.by_agent[0].output_tokens, 400);
    assert_eq!(r24.by_agent[0].cached_read_tokens, 800);
    assert_eq!(r24.by_agent[0].total_tokens, 1400);
    assert_eq!(r24.by_agent[0].cache_hit_percent, Some(44));
    assert_eq!(r24.daily.len(), 1);
    assert_eq!(r24.daily[0].input_tokens, 1000);
    assert_eq!(r24.daily[0].output_tokens, 400);
    assert_eq!(r24.daily[0].cached_read_tokens, 800);
    assert_eq!(r24.daily[0].total_tokens, 1400);
    assert_eq!(r24.daily[0].cache_hit_percent, Some(44));
    let avg_tps = r24.avg_tps.expect("avg_tps");
    assert!((avg_tps - (400.0 / 1.7)).abs() < 0.01);
    assert_eq!(r24.avg_ttft_ms, Some(300.0));

    let r7 = get_usage_report(&db, "7d".to_string()).await.unwrap();
    assert_eq!(r7.total_turns, 2);
    assert_eq!(r7.total_sessions, 2);
    assert_eq!(r7.total_tokens, 2100);
    assert_eq!(r7.by_agent.len(), 2);
    assert_eq!(r7.top_sessions[0].session_title, "Session One");
    assert_eq!(r7.top_sessions[0].project_name.as_deref(), Some("Helix"));

    let r30 = get_usage_report(&db, "30d".to_string()).await.unwrap();
    assert_eq!(r30.total_turns, 3);
    assert_eq!(r30.total_tokens, 2500);

    let r_all = get_usage_report(&db, "all".to_string()).await.unwrap();
    assert_eq!(r_all.total_turns, 4);
    assert_eq!(r_all.total_tokens, 2650);
    assert_eq!(r_all.daily.len(), 4);
}

#[tokio::test]
async fn usage_report_cache_share_handles_cached_reads_above_input() {
    let db = init_memory_db().await.unwrap();
    let session = create_session(&db, None, "Cache Share Session".to_string(), None)
        .await
        .unwrap();
    let now = Utc::now().to_rfc3339();

    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: session.id.clone(),
            project_id: None,
            agent_connection_id: Some("a1".to_string()),
            agent_name: Some("OMP".to_string()),
            model_id: Some("kimi-k2.7".to_string()),
            steps: 2,
            llm_ms: 1000,
            tool_ms: 100,
            ttft_ms: Some(200),
            input_tokens: 1000,
            output_tokens: 500,
            cached_read_tokens: 8000,
            total_tokens: 9500,
            context_used: None,
            context_size: None,
            created_at: Some(now.clone()),
        },
    )
    .await
    .unwrap();

    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: session.id.clone(),
            project_id: None,
            agent_connection_id: Some("a1".to_string()),
            agent_name: Some("OMP".to_string()),
            model_id: Some("kimi-k2.7".to_string()),
            steps: 1,
            llm_ms: 500,
            tool_ms: 0,
            ttft_ms: Some(100),
            input_tokens: 500,
            output_tokens: 100,
            cached_read_tokens: 500,
            total_tokens: 1100,
            context_used: None,
            context_size: None,
            created_at: Some(now),
        },
    )
    .await
    .unwrap();

    let report = get_usage_report(&db, "all".to_string()).await.unwrap();
    assert_eq!(report.input_tokens, 1500);
    assert_eq!(report.output_tokens, 600);
    assert_eq!(report.cached_read_tokens, 8500);
    assert_eq!(report.total_tokens, 10600);
    assert_eq!(report.cache_hit_percent, Some(85));
    assert_eq!(report.by_agent.len(), 1);
    assert_eq!(report.by_agent[0].input_tokens, 1500);
    assert_eq!(report.by_agent[0].output_tokens, 600);
    assert_eq!(report.by_agent[0].cached_read_tokens, 8500);
    assert_eq!(report.by_agent[0].total_tokens, 10600);
    assert_eq!(report.by_agent[0].cache_hit_percent, Some(85));
    assert_eq!(report.daily.len(), 1);
    assert_eq!(report.daily[0].input_tokens, 1500);
    assert_eq!(report.daily[0].output_tokens, 600);
    assert_eq!(report.daily[0].cached_read_tokens, 8500);
    assert_eq!(report.daily[0].total_tokens, 10600);
    assert_eq!(report.daily[0].cache_hit_percent, Some(85));
}

#[tokio::test]
async fn get_session_stats_aggregates_turns_and_latest_context() {
    let db = init_memory_db().await.unwrap();
    let s1 = create_session(&db, None, "Stats Session".to_string(), None)
        .await
        .unwrap();
    let s_empty = create_session(&db, None, "Empty Session".to_string(), None)
        .await
        .unwrap();

    let empty_stats = get_session_stats(&db, s_empty.id.clone()).await.unwrap();
    assert_eq!(empty_stats.turns, 0);
    assert_eq!(empty_stats.steps, 0);
    assert_eq!(empty_stats.total_tokens, 0);
    assert_eq!(empty_stats.context_used, None);
    assert_eq!(empty_stats.context_size, None);
    assert_eq!(empty_stats.last_compacted_at, None);

    let t1 = (Utc::now() - Duration::minutes(10)).to_rfc3339();
    let t2 = Utc::now().to_rfc3339();

    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: s1.id.clone(),
            project_id: None,
            agent_connection_id: Some("a1".to_string()),
            agent_name: Some("OMP".to_string()),
            model_id: Some("model-1".to_string()),
            steps: 2,
            llm_ms: 1200,
            tool_ms: 300,
            ttft_ms: Some(250),
            input_tokens: 500,
            output_tokens: 150,
            cached_read_tokens: 200,
            total_tokens: 650,
            context_used: Some(5000),
            context_size: Some(200000),
            created_at: Some(t1),
        },
    )
    .await
    .unwrap();

    record_turn_metric(
        &db,
        TurnMetricInput {
            session_id: s1.id.clone(),
            project_id: None,
            agent_connection_id: Some("a1".to_string()),
            agent_name: Some("OMP".to_string()),
            model_id: Some("model-1".to_string()),
            steps: 3,
            llm_ms: 1800,
            tool_ms: 400,
            ttft_ms: Some(350),
            input_tokens: 700,
            output_tokens: 250,
            cached_read_tokens: 400,
            total_tokens: 950,
            context_used: Some(12000),
            context_size: Some(200000),
            created_at: Some(t2),
        },
    )
    .await
    .unwrap();

    let stats = get_session_stats(&db, s1.id.clone()).await.unwrap();
    assert_eq!(stats.turns, 2);
    assert_eq!(stats.steps, 5);
    assert_eq!(stats.llm_ms, 3000);
    assert_eq!(stats.tool_ms, 700);
    assert_eq!(stats.ttft_sum_ms, 600);
    assert_eq!(stats.ttft_count, 2);
    assert_eq!(stats.input_tokens, 1200);
    assert_eq!(stats.output_tokens, 400);
    assert_eq!(stats.cached_read_tokens, 600);
    assert_eq!(stats.total_tokens, 1600);
    assert_eq!(stats.context_used, Some(12000));
    assert_eq!(stats.context_size, Some(200000));
    assert_eq!(stats.last_compacted_at, None);

    async fn insert_compaction_message(
        db: &helix_core::db::Db,
        id: &str,
        session_id: &str,
        status: &str,
        created_at: &str,
    ) {
        sqlx::query(
            "INSERT INTO messages
                (id, session_id, role, content, attachments, visibility, metadata_json, created_at)
             VALUES (?, ?, 'compaction', ?, '[]', 'visible', NULL, ?)",
        )
        .bind(id)
        .bind(session_id)
        .bind(json!({ "compactionId": id, "status": status }).to_string())
        .bind(created_at)
        .execute(db)
        .await
        .expect("insert compaction message");
    }

    // Failed compactions do not count as the last successful compaction.
    insert_compaction_message(
        &db,
        "comp-failed-old",
        &s1.id,
        "failed",
        "2026-01-01T00:00:00Z",
    )
    .await;
    let stats = get_session_stats(&db, s1.id.clone()).await.unwrap();
    assert_eq!(stats.last_compacted_at, None);

    insert_compaction_message(
        &db,
        "comp-completed-1",
        &s1.id,
        "completed",
        "2026-01-02T00:00:00Z",
    )
    .await;
    insert_compaction_message(
        &db,
        "comp-failed-new",
        &s1.id,
        "failed",
        "2026-01-03T00:00:00Z",
    )
    .await;
    let stats = get_session_stats(&db, s1.id.clone()).await.unwrap();
    assert_eq!(
        stats.last_compacted_at.as_deref(),
        Some("2026-01-02T00:00:00Z")
    );

    insert_compaction_message(
        &db,
        "comp-completed-2",
        &s1.id,
        "COMPLETED",
        "2026-01-04T00:00:00Z",
    )
    .await;
    let stats = get_session_stats(&db, s1.id.clone()).await.unwrap();
    assert_eq!(
        stats.last_compacted_at.as_deref(),
        Some("2026-01-04T00:00:00Z")
    );
}
