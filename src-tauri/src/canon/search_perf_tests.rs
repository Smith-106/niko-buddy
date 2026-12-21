use super::*;
use crate::canon::types::EdgeKind;
use std::time::Instant;

fn synthetic_fts(n: usize, seed: usize) -> Vec<RecallItem> {
    (0..n)
        .map(|r| {
            let j = (r * 37 + seed * 11) % 400;
            RecallItem::new(
                format!("ent-{j:03}"),
                RecallSource::Fts,
                r,
                1.0,
                Some(((j * 7) % 300) as i32),
            )
        })
        .collect()
}

fn synthetic_vector(n: usize, seed: usize) -> Vec<RecallItem> {
    (0..n)
        .map(|r| {
            let j = (r * 53 + seed * 29) % 400;
            RecallItem::new(
                format!("ent-{j:03}"),
                RecallSource::Vector,
                r,
                1.0,
                Some(((j * 17) % 300) as i32),
            )
        })
        .collect()
}

/// 查询延迟基线：fuse → decay → sort → topK 全链路。
///
/// 基线实测（2026-08-22，dev 机，cargo test 默认 debug 构建）：
/// ≈ 350–450 µs/op（200+200 召回，top_k=50）。预算 2,000 µs ≈ 5× 实测
/// 上限，拦截量级劣化（如误引入 O(n²) 路径）；release 构建预期低一个量级。
#[test]
fn perf_engine_search_latency_baseline() {
    let engine = CanonSearchEngine::default();
    let fts = synthetic_fts(200, 1);
    let vector = synthetic_vector(200, 2);
    // warmup（页缓存/分支预测）
    for i in 0..20 {
        let _ = engine.search(&fts, &vector, Some(150 + i), 50);
    }
    let runs = 400usize;
    let t0 = Instant::now();
    for i in 0..runs {
        let _ = engine.search(&fts, &vector, Some((100 + i % 200) as i32), 50);
    }
    let per_op_us = t0.elapsed().as_secs_f64() * 1e6 / runs as f64;
    const BUDGET_US: f64 = 2_000.0;
    assert!(
        per_op_us < BUDGET_US,
        "search latency {per_op_us:.1}us/op exceeds baseline budget {BUDGET_US}us"
    );
    println!("perf_engine_search: {per_op_us:.1}us/op (budget {BUDGET_US}us)");
}

/// 物化邻接表 BFS 延迟基线：2,000 节点主链 + 500 条旁路跳边，
/// depth=3 从全部起点各遍历一次（图构建成本不计入延迟口径）。
#[test]
fn perf_bfs_adjacency_materialized_baseline() {
    let mut edges: Vec<CanonEdge> = (0..2000usize)
        .map(|i| {
            CanonEdge::new(
                format!("chain{i}"),
                format!("n{i:04}"),
                format!("n{:04}", (i + 1) % 2000),
                "next",
                EdgeKind::WorldFact,
            )
        })
        .collect();
    edges.extend((0..500usize).map(|i| {
        CanonEdge::new(
            format!("skip{i}"),
            format!("n{i:04}"),
            format!("n{:04}", (i + 7) % 2000),
            "foreshadow",
            EdgeKind::WorldFact,
        )
    }));
    let g = CanonGraph::from_edges(&edges);
    assert_eq!(g.node_count(), 2000);
    assert_eq!(g.edge_count(), 2500);

    let starts: Vec<String> = (0..2000usize).map(|i| format!("n{i:04}")).collect();
    // warmup
    for s in starts.iter().take(50) {
        let _ = g.bfs_depth(s, 3);
    }
    let t0 = Instant::now();
    for s in &starts {
        let reach = g.bfs_depth(s, 3);
        assert!(!reach.is_empty());
    }
    let total_ms = t0.elapsed().as_millis();
    const BUDGET_MS: u128 = 500;
    assert!(
        total_ms < BUDGET_MS,
        "2000x bfs_depth(depth=3) took {total_ms}ms, exceeds budget {BUDGET_MS}ms"
    );
    println!("perf_bfs_adjacency: 2000 traversals in {total_ms}ms (budget {BUDGET_MS}ms)");
}

#[test]
fn bfs_depth_with_budget_handles_timeout_and_node_limit_truncation() {
    let edges = vec![
        CanonEdge::new("e1", "n0", "n1", "rel", EdgeKind::WorldFact),
        CanonEdge::new("e2", "n1", "n2", "rel", EdgeKind::WorldFact),
        CanonEdge::new("e3", "n2", "n3", "rel", EdgeKind::WorldFact),
        CanonEdge::new("e4", "n3", "n4", "rel", EdgeKind::WorldFact),
    ];
    let g = CanonGraph::from_edges(&edges);

    // 1) 充裕 500ms 默认预算完整返回全部节点
    let full = g.bfs_depth_with_budget("n0", 4, None, None);
    assert!(!full.truncated);
    assert_eq!(full.truncation_reason, None);
    assert_eq!(full.nodes, vec!["n0", "n1", "n2", "n3", "n4"]);

    // 2) 0ms 时间预算触发降级并给出非空截断原因
    let zero_budget = g.bfs_depth_with_budget("n0", 4, Some(0), None);
    assert!(zero_budget.truncated);
    assert!(zero_budget
        .truncation_reason
        .as_deref()
        .is_some_and(|r| !r.is_empty() && r.contains("0ms")));
    assert_eq!(zero_budget.nodes, vec!["n0"]);

    // 3) 注入中途超时：先扩展 1 步，随后超时截断保留已访问节点
    let mut checks = 0usize;
    let partial_timeout = g.bfs_depth_with_budget_hook("n0", 4, Some(500), None, || {
        checks += 1;
        checks > 1
    });
    assert!(partial_timeout.truncated);
    assert!(partial_timeout
        .truncation_reason
        .as_deref()
        .is_some_and(|r| r.contains("500ms")));
    assert_eq!(partial_timeout.nodes, vec!["n0", "n1"]);

    // 4) 节点上限限流触发截断
    let capped = g.bfs_depth_with_budget("n0", 4, Some(500), Some(2));
    assert!(capped.truncated);
    assert!(capped
        .truncation_reason
        .as_deref()
        .is_some_and(|r| r.contains("node limit (2)")));
    assert_eq!(capped.nodes, vec!["n0", "n1"]);
}

#[test]
fn def_w2_066_extract_id_chapter_archived_skips_corrupt_and_empty_ids() {
    use arrow_array::{ArrayRef, RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    assert_eq!(
        extract_id_chapter_archived(CanonFtsTable::Entities, "{not valid json"),
        None
    );
    assert_eq!(
        extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"canonical_name":"no-id"}"#),
        None
    );
    assert_eq!(
        extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"id":""}"#),
        None
    );
    assert_eq!(
        extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"id":"   "}"#),
        None
    );
    assert_eq!(
        extract_id_chapter_archived(
            CanonFtsTable::Entities,
            r#"{"id":"e1","first_seen_chapter":4,"archived":true}"#,
        ),
        Some(("e1".to_string(), Some(4), true))
    );

    // Verify collect_fts_recall_items drops corrupt & empty-id rows instead of polluting RRF
    let schema = Arc::new(Schema::new(vec![
        Field::new("data", DataType::Utf8, false),
        Field::new("_score", DataType::Float32, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![
                "{corrupt json",
                r#"{"id":"","first_seen_chapter":1}"#,
                r#"{"id":"ent-good","first_seen_chapter":2}"#,
            ])) as ArrayRef,
            Arc::new(Float32Array::from(vec![Some(1.0), Some(1.0), Some(2.5)])) as ArrayRef,
        ],
    )
    .unwrap();
    let items = collect_fts_recall_items(CanonFtsTable::Entities, &[batch], 10);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "ent-good");
    assert_eq!(items[0].reference_chapter, Some(2));
}

#[tokio::test]
async fn def_w2_047_050_065_legacy_null_probe_append_and_version_bypass_cache() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    use crate::canon::search_io::{
        append_legacy_null_fts_matches, cached_meta_entry_for_test, clear_meta_cache_for_test,
    };
    use arrow_array::{ArrayRef, RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!(
        "canon-search-def-w2-047-050-065-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let db_key = format!("{}/def-w2-047-050-065", db_path(&pp));
    let search = CanonSearch::open(&pp).await.unwrap();

    // 1) Table WITHOUT `fts_text` column: probe & append must return Err and NOT poison meta cache
    let schema_no_fts = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("data", DataType::Utf8, false),
    ]));
    let batch_no_fts = RecordBatch::try_new(
        schema_no_fts,
        vec![
            Arc::new(StringArray::from(vec!["e1"])) as ArrayRef,
            Arc::new(StringArray::from(vec![r#"{"id":"e1"}"#])) as ArrayRef,
        ],
    )
    .unwrap();
    let tbl_no_fts = search
        .connection()
        .create_table("legacy_no_fts_col", vec![batch_no_fts])
        .execute()
        .await
        .unwrap();
    clear_meta_cache_for_test(&db_key, "legacy_no_fts_col");

    let probe_err =
        table_has_legacy_null_fts_text(&db_key, &tbl_no_fts, "legacy_no_fts_col", Some(7))
            .await
            .expect_err("probe on table missing fts_text must return Err");
    assert!(
        probe_err.contains("legacy null fts_text probe"),
        "got: {probe_err}"
    );
    assert_eq!(
        cached_meta_entry_for_test(&db_key, "legacy_no_fts_col"),
        None,
        "failed probe must NEVER cache Some(false) or poison CANON_SEARCH_TABLE_META_CACHE"
    );

    let mut out = Vec::new();
    let append_err = append_legacy_null_fts_matches(
        &tbl_no_fts,
        CanonFtsTable::Entities,
        "e1",
        false,
        5,
        &mut out,
    )
    .await
    .expect_err("append_legacy_null_fts_matches must propagate query errors");
    assert!(
        append_err.contains("legacy null fts match"),
        "got: {append_err}"
    );

    // 2) DEF-W2-065: Table WITH `fts_text` column, called with `version = None` must bypass meta cache (no version=0 entry!)
    let schema_with_fts = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("data", DataType::Utf8, false),
        Field::new("fts_text", DataType::Utf8, true),
    ]));
    let batch_with_fts = RecordBatch::try_new(
        schema_with_fts,
        vec![
            Arc::new(StringArray::from(vec!["e2"])) as ArrayRef,
            Arc::new(StringArray::from(vec![r#"{"id":"e2"}"#])) as ArrayRef,
            Arc::new(StringArray::from(vec![Some("林渊")])) as ArrayRef,
        ],
    )
    .unwrap();
    let tbl_with_fts = search
        .connection()
        .create_table("with_fts_col", vec![batch_with_fts])
        .execute()
        .await
        .unwrap();
    clear_meta_cache_for_test(&db_key, "with_fts_col");

    let has_null = table_has_legacy_null_fts_text(&db_key, &tbl_with_fts, "with_fts_col", None)
        .await
        .expect("probe with version=None succeeds");
    assert!(!has_null);
    assert_eq!(
        cached_meta_entry_for_test(&db_key, "with_fts_col"),
        None,
        "version=None must bypass table meta cache and never write a version=0 entry"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
