use super::*;
// M1-2：仅单测引用的评分叶子经新路径直引（search.rs 回引收窄保零警告）。
use crate::canon::search_scoring::{chapter_distance, rrf_contribution};
use crate::canon::types::EdgeKind;
use arrow_array::{ArrayRef, FixedSizeListArray, Int32Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema};
use std::sync::Arc;

fn fts(id: &str, rank: usize, ch: Option<i32>) -> RecallItem {
    RecallItem::new(id, RecallSource::Fts, rank, 1.0, ch)
}
fn vec_(id: &str, rank: usize, ch: Option<i32>) -> RecallItem {
    RecallItem::new(id, RecallSource::Vector, rank, 1.0, ch)
}

#[test]
fn recall_and_fused_accept_snake_and_camel_spellings() {
    // 四-5：读侧双拼写兼容（主名 snake；camel 经 alias）。
    let snake: RecallItem = serde_json::from_str(
        r#"{"id":"a","source":"fts","rank":0,"raw_score":0.5,"reference_chapter":3}"#,
    )
    .unwrap();
    let camel: RecallItem = serde_json::from_str(
        r#"{"id":"a","source":"fts","rank":0,"rawScore":0.5,"referenceChapter":3}"#,
    )
    .unwrap();
    assert_eq!(snake, camel);
    let fused: FusedResult = serde_json::from_str(
        r#"{"id":"a","fusionScore":1.0,"decayedScore":0.5,"ftsRank":0,"vectorRank":1,"chapterDistance":2}"#,
    )
    .unwrap();
    assert_eq!(fused.fusion_score, 1.0);
    assert_eq!(fused.chapter_distance, 2);
}

// ── RRF 融合 ──

#[test]
fn rrf_contribution_formula() {
    // rank_const=1: 1/(1+rank)
    assert!((rrf_contribution(1.0, 0) - 1.0).abs() < 1e-9);
    assert!((rrf_contribution(1.0, 1) - 0.5).abs() < 1e-9);
    assert!((rrf_contribution(1.0, 2) - (1.0 / 3.0)).abs() < 1e-9);
    // 与 TS 侧 K=60 对照：rank_const=60 时 1/(60+0)=0.01667 ≈ 1/61
    assert!((rrf_contribution(60.0, 0) - (1.0 / 60.0)).abs() < 1e-9);
}

#[test]
fn rrf_fuse_sums_cross_source() {
    let fts = vec![fts("a", 0, None), fts("b", 1, None)];
    let vecs = vec![vec_("a", 0, None), vec_("c", 2, None)];
    let acc = rrf_fuse(1.0, &fts, &vecs);
    // a: 1/(1+0) + 1/(1+0) = 2.0
    let a = acc.get("a").unwrap();
    assert!((a.fusion_score - 2.0).abs() < 1e-9);
    assert_eq!(a.fts_rank, Some(0));
    assert_eq!(a.vector_rank, Some(0));
    // b: 仅 fts rank 1 → 0.5
    assert!((acc.get("b").unwrap().fusion_score - 0.5).abs() < 1e-9);
    // c: 仅 vec rank 2 → 1/3
    assert!((acc.get("c").unwrap().fusion_score - (1.0 / 3.0)).abs() < 1e-9);
    assert_eq!(acc.len(), 3, "dedup by id");
}

#[test]
fn rrf_fuse_empty_inputs() {
    assert!(rrf_fuse(1.0, &[], &[]).is_empty());
}

// ── 窗口衰减 ──

#[test]
fn decay_formula_and_monotone() {
    let cfg = SearchConfig {
        decay_alpha: 0.1,
        decay_beta: 1.0,
        ..Default::default()
    };
    // d=0 → 1.0
    assert!((decay(0, cfg.decay_alpha, cfg.decay_beta) - 1.0).abs() < 1e-9);
    // d=10, α=0.1, β=1 → 1/(1+1)=0.5
    assert!((decay(10, cfg.decay_alpha, cfg.decay_beta) - 0.5).abs() < 1e-9);
    // 单调不增
    let mut prev = f64::INFINITY;
    for d in 0..50 {
        let w = decay(d, cfg.decay_alpha, cfg.decay_beta);
        assert!(w <= prev + 1e-12, "decay must be non-increasing at d={d}");
        prev = w;
    }
    // α=0 → 恒 1.0
    assert!((decay(100, 0.0, 1.0) - 1.0).abs() < 1e-9);
}

#[test]
fn decay_beta_power() {
    // β=2: 1/(1+0.1*10)^2 = 1/4 = 0.25
    assert!((decay(10, 0.1, 2.0) - 0.25).abs() < 1e-9);
}

#[test]
fn chapter_distance_logic() {
    assert_eq!(chapter_distance(Some(10), Some(3)), 7);
    assert_eq!(chapter_distance(Some(3), Some(10)), 7);
    assert_eq!(chapter_distance(None, Some(10)), 0);
    assert_eq!(chapter_distance(Some(10), None), 0);
}

// ── 搜索引擎 ──

#[test]
fn engine_search_orders_by_decayed_score() {
    let engine = CanonSearchEngine::new(SearchConfig {
        rrf_rank_const: 1.0,
        decay_alpha: 0.1,
        decay_beta: 1.0,
        ..Default::default()
    });
    let fts = vec![fts("near", 0, Some(10)), fts("far", 1, Some(1))];
    let vecs = vec![vec_("far", 0, Some(1))];
    let r = engine.search(&fts, &vecs, Some(10), 10);
    // near: fts rank0 (1.0) + no vec; decay d=0 → 1.0
    // far: fts rank1 (0.5) + vec rank0 (1.0) = 1.5; decay d=9 → 1.5/(1+0.9)=0.789
    assert_eq!(r[0].id, "near");
    assert!(r[0].decayed_score > r[1].decayed_score);
}

#[test]
fn engine_search_topk_truncates() {
    let engine = CanonSearchEngine::default();
    let fts: Vec<RecallItem> = (0..5).map(|i| fts(&format!("e{i}"), i, None)).collect();
    let r = engine.search(&fts, &[], None, 3);
    assert_eq!(r.len(), 3);
    // 降序：rank0 最高分
    assert_eq!(r[0].id, "e0");
}

#[test]
fn engine_search_with_temporal_proximity_none_matches_default_search() {
    let engine = CanonSearchEngine::default();
    let fts_items = vec![fts("e1", 0, Some(9)), fts("e2", 1, Some(2))];
    let vec_items = vec![vec_("e2", 0, Some(2))];
    let base = engine.search(&fts_items, &vec_items, Some(10), 5);
    let opt = engine.search_with_temporal_proximity(
        &fts_items,
        &vec_items,
        None,
        Some(10),
        None,
        None,
        5,
    );
    assert_eq!(base, opt);
}

#[test]
fn engine_search_with_temporal_proximity_discounts_invalidated_and_zeros_retracted() {
    let engine = CanonSearchEngine::default();
    let mut active_edge = CanonEdge::new("active-1", "hero", "jade", "holds", EdgeKind::WorldFact);
    active_edge.valid_at = Some(8);
    active_edge.source_chapter = Some(8);

    let mut invalidated_edge = CanonEdge::new(
        "story-inv-1",
        "hero",
        "old-sword",
        "holds",
        EdgeKind::WorldFact,
    );
    invalidated_edge.valid_at = Some(8);
    invalidated_edge.source_chapter = Some(8);
    crate::canon::bitemporal::invalidate_in_story(&mut invalidated_edge, 9).unwrap();

    let mut retracted_edge = CanonEdge::new(
        "retracted-1",
        "hero",
        "retcon",
        "holds",
        EdgeKind::WorldFact,
    );
    retracted_edge.valid_at = Some(9);
    retracted_edge.source_chapter = Some(9);
    assert!(crate::canon::bitemporal::retract_transaction(
        &mut retracted_edge,
        2_000
    ));

    let mut edge_map = HashMap::new();
    edge_map.insert(active_edge.id.clone(), active_edge);
    edge_map.insert(invalidated_edge.id.clone(), invalidated_edge);
    edge_map.insert(retracted_edge.id.clone(), retracted_edge);

    let fts_items = vec![
        fts("edge::retracted-1", 0, Some(9)),
        fts("edge::story-inv-1", 1, Some(8)),
        fts("edge::active-1", 2, Some(8)),
        fts("entity::hero", 3, Some(10)),
    ];
    let ranked = engine.search_with_temporal_proximity(
        &fts_items,
        &[],
        Some(&edge_map),
        Some(10),
        None,
        None,
        10,
    );
    let by_id: HashMap<&str, &FusedResult> = ranked.iter().map(|r| (r.id.as_str(), r)).collect();

    assert_eq!(by_id["edge::retracted-1"].decayed_score, 0.0);
    assert!(by_id["edge::active-1"].decayed_score > by_id["edge::story-inv-1"].decayed_score);
    assert!(by_id["edge::story-inv-1"].decayed_score > 0.0);
    assert!(by_id["entity::hero"].decayed_score > 0.0);
}

// ── 查询缓存 ──

fn key(rev: u64) -> CacheKey {
    CacheKey {
        filter_canonical: "{\"known_by\":\"alice\"}".into(),
        at_chapter: Some(5),
        canon_revision: rev,
    }
}

#[test]
fn cache_hit_idempotent() {
    let mut cache = CanonQueryCache::new(8);
    let val = vec![FusedResult {
        id: "x".into(),
        fusion_score: 1.0,
        decayed_score: 1.0,
        fts_rank: Some(0),
        vector_rank: None,
        chapter_distance: 0,
    }];
    cache.put(key(1), val.clone());
    // 重复 get 幂等
    let g1 = cache.get(&key(1)).unwrap();
    let g2 = cache.get(&key(1)).unwrap();
    assert_eq!(g1, g2);
    assert_eq!(g1, val);
}

#[test]
fn cache_miss_on_revision_bump() {
    let mut cache = CanonQueryCache::new(8);
    cache.put(key(1), vec![]);
    assert!(cache.get(&key(1)).is_some(), "same revision = hit");
    assert!(
        cache.get(&key(2)).is_none(),
        "different revision = invalidated (miss)"
    );
}

#[test]
fn cache_fifo_eviction() {
    let mut cache = CanonQueryCache::new(2);
    let mut k1 = key(1);
    k1.filter_canonical = "a".into();
    let mut k2 = key(1);
    k2.filter_canonical = "b".into();
    let mut k3 = key(1);
    k3.filter_canonical = "c".into();
    cache.put(k1.clone(), vec![]);
    cache.put(k2.clone(), vec![]);
    cache.put(k3.clone(), vec![]);
    assert!(cache.get(&k1).is_none(), "FIFO evicts earliest");
    assert!(cache.get(&k2).is_some());
    assert!(cache.get(&k3).is_some());
    assert_eq!(cache.len(), 2);
}

#[test]
fn canonical_filter_key_stable() {
    let f = CanonEdgeFilter {
        known_by: Some("alice".into()),
        valid_at_chapter: Some(5),
        edge_kinds: Some(vec![EdgeKind::WorldFact]),
        ..Default::default()
    };
    let k1 = canonical_filter_key(&f);
    let k2 = canonical_filter_key(&f);
    assert_eq!(k1, k2, "stable for equal filters");
    assert!(k1.contains("alice"));
}

// ── 分词器裁决 ──

#[test]
fn tokenizer_verdict_built_in_when_within_tolerance() {
    // custom=0.90, jieba=0.92, tol=0.05 → threshold=0.874 → 0.90≥0.874 → BuiltIn
    assert_eq!(
        tokenizer_verdict(0.90, 0.92, 0.05),
        TokenizerChoice::BuiltIn
    );
}

#[test]
fn tokenizer_verdict_jieba_when_degraded() {
    // custom=0.60, jieba=0.92, tol=0.05 → threshold=0.874 → 0.60<0.874 → Jieba
    assert_eq!(tokenizer_verdict(0.60, 0.92, 0.05), TokenizerChoice::Jieba);
}

#[test]
fn tokenizer_verdict_exact_boundary() {
    // custom == threshold → BuiltIn (>=)
    assert_eq!(
        tokenizer_verdict(0.874, 0.92, 0.05),
        TokenizerChoice::BuiltIn
    );
    assert_eq!(tokenizer_verdict(0.873, 0.92, 0.05), TokenizerChoice::Jieba);
}

// ── 图遍历 ──

fn edge(id: &str, s: &str, t: &str) -> CanonEdge {
    CanonEdge::new(id, s, t, "rel", EdgeKind::WorldFact)
}

#[test]
fn graph_bfs_depth_3() {
    // a→b→c→d→e（链）
    let edges = vec![
        edge("e1", "a", "b"),
        edge("e2", "b", "c"),
        edge("e3", "c", "d"),
        edge("e4", "d", "e"),
    ];
    let g = CanonGraph::from_edges(&edges);
    // depth=3 from a: a(0), b(1), c(2), d(3)；e(4) 超出
    let reach = g.bfs_depth("a", 3);
    assert_eq!(
        reach,
        vec!["a".to_string(), "b".into(), "c".into(), "d".into()]
    );
}

#[test]
fn graph_bfs_unknown_start_empty() {
    let g = CanonGraph::from_edges(&[edge("e1", "a", "b")]);
    assert!(g.bfs_depth("zzz", 3).is_empty());
}

#[test]
fn graph_bfs_cycle_safe() {
    // a→b→a（自环式环）
    let edges = vec![edge("e1", "a", "b"), edge("e2", "b", "a")];
    let g = CanonGraph::from_edges(&edges);
    let reach = g.bfs_depth("a", 3);
    assert!(reach.contains(&"a".to_string()));
    assert!(reach.contains(&"b".to_string()));
    assert_eq!(reach.len(), 2, "no infinite loop on cycle");
}

#[test]
fn graph_connected_components() {
    // 两个连通分量：{a,b,c} 与 {x,y}
    let edges = vec![
        edge("e1", "a", "b"),
        edge("e2", "b", "c"),
        edge("e3", "x", "y"),
    ];
    let g = CanonGraph::from_edges(&edges);
    let comps = g.connected_components();
    assert_eq!(comps.len(), 2);
    assert!(comps
        .iter()
        .any(|c| c == &vec!["a".to_string(), "b".to_string(), "c".to_string()]));
    assert!(comps
        .iter()
        .any(|c| c == &vec!["x".to_string(), "y".to_string()]));
}

#[test]
fn graph_topo_sort_dag() {
    // a→b→c（DAG）
    let edges = vec![edge("e1", "a", "b"), edge("e2", "b", "c")];
    let g = CanonGraph::from_edges(&edges);
    let order = g.topo_sort().expect("DAG has topo order");
    let pos = |id: &str| order.iter().position(|x| x == id).unwrap();
    assert!(pos("a") < pos("b"));
    assert!(pos("b") < pos("c"));
}

#[test]
fn graph_topo_sort_cycle_returns_err() {
    let edges = vec![edge("e1", "a", "b"), edge("e2", "b", "a")];
    let g = CanonGraph::from_edges(&edges);
    assert!(g.topo_sort().is_err());
}

#[test]
fn graph_node_edge_counts() {
    let g = CanonGraph::from_edges(&[edge("e1", "a", "b"), edge("e2", "b", "c")]);
    assert_eq!(g.node_count(), 3);
    assert_eq!(g.edge_count(), 2);
}

// ── extract_id_and_chapter / sql_like ──

#[test]
fn extract_id_and_chapter_entities() {
    let (id, ch) = extract_id_and_chapter(
        CanonFtsTable::Entities,
        r#"{"id":"e1","first_seen_chapter":7}"#,
    )
    .unwrap();
    assert_eq!(id, "e1");
    assert_eq!(ch, Some(7));
}

#[test]
fn extract_id_and_chapter_episodes() {
    let (id, ch) = extract_id_and_chapter(
        CanonFtsTable::Episodes,
        r#"{"id":"ep1","chapter_number":3}"#,
    )
    .unwrap();
    assert_eq!(id, "ep1");
    assert_eq!(ch, Some(3));
}

#[test]
fn sql_like_escapes_special_chars() {
    let s = sql_like("a'b%c_d");
    // 单引号加倍、% 与 _ 转义、首尾 % 包裹
    assert!(s.contains("''"));
    assert!(s.contains("\\%"));
    assert!(s.contains("\\_"));
    assert!(s.starts_with("'%") && s.ends_with("%'"));
}

// ── LanceDB 集成：FTS 索引路径 + 向量召回 ──

/// 唯一临时项目目录（每测试一个；不清理——沿用 store 模式）。
fn tmp_project() -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("canon-search-test-{}-{}", ts, id));
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[tokio::test]
async fn canon_search_open_rejects_relative_or_uuid_project_path() {
    let uuid_err = CanonSearch::open("508dafa6-8006-4f6a-9219-10a58fb5e14c")
        .await
        .err()
        .expect("bare UUID must be rejected as non-absolute project_path");
    assert!(uuid_err.contains("absolute"), "{uuid_err}");

    let rel_err = CanonSearch::open("relative/project/path")
        .await
        .err()
        .expect("relative path must be rejected before creating DB");
    assert!(rel_err.contains("absolute"), "{rel_err}");
    assert!(
        !std::path::Path::new("508dafa6-8006-4f6a-9219-10a58fb5e14c").exists(),
        "must fail before creating any directory for UUID"
    );
}

#[tokio::test]
async fn canon_search_lancedb_fts_roundtrip() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    // v5 建 canon_entities 表（含 fts_text 列，fts_query 走 Tantivy BM25）
    let schema = Arc::new(Schema::new(vec![
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    db.create_table(
        CANON_TABLE_ENTITIES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let e1 = CanonEntity::new("e1", "character", "Alice", 1);
    let e2 = CanonEntity::new("e2", "character", "Bob", 2);
    let e3 = CanonEntity::new("e3", "character", "Alice Smith", 3);
    let rows = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![
                Some(entity_fts_text(&e1)),
                Some(entity_fts_text(&e2)),
                Some(entity_fts_text(&e3)),
            ])),
            Arc::new(StringArray::from(vec![
                Some(serde_json::to_string(&e1).unwrap()),
                Some(serde_json::to_string(&e2).unwrap()),
                Some(serde_json::to_string(&e3).unwrap()),
            ])),
        ],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    // FTS 索引路径：BM25 召回 + _score
    let hits = search
        .fts_query(CanonFtsTable::Entities, "Alice", 10)
        .await
        .unwrap();
    let ids: Vec<&str> = hits.iter().map(|h| h.id.as_str()).collect();
    assert!(ids.contains(&"e1"), "Alice entity recalled: {ids:?}");
    assert!(ids.contains(&"e3"), "Alice Smith entity recalled: {ids:?}");
    assert!(!ids.contains(&"e2"), "Bob must not be recalled: {ids:?}");
    assert!(hits.iter().all(|h| h.raw_score > 0.0), "BM25 _score > 0");
    assert!(hits.iter().all(|h| h.source == RecallSource::Fts));
    assert!(
        hits.iter()
            .any(|h| h.id == "e1" && h.reference_chapter == Some(1)),
        "reference_chapter from data JSON"
    );
    let reopened_table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let indices = reopened_table.list_indices().await.unwrap();
    assert!(
        indices
            .iter()
            .any(|idx| idx.index_type == IndexType::FTS && idx.columns == vec!["fts_text"]),
        "FTS index built on fts_text column only: {indices:?}"
    );
}

#[tokio::test]
async fn canon_search_lancedb_fts_index_idempotent() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    let schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
    db.create_table(CANON_TABLE_ENTITIES, vec![RecordBatch::new_empty(schema)])
        .execute()
        .await
        .unwrap();
    search
        .ensure_fts_index(CANON_TABLE_ENTITIES, "data")
        .await
        .unwrap();
    // 二次 ensure = no-op（幂等）
    search
        .ensure_fts_index(CANON_TABLE_ENTITIES, "data")
        .await
        .unwrap();
    let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let indices = table.list_indices().await.unwrap();
    assert_eq!(indices.len(), 1, "single FTS index, no duplicate");
    assert_eq!(indices[0].index_type, IndexType::FTS);
}

#[tokio::test]
async fn canon_search_lancedb_vector_roundtrip() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    let dim = 4i32;
    let schema = Arc::new(Schema::new(vec![
        Field::new("data", DataType::Utf8, false),
        Field::new(
            "embedding",
            DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
            false,
        ),
    ]));
    db.create_table(
        CANON_TABLE_ENTITIES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let emb = |vals: &[f32]| -> ArrayRef {
        Arc::new(FixedSizeListArray::new(
            Arc::new(Field::new("item", DataType::Float32, true)),
            dim,
            Arc::new(Float32Array::from(vals.to_vec())),
            None,
        ))
    };
    let rows = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![
                Some(r#"{"id":"v1","first_seen_chapter":1}"#),
                Some(r#"{"id":"v2","first_seen_chapter":2}"#),
            ])),
            // 2 行 × dim=4（单列 FixedSizeListArray）
            emb(&[1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0]),
        ],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    let hits = search
        .vector_query(
            CanonFtsTable::Entities,
            vec![1.0, 0.0, 0.0, 0.0],
            10,
            "embedding",
        )
        .await
        .unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].id, "v1", "nearest embedding first");
    assert!(
        hits[0].raw_score > hits[1].raw_score,
        "raw_score = 1/(1+distance) ordering"
    );
    assert!(hits.iter().all(|h| h.source == RecallSource::Vector));
}

#[test]
fn graph_bfs_uses_true_fifo_shortest_path_not_dfs() {
    // 捷径菱形图：
    //   a -> b -> c -> d（真实最短距离：b=1, c=2, d=3）
    //   a -> z -> y -> b（另一条更长路径：z=1, y=2, b=3）
    // 邻接表排序后 a 的邻居为 ["b", "z"]；若误用 Vec::pop (DFS)，
    // 会先弹 "z" 走 a->z->y->b 把 b 标在 depth=3 处，导致 c、d 被错误剪枝！
    let edges = vec![
        edge("e1", "a", "b"),
        edge("e2", "b", "c"),
        edge("e3", "c", "d"),
        edge("e4", "a", "z"),
        edge("e5", "z", "y"),
        edge("e6", "y", "b"),
    ];
    let g = CanonGraph::from_edges(&edges);
    let reach = g.bfs_depth("a", 3);
    assert!(
        reach.contains(&"c".to_string()),
        "c 距离 2 必须可达: {reach:?}"
    );
    assert!(
        reach.contains(&"d".to_string()),
        "d 距离 3 必须可达: {reach:?}"
    );
}

#[tokio::test]
async fn canon_search_filters_archived_in_fts_like_and_vector_queries() {
    use arrow_array::BooleanArray;

    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    let dim = 4i32;
    let schema = Arc::new(Schema::new(vec![
        Field::new("archived", DataType::Boolean, true),
        Field::new("data", DataType::Utf8, false),
        Field::new(
            "embedding",
            DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
            false,
        ),
    ]));
    db.create_table(
        CANON_TABLE_ENTITIES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let emb = |vals: &[f32]| -> ArrayRef {
        Arc::new(FixedSizeListArray::new(
            Arc::new(Field::new("item", DataType::Float32, true)),
            dim,
            Arc::new(Float32Array::from(vals.to_vec())),
            None,
        ))
    };
    let rows = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(BooleanArray::from(vec![
                Some(false),
                None,
                Some(true),
                Some(false),
            ])),
            Arc::new(StringArray::from(vec![
                Some(r#"{"id":"active-false","type":"character","canonical_name":"Alice","first_seen_chapter":1,"archived":false}"#),
                Some(r#"{"id":"active-null","type":"character","canonical_name":"Alice","first_seen_chapter":2}"#),
                Some(r#"{"id":"phys-archived","type":"character","canonical_name":"Alice","first_seen_chapter":3,"archived":true}"#),
                Some(r#"{"id":"json-archived","type":"character","canonical_name":"Alice","first_seen_chapter":4,"archived":true}"#),
            ])),
            emb(&[
                1.0, 0.0, 0.0, 0.0, // active-false
                0.9, 0.1, 0.0, 0.0, // active-null
                1.0, 0.0, 0.0, 0.0, // phys-archived
                1.0, 0.0, 0.0, 0.0, // json-archived
            ]),
        ],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    let fts_hits = search
        .fts_query(CanonFtsTable::Entities, "Alice", 10)
        .await
        .unwrap();
    let fts_ids: Vec<&str> = fts_hits.iter().map(|h| h.id.as_str()).collect();
    assert!(fts_ids.contains(&"active-false"));
    assert!(fts_ids.contains(&"active-null"));
    assert!(!fts_ids.contains(&"phys-archived"));
    assert!(!fts_ids.contains(&"json-archived"));

    let like_hits = search
        .fts_query_like(CanonFtsTable::Entities, "Alice", 10)
        .await
        .unwrap();
    let like_ids: Vec<&str> = like_hits.iter().map(|h| h.id.as_str()).collect();
    assert!(like_ids.contains(&"active-false"));
    assert!(like_ids.contains(&"active-null"));
    assert!(!like_ids.contains(&"phys-archived"));
    assert!(!like_ids.contains(&"json-archived"));

    let vec_hits = search
        .vector_query(
            CanonFtsTable::Entities,
            vec![1.0, 0.0, 0.0, 0.0],
            10,
            "embedding",
        )
        .await
        .unwrap();
    let vec_ids: Vec<&str> = vec_hits.iter().map(|h| h.id.as_str()).collect();
    assert!(vec_ids.contains(&"active-false"));
    assert!(vec_ids.contains(&"active-null"));
    assert!(!vec_ids.contains(&"phys-archived"));
    assert!(!vec_ids.contains(&"json-archived"));
}

#[test]
fn sql_like_escapes_backslash_before_wildcards_and_quotes() {
    assert_eq!(sql_like(r"a\b"), r"'%a\\b%'");
    assert_eq!(sql_like(r"end\"), r"'%end\\%'");
    assert_eq!(sql_like("100%"), r"'%100\%%'");
    assert_eq!(sql_like("foo_bar"), r"'%foo\_bar%'");
    assert_eq!(sql_like(r"\%_"), r"'%\\\%\_%'");
    assert_eq!(sql_like("O'Brien"), "'%O''Brien%'");
}

#[tokio::test]
async fn canon_search_lancedb_fts_query_like_handles_backslashes_and_wildcards() {
    use arrow_array::BooleanArray;

    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    let schema = Arc::new(Schema::new(vec![
        Field::new("archived", DataType::Boolean, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    db.create_table(
        CANON_TABLE_ENTITIES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let rows = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(BooleanArray::from(vec![Some(false); 10])),
            Arc::new(StringArray::from(vec![
                None,
                None,
                None,
                None,
                Some("a\\b"),
                Some("ab"),
                Some("aXb"),
                None,
                None,
                None,
            ])),
            Arc::new(StringArray::from(vec![
                Some(r#"{"id":"pct-hit","type":"character","canonical_name":"100%","first_seen_chapter":1}"#),
                Some(r#"{"id":"pct-decoy","type":"character","canonical_name":"1000","first_seen_chapter":1}"#),
                Some(r#"{"id":"us-hit","type":"character","canonical_name":"foo_bar","first_seen_chapter":1}"#),
                Some(r#"{"id":"us-decoy","type":"character","canonical_name":"fooXbar","first_seen_chapter":1}"#),
                Some(r#"{"id":"raw:a\\b","type":"character","canonical_name":"a\\b","first_seen_chapter":1}"#),
                Some(r#"{"id":"raw:ab","type":"character","canonical_name":"ab","first_seen_chapter":1}"#),
                Some(r#"{"id":"raw:aXb","type":"character","canonical_name":"aXb","first_seen_chapter":1}"#),
                Some(r#"{"id":"raw:end\\","type":"character","canonical_name":"end\\","first_seen_chapter":1}"#),
                Some(r#"{"id":"raw:end%","type":"character","canonical_name":"end%","first_seen_chapter":1}"#),
                Some(r#"{"id":"quote-hit","type":"character","canonical_name":"O'Brien","first_seen_chapter":1}"#),
            ])),
        ],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    let pct_hits: Vec<String> = search
        .fts_query_like(CanonFtsTable::Entities, "100%", 10)
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert_eq!(pct_hits, ["pct-hit"]);

    let us_hits: Vec<String> = search
        .fts_query_like(CanonFtsTable::Entities, "foo_bar", 10)
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert_eq!(us_hits, ["us-hit"]);

    let mid_bs_hits: Vec<String> = search
        .fts_query_like(CanonFtsTable::Entities, "a\\b", 10)
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert_eq!(mid_bs_hits, ["raw:a\\b"]);

    let trailing_bs_hits: Vec<String> = search
        .fts_query_like(CanonFtsTable::Entities, "end\\", 10)
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert_eq!(trailing_bs_hits, ["raw:end\\"]);

    let quote_hits: Vec<String> = search
        .fts_query_like(CanonFtsTable::Entities, "O'Brien", 10)
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert_eq!(quote_hits, ["quote-hit"]);
}

#[tokio::test]
async fn canon_search_fail_closed_rejects_corrupt_json_even_if_containing_known_by_or_digest() {
    assert!(!row_matches_safe_fts(
        CanonFtsTable::Entities,
        r#"{"id":"bad","canonical_name":"Alice"#,
        "Alice"
    ));
    assert!(!row_matches_safe_fts(
        CanonFtsTable::Edges,
        r#"corrupt known_by secret_leak digest_leak"#,
        "secret_leak"
    ));
    assert!(!row_matches_safe_fts(
        CanonFtsTable::Episodes,
        r#"{"id":"ep-bad","digest":"digest_leak"}"#,
        "digest_leak"
    ));

    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    let schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
    db.create_table(
        CANON_TABLE_EDGES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();
    let valid_edge = CanonEdge::new("edge-ok", "alice", "bob", "trusts", EdgeKind::WorldFact);
    let rows = RecordBatch::try_new(
        schema,
        vec![Arc::new(StringArray::from(vec![
            Some(r#"corrupt_row known_by secret_leak digest_leak"#),
            Some(r#"{"id":"missing_required_fields","known_by":["secret_leak"],"digest":"digest_leak"}"#),
            Some(serde_json::to_string(&valid_edge).unwrap().as_str()),
        ]))],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    assert!(search
        .fts_query(CanonFtsTable::Edges, "secret_leak", 10)
        .await
        .unwrap()
        .is_empty());
    assert!(search
        .fts_query_like(CanonFtsTable::Edges, "digest_leak", 10)
        .await
        .unwrap()
        .is_empty());
    let ok_hits = search
        .fts_query(CanonFtsTable::Edges, "trusts", 10)
        .await
        .unwrap();
    assert_eq!(ok_hits.len(), 1);
    assert_eq!(ok_hits[0].id, "edge-ok");
}

#[tokio::test]
async fn canon_search_v4_without_fts_text_enforces_f13_and_skips_data_fts_index() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    // v4 表：只有 data 列，无 fts_text 列
    let schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
    db.create_table(
        CANON_TABLE_EDGES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();

    let mut secret_edge =
        CanonEdge::new("edge-secret", "alice", "bob", "knows", EdgeKind::WorldFact);
    secret_edge.known_by = vec!["secret_pov_only".into()];
    secret_edge.digest = "secret_digest_only".into();

    let mut safe_edge = CanonEdge::new(
        "edge-safe",
        "alice",
        "carol",
        "guards_artifact",
        EdgeKind::WorldFact,
    );
    safe_edge.beat_label = Some("safe_v4_marker".into());

    let rows = RecordBatch::try_new(
        schema,
        vec![Arc::new(StringArray::from(vec![
            Some(serde_json::to_string(&secret_edge).unwrap()),
            Some(serde_json::to_string(&safe_edge).unwrap()),
        ]))],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    assert!(search
        .fts_query(CanonFtsTable::Edges, "secret_pov_only", 10)
        .await
        .unwrap()
        .is_empty());
    assert!(search
        .fts_query_like(CanonFtsTable::Edges, "secret_digest_only", 10)
        .await
        .unwrap()
        .is_empty());
    assert!(search
        .fts_query(CanonFtsTable::Edges, "safe_v4_marker", 0)
        .await
        .unwrap()
        .is_empty());
    assert!(search
        .fts_query_like(CanonFtsTable::Edges, "safe_v4_marker", 0)
        .await
        .unwrap()
        .is_empty());

    let fts_hits = search
        .fts_query(CanonFtsTable::Edges, "safe_v4_marker", 10)
        .await
        .unwrap();
    assert_eq!(fts_hits.len(), 1);
    assert_eq!(fts_hits[0].id, "edge-safe");

    let like_hits = search
        .fts_query_like(CanonFtsTable::Edges, "guards_artifact", 10)
        .await
        .unwrap();
    assert_eq!(like_hits.len(), 1);
    assert_eq!(like_hits[0].id, "edge-safe");

    // 严禁对 data 列建立 FTS 索引（重开表对象以确认落盘状态）
    let reopened_table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();
    assert!(reopened_table.list_indices().await.unwrap().is_empty());
}

#[tokio::test]
async fn canon_search_limit_not_starved_by_leading_known_by_or_digest_decoys() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();
    let schema = Arc::new(Schema::new(vec![
        Field::new("archived", DataType::Boolean, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    db.create_table(
        CANON_TABLE_EDGES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();

    let mut archived_flags = Vec::new();
    let mut fts_cols: Vec<Option<String>> = Vec::new();
    let mut data_cols = Vec::new();

    // 25 条前置干扰行：fts_text IS NULL 且仅在 known_by / digest 出现 "starve_token"
    for i in 0..25 {
        let mut decoy = CanonEdge::new(
            format!("decoy-{i:02}"),
            "s",
            "t",
            "other",
            EdgeKind::WorldFact,
        );
        decoy.known_by = vec![format!("starve_token_pov_{i}")];
        decoy.digest = format!("starve_token_digest_{i}");
        archived_flags.push(Some(false));
        fts_cols.push(None);
        data_cols.push(Some(serde_json::to_string(&decoy).unwrap()));
    }
    // 后置 2 条真实命中行（fts_text IS NULL 且 predicate / beat_label 命中 "starve_token"）
    for i in 0..2 {
        let mut valid = CanonEdge::new(
            format!("valid-{i}"),
            "alice",
            "bob",
            "starve_token",
            EdgeKind::WorldFact,
        );
        valid.beat_label = Some("starve_token".into());
        archived_flags.push(Some(false));
        fts_cols.push(None);
        data_cols.push(Some(serde_json::to_string(&valid).unwrap()));
    }

    let rows = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(arrow_array::BooleanArray::from(archived_flags)),
            Arc::new(StringArray::from(fts_cols)),
            Arc::new(StringArray::from(data_cols)),
        ],
    )
    .unwrap();
    table.add(vec![rows]).execute().await.unwrap();

    let like_hits = search
        .fts_query_like(CanonFtsTable::Edges, "starve_token", 2)
        .await
        .unwrap();
    let like_ids: Vec<&str> = like_hits.iter().map(|h| h.id.as_str()).collect();
    assert_eq!(like_ids, ["valid-0", "valid-1"]);

    // 同时验证 v5 fts_query 的 'legacy 分支也不被前置干扰行饿死
    let v5_anchor = CanonEdge::new("v5-unrelated", "x", "y", "unrelated", EdgeKind::WorldFact);
    let v5_batch = RecordBatch::try_new(
        table.schema().await.unwrap(),
        vec![
            Arc::new(arrow_array::BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![Some(edge_fts_text(&v5_anchor))])),
            Arc::new(StringArray::from(vec![Some(
                serde_json::to_string(&v5_anchor).unwrap(),
            )])),
        ],
    )
    .unwrap();
    table.add(vec![v5_batch]).execute().await.unwrap();

    let fts_hits = search
        .fts_query(CanonFtsTable::Edges, "starve_token", 2)
        .await
        .unwrap();
    let fts_ids: Vec<&str> = fts_hits.iter().map(|h| h.id.as_str()).collect();
    assert_eq!(fts_ids, ["valid-0", "valid-1"]);
}

#[test]
fn pure_helpers_cover_sweep_engine_cache_and_safe_fts_edges() {
    // 1) sweep_decay_params 空评测池 → mean_ndcg = 0.0
    let empty_report = sweep_decay_params(&[], &[0.5], &[0.5], 5);
    assert_eq!(empty_report.candidates.len(), 1);
    assert_eq!(empty_report.candidates[0].mean_ndcg, 0.0);

    // 2) CanonSearchEngine::config & search_with_temporal_proximity
    let cfg = SearchConfig {
        rrf_rank_const: 30.0,
        decay_alpha: 0.2,
        decay_beta: 0.8,
        bfs_depth: 3,
        cache_capacity: 64,
    };
    let engine = CanonSearchEngine::new(cfg.clone());
    assert_eq!(engine.config().rrf_rank_const, 30.0);
    let fts_items = vec![fts("e1", 0, Some(1))];
    let vec_items = vec![vec_("e1", 0, Some(1))];
    let plain =
        engine.search_with_temporal_proximity(&fts_items, &vec_items, None, Some(1), None, None, 5);
    assert_eq!(plain.len(), 1);
    let mut edge_map = std::collections::HashMap::new();
    edge_map.insert(
        "e1".to_string(),
        CanonEdge::new("e1", "a", "b", "knows", EdgeKind::WorldFact),
    );
    let prox = engine.search_with_temporal_proximity(
        &fts_items,
        &vec_items,
        Some(&edge_map),
        Some(1),
        None,
        None,
        5,
    );
    assert_eq!(prox.len(), 1);

    // 3) canonical_filter_key & CanonQueryCache clear/is_empty/remove_slot
    let key_str = canonical_filter_key(&CanonEdgeFilter::default());
    assert!(key_str.starts_with('{') && key_str.ends_with('}'));

    let mut cache = CanonQueryCache::new(2);
    assert!(cache.is_empty());
    assert!(!cache.remove_slot(&key_str, Some(1)));
    let ck = CacheKey {
        filter_canonical: key_str.clone(),
        at_chapter: Some(1),
        canon_revision: 1,
    };
    cache.put(ck.clone(), plain.clone());
    assert!(!cache.is_empty());
    assert_eq!(cache.len(), 1);
    assert!(cache.remove_slot(&key_str, Some(1)));
    assert!(cache.is_empty());
    cache.put(ck, plain);
    cache.clear();
    assert!(cache.is_empty());

    // 4) extract_id_chapter_archived edge cases
    assert!(extract_id_chapter_archived(CanonFtsTable::Entities, "{corrupt").is_none());
    assert!(
        extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"canonical_name":"x"}"#).is_none()
    );
    assert!(extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"id":"   "}"#).is_none());
    assert_eq!(
        extract_id_chapter_archived(
            CanonFtsTable::Entities,
            r#"{"id":"ent1","first_seen_chapter":3,"archived":true}"#
        ),
        Some(("ent1".to_string(), Some(3), true))
    );
    assert_eq!(
        extract_id_chapter_archived(
            CanonFtsTable::Episodes,
            r#"{"id":"ep1","chapter_number":7}"#
        ),
        Some(("ep1".to_string(), Some(7), false))
    );
    assert_eq!(
        extract_id_chapter_archived(CanonFtsTable::Edges, r#"{"id":"ed1","reference_time":9}"#),
        Some(("ed1".to_string(), Some(9), false))
    );
    assert_eq!(
        extract_id_and_chapter(CanonFtsTable::Edges, r#"{"id":"ed2","source_chapter":4}"#),
        Some(("ed2".to_string(), Some(4)))
    );

    // 5) row_matches_safe_fts edge cases
    assert!(!row_matches_safe_fts(CanonFtsTable::Entities, "{}", ""));
    assert!(!row_matches_safe_fts(CanonFtsTable::Entities, "{}", "   "));
    let ep_json = serde_json::to_string(&CanonEpisode {
        id: "ep-1".to_string(),
        chapter_number: 2,
        entity_id: "alice".to_string(),
        narrative_stage: "opening".to_string(),
        reference_time: Some(2),
        summary: "hero confronts shadow king".to_string(),
        digest: "secret_digest".to_string(),
        beat_hits: vec![],
        tension_curve: vec![],
        arc_closure: vec![],
        hook_type: None,
        conflict_caliber: None,
        craft_meta: None,
        narrative_mode: crate::canon::types::NarrativeMode::default_mode(),
        archived: false,
        embedding_model: None,
        embedding_version: None,
        evidence_span: None,
    })
    .unwrap();
    assert!(row_matches_safe_fts(
        CanonFtsTable::Episodes,
        &ep_json,
        "confronts"
    ));
    assert!(row_matches_safe_fts(
        CanonFtsTable::Episodes,
        &ep_json,
        "shadow hero"
    ));
    assert!(!row_matches_safe_fts(
        CanonFtsTable::Episodes,
        &ep_json,
        "secret_digest"
    ));
    assert!(!row_matches_safe_fts(
        CanonFtsTable::Episodes,
        &ep_json,
        "..."
    ));
}

#[tokio::test]
async fn canon_search_handles_relative_open_missing_tables_and_non_finite_distance() {
    assert!(CanonSearch::open("relative/not-abs").await.is_err());

    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    assert!(search
        .ensure_fts_index("missing_tbl", "fts_text")
        .await
        .is_err());
    assert!(search
        .fts_query(CanonFtsTable::Entities, "Alice", 5)
        .await
        .is_err());
    assert!(search
        .fts_query_like(CanonFtsTable::Entities, "Alice", 5)
        .await
        .is_err());
    assert!(search
        .vector_query(CanonFtsTable::Entities, vec![1.0, 0.0], 5, "embedding")
        .await
        .is_err());
    assert!(search
        .fts_query(CanonFtsTable::Entities, "Alice", 0)
        .await
        .unwrap()
        .is_empty());
    assert!(search
        .fts_query_like(CanonFtsTable::Entities, "Alice", 0)
        .await
        .unwrap()
        .is_empty());

    // LanceDB rejects NaN vector inserts; verify rejection and valid-row vector_query
    let db = search.connection();
    let dim = 2i32;
    let schema = Arc::new(Schema::new(vec![
        Field::new("data", DataType::Utf8, false),
        Field::new(
            "embedding",
            DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
            false,
        ),
    ]));
    db.create_table(
        CANON_TABLE_ENTITIES,
        vec![RecordBatch::new_empty(schema.clone())],
    )
    .execute()
    .await
    .unwrap();
    let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let emb_nan: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float32, true)),
        dim,
        Arc::new(Float32Array::from(vec![f32::NAN, 0.0, 1.0, 0.0])),
        None,
    ));
    let batch_nan = RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(StringArray::from(vec![
                Some(r#"{"id":"bad-nan","first_seen_chapter":1}"#),
                Some(r#"{"id":"good-row","first_seen_chapter":2}"#),
            ])),
            emb_nan,
        ],
    )
    .unwrap();
    assert!(table.add(vec![batch_nan]).execute().await.is_err());

    let emb: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float32, true)),
        dim,
        Arc::new(Float32Array::from(vec![1.0, 0.0])),
        None,
    ));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![Some(
                r#"{"id":"good-row","first_seen_chapter":2}"#,
            )])),
            emb,
        ],
    )
    .unwrap();
    table.add(vec![batch]).execute().await.unwrap();
    let hits = search
        .vector_query(CanonFtsTable::Entities, vec![1.0, 0.0], 10, "embedding")
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "good-row");
}

#[tokio::test]
async fn w3b_search_fts_like_and_vector_malformed_schema_and_null_rows() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();

    // 1) fts_text 为 Int32 -> fts_query_with_status 与 like 报错分支
    let int_fts = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "fts_text",
            DataType::Int32,
            false,
        )])),
        vec![Arc::new(Int32Array::from(vec![1]))],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![int_fts])
        .execute()
        .await
        .unwrap();
    assert!(search
        .fts_query_with_status(CanonFtsTable::Entities, "alpha", 5)
        .await
        .is_err());
    assert!(search
        .fts_query_like_with_status(CanonFtsTable::Entities, "alpha", 5)
        .await
        .is_err());

    // 2) fts_text Utf8 但无 data 列
    let no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "fts_text",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["alpha"]))],
    )
    .unwrap();
    db.drop_table(CANON_TABLE_ENTITIES, &[]).await.unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![no_data])
        .execute()
        .await
        .unwrap();
    let (nod_hits, _) = search
        .fts_query_like_with_status(CanonFtsTable::Entities, "alpha", 5)
        .await
        .unwrap();
    assert!(nod_hits.is_empty());

    // 3) fts_text Utf8 + nullable data（含 NULL 与损坏 JSON）
    let mixed = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("fts_text", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["alpha", "alpha", "alpha"])),
            Arc::new(StringArray::from(vec![
                None,
                Some("{corrupt"),
                Some(r#"{"id":"ok1","first_seen_chapter":1,"archived":false}"#),
            ])),
        ],
    )
    .unwrap();
    db.drop_table(CANON_TABLE_ENTITIES, &[]).await.unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![mixed])
        .execute()
        .await
        .unwrap();
    let (m_hits, _) = search
        .fts_query_like_with_status(CanonFtsTable::Entities, "alpha", 5)
        .await
        .unwrap();
    assert_eq!(m_hits.len(), 1);
    assert_eq!(m_hits[0].id, "ok1");
}

#[tokio::test]
async fn w3b_search_vector_malformed_schema_and_null_rows() {
    let p = tmp_project();
    let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
    let db = search.connection();

    // 4) vector_query：缺 embedding 列 / 错维 / 无 data 列 / NULL data / 损坏 data
    let dim = 2i32;
    let no_emb_schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
    db.create_table(
        CANON_TABLE_EPISODES,
        vec![
            RecordBatch::try_new(no_emb_schema, vec![Arc::new(StringArray::from(vec!["{}"]))])
                .unwrap(),
        ],
    )
    .execute()
    .await
    .unwrap();
    assert!(search
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0], 5, "embedding")
        .await
        .is_err());

    let emb_only_schema = Arc::new(Schema::new(vec![Field::new(
        "embedding",
        DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
        false,
    )]));
    let emb1: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float32, true)),
        dim,
        Arc::new(Float32Array::from(vec![1.0, 0.0])),
        None,
    ));
    db.drop_table(CANON_TABLE_EPISODES, &[]).await.unwrap();
    db.create_table(
        CANON_TABLE_EPISODES,
        vec![RecordBatch::try_new(emb_only_schema, vec![emb1]).unwrap()],
    )
    .execute()
    .await
    .unwrap();
    assert!(search
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0, 0.0], 5, "embedding")
        .await
        .is_err());
    let no_vdata = search
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0], 5, "embedding")
        .await
        .unwrap();
    assert!(no_vdata.is_empty());

    let null_corrupt_schema = Arc::new(Schema::new(vec![
        Field::new("data", DataType::Utf8, true),
        Field::new(
            "embedding",
            DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
            false,
        ),
    ]));
    let emb2: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float32, true)),
        dim,
        Arc::new(Float32Array::from(vec![1.0, 0.0, 0.9, 0.1])),
        None,
    ));
    let batch2 = RecordBatch::try_new(
        null_corrupt_schema,
        vec![
            Arc::new(StringArray::from(vec![None, Some("{corrupt")])),
            emb2,
        ],
    )
    .unwrap();
    db.drop_table(CANON_TABLE_EPISODES, &[]).await.unwrap();
    db.create_table(CANON_TABLE_EPISODES, vec![batch2])
        .execute()
        .await
        .unwrap();
    let nc_hits = search
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0], 5, "embedding")
        .await
        .unwrap();
    assert!(nc_hits.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_readonly_search_and_legacy_probe_degraded() {
    use arrow_array::BooleanArray;
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, mode) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*mode));
            }
        }
    }

    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();
    let search = CanonSearch::open(&pp).await.unwrap();
    let db = search.connection();
    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![Some("UnixNeedle")])),
            Arc::new(StringArray::from(vec![Some(
                r#"{"id":"u1","type":"character","canonical_name":"UnixNeedle","first_seen_chapter":1,"archived":false}"#,
            )])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![batch])
        .execute()
        .await
        .unwrap();

    let db_root = std::path::PathBuf::from(crate::canon::store_state::db_path(&pp));
    let ent_dir = db_root.join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if !ent_dir.is_dir() {
        crate::canon::search_io::invalidate_canon_search_caches(Some(&pp));
        return;
    }

    // 1) Make data/ unreadable so schema() succeeds but legacy-null probe fails (degraded log arm).
    let data_dir = ent_dir.join("data");
    if data_dir.is_dir() {
        let orig_data_mode = std::fs::metadata(&data_dir).unwrap().permissions().mode();
        let data_guard = RestorePerms(vec![(data_dir.clone(), orig_data_mode)]);
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&data_dir).is_err() {
            let res = search
                .fts_query_like_with_status(CanonFtsTable::Entities, "UnixNeedle", 5)
                .await;
            assert!(res.is_err());
        }
        drop(data_guard);
    }

    // 2) Make table dir read-only so FTS index creation fails while LIKE read succeeds.
    let mut saved = vec![(
        ent_dir.clone(),
        std::fs::metadata(&ent_dir).unwrap().permissions().mode(),
    )];
    let mut subdirs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&ent_dir) {
        for entry in rd.flatten() {
            let sub = entry.path();
            if sub.is_dir() {
                saved.push((
                    sub.clone(),
                    std::fs::metadata(&sub).unwrap().permissions().mode(),
                ));
                subdirs.push(sub);
            }
        }
    }
    let guard = RestorePerms(saved);
    for sub in &subdirs {
        std::fs::set_permissions(sub, std::fs::Permissions::from_mode(0o555)).unwrap();
    }
    std::fs::set_permissions(&ent_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe_dir = if ent_dir.join("_versions").is_dir() {
        ent_dir.join("_versions")
    } else {
        ent_dir.clone()
    };
    let probe = probe_dir.join(".w3c5_probe");
    if std::fs::write(&probe, b"x").is_err() {
        assert!(search
            .fts_query_with_status(CanonFtsTable::Entities, "UnixNeedle", 5)
            .await
            .is_err());
        let (hits, degraded) = search
            .fts_query_like_with_status(CanonFtsTable::Entities, "UnixNeedle", 5)
            .await
            .unwrap();
        assert!(!degraded);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "u1");
    } else {
        let _ = std::fs::remove_file(&probe);
    }
    drop(guard);

    crate::canon::search_io::invalidate_canon_search_caches(Some(&pp));
}
