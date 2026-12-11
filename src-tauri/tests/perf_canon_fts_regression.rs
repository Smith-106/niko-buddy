// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//
// R5-A06 Rust 非 mock 性能回归门控：
// 全部运行真实 LanceDB / Tantivy / SQLite FTS5 / fs_scope / 文件系统，绝不使用 mock。
// 阈值真源位于 ../scripts/perf-gate-baseline.json（rustBenchmarks），支持 PERF_GATE_MULTIPLIER。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use niko_buddy_lib::canon::store::CanonStore;
use niko_buddy_lib::canon::types::{CanonEdge, CanonEdgeFilter, EdgeKind};
use niko_buddy_lib::commands::fs::register_fs_scope_project_root_for_test;
use niko_buddy_lib::commands::vectorstore::{
    do_vector_search_chunks, do_vector_upsert_chunks, wait_for_chunk_compaction_idle,
    ChunkUpsertInput,
};
use niko_buddy_lib::commands::wiki_fts::{wiki_fts_rebuild, wiki_fts_search};

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn make_temp_project(tag: &str) -> TempDirGuard {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("qmai_perf_{tag}_{}_{nanos}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp perf project dir");
    TempDirGuard(dir)
}

fn gate_multiplier() -> f64 {
    std::env::var("PERF_GATE_MULTIPLIER")
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1.0)
}

fn is_print_only_mode() -> bool {
    std::env::var("PERF_GATE_PRINT_ONLY")
        .map(|v| v.trim() == "1")
        .unwrap_or(false)
}

fn check_threshold(metric: &str, measured_ms: f64) {
    if is_print_only_mode() {
        println!("[perf-rust] calibrate {metric}={measured_ms:.2}ms (PERF_GATE_PRINT_ONLY=1)");
        return;
    }
    let baseline_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("manifest parent")
        .join("scripts")
        .join("perf-gate-baseline.json");
    let raw = fs::read_to_string(&baseline_path)
        .unwrap_or_else(|e| panic!("failed reading {}: {e}", baseline_path.display()));
    let json: serde_json::Value = serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("invalid baseline JSON {}: {e}", baseline_path.display()));
    let max_ms = json["rustBenchmarks"][metric]["maxMs"]
        .as_f64()
        .unwrap_or_else(|| {
            panic!(
                "missing rustBenchmarks.{metric}.maxMs in {}",
                baseline_path.display()
            )
        });
    let mult = gate_multiplier();
    let effective_limit = max_ms * mult;
    assert!(
        measured_ms <= effective_limit,
        "Rust non-mock perf regression on `{metric}`: measured={measured_ms:.2}ms > limit={effective_limit:.2}ms (baseline={max_ms:.2}ms * mult={mult})"
    );
}

fn normalized_embedding(seed: usize, dim: usize) -> Vec<f32> {
    let mut vec = Vec::with_capacity(dim);
    let mut norm_sq = 0.0f32;
    for d in 0..dim {
        let angle = ((seed * 17 + d * 31) % 360) as f32 * 0.017_453_3;
        let val = angle.sin() + 0.25 * (angle * 2.0).cos();
        norm_sq += val * val;
        vec.push(val);
    }
    let inv = 1.0 / norm_sq.sqrt().max(1e-6);
    for v in &mut vec {
        *v *= inv;
    }
    vec
}

#[tokio::test]
#[ignore = "non-mock performance gate; run via npm run bench:perf:rust"]
async fn perf_canon_10k_edges_upsert_and_query() {
    let guard = make_temp_project("canon_10k");
    let proj_str = guard.0.to_string_lossy().to_string();
    let store = CanonStore::open(&proj_str).await.expect("open CanonStore");

    let mut edges = Vec::with_capacity(10_000);
    for i in 0..10_000usize {
        let ch = ((i % 100) + 1) as i32;
        let src = format!("ent-{}", i % 200);
        let dst = format!("ent-{}", (i * 7 + 13) % 200);
        let mut e = CanonEdge::new(
            format!("perf-edge-{i:05}"),
            src,
            dst,
            "knows_clue",
            EdgeKind::WorldFact,
        );
        e.valid_at = Some(1);
        e.invalid_at = if i % 10 == 0 { Some(60) } else { None };
        e.source_chapter = Some(ch);
        e.digest = format!("digest-{i}");
        e.known_by = if i % 2 == 0 {
            vec!["alice".to_string(), "bob".to_string()]
        } else {
            vec!["bob".to_string()]
        };
        edges.push(e);
    }

    let t_upsert = Instant::now();
    let count = store.upsert_edges(edges).await.expect("upsert 10k edges");
    let upsert_ms = t_upsert.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(count, 10_000);

    // 预热
    let _ = store
        .query_edges_paged(&CanonEdgeFilter {
            valid_at_chapter: Some(50),
            limit: Some(50),
            offset: Some(200),
            ..Default::default()
        })
        .await
        .expect("warmup paged");

    let t_paged = Instant::now();
    let (page, total_valid) = store
        .query_edges_paged(&CanonEdgeFilter {
            valid_at_chapter: Some(50),
            limit: Some(50),
            offset: Some(200),
            ..Default::default()
        })
        .await
        .expect("query_edges_paged");
    let query_paged_ms = t_paged.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(page.len(), 50);
    assert_eq!(total_valid, 10_000);

    let t_known = Instant::now();
    let alice_edges = store
        .query_edges(&CanonEdgeFilter {
            known_by: Some("alice".to_string()),
            entity_ids: Some(vec!["ent-0".to_string()]),
            limit: Some(100),
            ..Default::default()
        })
        .await
        .expect("query_edges known_by");
    let query_known_by_ms = t_known.elapsed().as_secs_f64() * 1000.0;
    assert!(!alice_edges.is_empty());

    println!(
        "[perf-rust] {{\"suite\":\"canon_10k_edges\",\"upsertMs\":{upsert_ms:.2},\"queryPagedMs\":{query_paged_ms:.2},\"queryKnownByMs\":{query_known_by_ms:.2},\"rows\":10000,\"totalValid\":{total_valid},\"aliceHits\":{}}}",
        alice_edges.len()
    );
    check_threshold("canon_10k_edges_upsert_ms", upsert_ms);
    check_threshold("canon_10k_edges_query_paged_ms", query_paged_ms);
    check_threshold("canon_10k_edges_query_known_by_ms", query_known_by_ms);
}

fn ensure_vault_ready_for_headless_ci() {
    #[cfg(feature = "test-vault-stub")]
    if !niko_buddy_lib::credential_vault::vault_available() {
        niko_buddy_lib::credential_vault::install_empty_memory_vault_for_integration_test();
    }
}

#[tokio::test]
#[ignore = "non-mock performance gate; run via npm run bench:perf:rust"]
async fn perf_wiki_fts_500_pages_cjk_rebuild_and_search() {
    ensure_vault_ready_for_headless_ci();
    let guard = make_temp_project("wiki_fts_500");
    let entities_dir = guard.0.join("QM/entities");
    let chapters_dir = guard.0.join("QM/chapters");
    fs::create_dir_all(&entities_dir).expect("mkdir QM/entities");
    fs::create_dir_all(&chapters_dir).expect("mkdir QM/chapters");

    let themes = ["青霜剑", "林晚秋", "真相层", "太虚剑宗", "破晓决战"];
    for i in 0..250usize {
        let theme = themes[i % themes.len()];
        fs::write(
            entities_dir.join(format!("entity-{i:03}.md")),
            format!(
                "# 角色档案-{i} {theme}\n\n{theme}在第{ch}章留下关键线索，涉及山海阁密令与长老契约（编号E-{i}）。",
                ch = (i % 50) + 1
            ),
        )
        .expect("write entity md");
        fs::write(
            chapters_dir.join(format!("chapter-{i:03}.md")),
            format!(
                "# 第{ch}章 {theme}回响\n\n夜雨落于古城屋檐，众人核对{theme}相关的旧账本与阵纹坐标（章节C-{i}）。",
                ch = i + 1
            ),
        )
        .expect("write chapter md");
    }
    for d in 0..5usize {
        fs::write(
            chapters_dir.join(format!("draft-{d}.draft.md")),
            "# 草稿\n\nExcludedPerfDraftToken",
        )
        .expect("write draft md");
    }

    register_fs_scope_project_root_for_test(&guard.0).expect("register fs scope root");
    let proj_str = guard.0.to_string_lossy().to_string();

    let t_rebuild = Instant::now();
    let rebuilt = wiki_fts_rebuild(proj_str.clone())
        .await
        .expect("wiki_fts_rebuild 500 pages");
    let rebuild_ms = t_rebuild.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(rebuilt.indexed, 500);
    assert_eq!(rebuilt.skipped_drafts, 5);
    assert!(rebuilt.errors.is_empty(), "errors: {:?}", rebuilt.errors);

    // 预热
    let _ = wiki_fts_search(proj_str.clone(), "林晚秋".to_string(), Some(10))
        .await
        .expect("warmup wiki_fts_search");

    let queries = ["青霜剑", "林晚秋", "真相层", "太虚剑宗", "破晓决战"];
    let mut total_hits = 0usize;
    let t_search = Instant::now();
    for q in queries {
        let hits = wiki_fts_search(proj_str.clone(), q.to_string(), Some(10))
            .await
            .expect("wiki_fts_search");
        assert!(!hits.is_empty(), "empty FTS hits for {q}");
        total_hits += hits.len();
    }
    let search_total_ms = t_search.elapsed().as_secs_f64() * 1000.0;

    println!(
        "[perf-rust] {{\"suite\":\"wiki_fts_500_pages\",\"rebuildMs\":{rebuild_ms:.2},\"searchTotalMs\":{search_total_ms:.2},\"indexed\":{},\"skippedDrafts\":{},\"totalHits\":{total_hits}}}",
        rebuilt.indexed, rebuilt.skipped_drafts
    );
    check_threshold("wiki_fts_500_rebuild_ms", rebuild_ms);
    check_threshold("wiki_fts_500_search_5q_ms", search_total_ms);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "non-mock performance gate; run via npm run bench:perf:rust"]
async fn perf_vectorstore_2k_chunks_f16_upsert_and_search() {
    ensure_vault_ready_for_headless_ci();
    let guard = make_temp_project("vectorstore_2k");
    register_fs_scope_project_root_for_test(&guard.0).expect("register fs scope root");
    let proj_str = guard.0.to_string_lossy().to_string();

    let dim = 64usize;
    let pages = 20usize;
    let chunks_per_page = 100usize;

    let t_upsert = Instant::now();
    for p in 0..pages {
        let mut chunks = Vec::with_capacity(chunks_per_page);
        for c in 0..chunks_per_page {
            let idx = p * chunks_per_page + c;
            chunks.push(ChunkUpsertInput {
                chunk_index: c as u32,
                chunk_text: format!(
                    "第{}章片段{}：青霜剑与真相层坐标记录（区块{}）。",
                    p + 1,
                    c,
                    idx
                ),
                heading_path: format!("章节-{p}/段落-{c}"),
                embedding: normalized_embedding(idx, dim),
            });
        }
        do_vector_upsert_chunks(proj_str.clone(), format!("page-{p:02}"), chunks)
            .await
            .expect("do_vector_upsert_chunks");
    }
    let upsert_ms = t_upsert.elapsed().as_secs_f64() * 1000.0;

    // Wait for PERF-B3 background compaction + IVF-PQ index training to settle so
    // steady-state search latency is measured without single-thread compaction contention.
    assert!(
        wait_for_chunk_compaction_idle(&proj_str, std::time::Duration::from_secs(30)).await,
        "background chunk compaction did not settle within 30s"
    );

    let query_vec = normalized_embedding(42, dim);
    let _ = do_vector_search_chunks(proj_str.clone(), query_vec.clone(), 8)
        .await
        .expect("warmup do_vector_search_chunks");

    let t_search = Instant::now();
    let mut hit_count = 0usize;
    for q in 0..5usize {
        let hits = do_vector_search_chunks(proj_str.clone(), normalized_embedding(q * 11, dim), 8)
            .await
            .expect("do_vector_search_chunks");
        assert_eq!(hits.len(), 8, "expected top-8 chunks for query {q}");
        hit_count += hits.len();
    }
    let search_total_ms = t_search.elapsed().as_secs_f64() * 1000.0;

    println!(
        "[perf-rust] {{\"suite\":\"vectorstore_2k_chunks\",\"upsertMs\":{upsert_ms:.2},\"searchTotalMs\":{search_total_ms:.2},\"chunks\":{},\"hitCount\":{hit_count}}}",
        pages * chunks_per_page
    );
    check_threshold("vectorstore_2k_upsert_ms", upsert_ms);
    check_threshold("vectorstore_2k_search_5q_ms", search_total_ms);
}
