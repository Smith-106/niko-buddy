//! Phase 1C sandbox and live maintenance/rebuild verifier (`#[ignore]` manual harness).
//!
//! Run against sandbox first, verify backup, then run against live book:
//! ```text
//! cd QMAI/src-tauri
//! cargo test --test phase1c_maintenance -- --ignored --nocapture
//! ```

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::time::Instant;

use arrow_schema::DataType;
use lancedb::index::IndexType;
use niko_buddy_lib::canon::backfill::{
    maintain_canon_health, upsert_canon_vectors, CanonVectorRow, CANON_TABLE_VECTORS,
};
use niko_buddy_lib::canon::commands::CanonCommandState;
use niko_buddy_lib::canon::commands_core::canon_search_impl;
use niko_buddy_lib::canon::types::{CANON_TABLE_EDGES, CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES};
use niko_buddy_lib::commands::fs::register_fs_scope_project_root_for_test;
use niko_buddy_lib::commands::vectorstore::{
    do_vector_count_chunks, do_vector_search_chunks, ChunkUpsertInput,
};
use niko_buddy_lib::commands::vectorstore_ann::{
    detect_vector_column_spec, get_or_connect_db, rebuild_chunks_table_f16, IVF_PQ_MIN_ROWS,
};
use niko_buddy_lib::commands::wiki_fts::{wiki_fts_rebuild, wiki_fts_search, wiki_fts_stats};
use serde::Deserialize;

#[derive(Deserialize)]
struct StagedWikiChunkRow {
    page_id: String,
    chunk_index: u32,
    chunk_text: String,
    heading_path: String,
    embedding: Vec<f32>,
}

fn dir_size_bytes(root: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total += dir_size_bytes(&p);
        } else if let Ok(meta) = entry.metadata() {
            total += meta.len();
        }
    }
    total
}

fn load_wiki_staging(path: &Path) -> Vec<(String, Vec<ChunkUpsertInput>)> {
    let file = File::open(path).expect("open PHASE1C_WIKI_STAGING_JSONL");
    let reader = BufReader::new(file);
    let mut grouped: BTreeMap<String, Vec<ChunkUpsertInput>> = BTreeMap::new();
    for line in reader.lines() {
        let line = line.expect("read wiki staging line");
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let row: StagedWikiChunkRow =
            serde_json::from_str(trimmed).expect("parse StagedWikiChunkRow");
        grouped
            .entry(row.page_id)
            .or_default()
            .push(ChunkUpsertInput {
                chunk_index: row.chunk_index,
                chunk_text: row.chunk_text,
                heading_path: row.heading_path,
                embedding: row.embedding,
            });
    }
    grouped.into_iter().collect()
}

fn load_canon_vectors(path: &Path) -> Vec<CanonVectorRow> {
    let file = File::open(path).expect("open PHASE1C_CANON_VECTORS_JSONL");
    let reader = BufReader::new(file);
    let mut out = Vec::new();
    for line in reader.lines() {
        let line = line.expect("read canon vector line");
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let row: CanonVectorRow = serde_json::from_str(trimmed).expect("parse CanonVectorRow");
        out.push(row);
    }
    out
}

#[tokio::test]
#[ignore = "manual maintenance benchmark: requires PHASE1C_PROJECT_DIR and PHASE1C_WIKI_STAGING_JSONL env vars pointing to a real staged dataset"]
async fn phase1c_apply_and_verify() {
    let project_dir = std::env::var("PHASE1C_PROJECT_DIR")
        .expect("PHASE1C_PROJECT_DIR must be set")
        .trim()
        .to_string();
    let wiki_jsonl = std::env::var("PHASE1C_WIKI_STAGING_JSONL")
        .expect("PHASE1C_WIKI_STAGING_JSONL must be set");
    let canon_jsonl = std::env::var("PHASE1C_CANON_VECTORS_JSONL")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let expected_fts_docs: usize = std::env::var("PHASE1C_EXPECTED_FTS_DOCS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1612);

    register_fs_scope_project_root_for_test(Path::new(&project_dir))
        .expect("register project root in fs_scope");

    let pages = load_wiki_staging(Path::new(&wiki_jsonl));
    let sample_query_vec = pages
        .first()
        .and_then(|(_, cs)| cs.first())
        .map(|c| c.embedding.clone())
        .expect("at least one staged chunk vector required");

    let t_wiki = Instant::now();
    let rebuilt_rows = rebuild_chunks_table_f16(&project_dir, &pages)
        .await
        .expect("rebuild_chunks_table_f16");
    println!(
        "[phase1c] rebuilt wiki_chunks_v2: {} pages, {} chunks in {:.1}ms",
        pages.len(),
        rebuilt_rows,
        t_wiki.elapsed().as_secs_f64() * 1000.0
    );
    assert!(rebuilt_rows > 0);
    assert_eq!(
        do_vector_count_chunks(project_dir.clone()).await.unwrap(),
        rebuilt_rows
    );

    let t_canon = Instant::now();
    let canon_report = maintain_canon_health(&project_dir)
        .await
        .expect("maintain_canon_health");
    println!(
        "[phase1c] maintain_canon_health in {:.1}ms: {:?}",
        t_canon.elapsed().as_secs_f64() * 1000.0,
        canon_report
    );

    let canon_rows_written = if let Some(ref cv_path) = canon_jsonl {
        let canon_rows = load_canon_vectors(Path::new(cv_path));
        let sample_cv_len = canon_rows.len();
        let n = upsert_canon_vectors(&project_dir, &canon_rows)
            .await
            .expect("upsert_canon_vectors");
        println!("[phase1c] upserted {n} canon_vectors rows (staged={sample_cv_len})");
        n
    } else {
        0
    };

    let t_fts = Instant::now();
    let fts_rebuild = wiki_fts_rebuild(project_dir.clone())
        .await
        .expect("wiki_fts_rebuild");
    println!(
        "[phase1c] wiki_fts_rebuild: indexed={}, skipped_drafts={}, errors={:?}, elapsed={:.1}ms",
        fts_rebuild.indexed,
        fts_rebuild.skipped_drafts,
        fts_rebuild.errors,
        t_fts.elapsed().as_secs_f64() * 1000.0
    );
    assert!(
        fts_rebuild.errors.is_empty(),
        "wiki_fts errors: {:?}",
        fts_rebuild.errors
    );

    // ── Hard Assertions ───────────────────────────────────────────────────
    let wiki_lance_dir = Path::new(&project_dir)
        .join(".niko-buddy")
        .join("lancedb")
        .join("wiki_chunks_v2.lance");
    let wiki_bytes = dir_size_bytes(&wiki_lance_dir);
    let wiki_mib = wiki_bytes as f64 / (1024.0 * 1024.0);
    println!("[phase1c] wiki_chunks_v2.lance disk size = {wiki_bytes} bytes ({wiki_mib:.2} MiB)");
    assert!(
        wiki_bytes > 0 && wiki_bytes <= 12 * 1024 * 1024,
        "wiki_chunks_v2.lance must be <= 12 MiB, got {wiki_bytes} bytes ({wiki_mib:.2} MiB)"
    );

    let db = get_or_connect_db(&project_dir).await.unwrap();
    let wiki_tbl = db.open_table("wiki_chunks_v2").execute().await.unwrap();
    assert_eq!(
        detect_vector_column_spec(&wiki_tbl).await.unwrap(),
        Some((DataType::Float16, 1024)),
        "wiki_chunks_v2 must be Float16 x 1024"
    );
    let wiki_indices = wiki_tbl.list_indices().await.unwrap();
    println!("[phase1c] wiki_chunks_v2 indices: {:?}", wiki_indices);
    assert!(
        wiki_indices
            .iter()
            .any(|idx| idx.index_type == IndexType::IvfPq && idx.columns == vec!["vector"]),
        "wiki_chunks_v2 missing IvfPq ANN index: {wiki_indices:?}"
    );

    for tbl_name in [
        CANON_TABLE_ENTITIES,
        CANON_TABLE_EDGES,
        CANON_TABLE_EPISODES,
    ] {
        let tbl = db.open_table(tbl_name).execute().await.unwrap();
        let nulls = tbl
            .count_rows(Some("fts_text IS NULL".to_string()))
            .await
            .unwrap();
        let indices = tbl.list_indices().await.unwrap();
        println!("[phase1c] {tbl_name}: null_fts={nulls}, indices={indices:?}");
        assert_eq!(nulls, 0, "{tbl_name} still has NULL fts_text rows");
        assert!(
            indices
                .iter()
                .any(|idx| idx.index_type == IndexType::FTS && idx.columns == vec!["fts_text"]),
            "{tbl_name} missing Tantivy FTS index on fts_text"
        );
    }

    if canon_rows_written > 0 {
        let cv_tbl = db.open_table(CANON_TABLE_VECTORS).execute().await.unwrap();
        assert_eq!(
            detect_vector_column_spec(&cv_tbl).await.unwrap(),
            Some((DataType::Float16, 1024))
        );
        let cv_count = cv_tbl.count_rows(None).await.unwrap();
        assert_eq!(cv_count, canon_rows_written);
        if cv_count >= IVF_PQ_MIN_ROWS {
            let cv_indices = cv_tbl.list_indices().await.unwrap();
            assert!(
                cv_indices
                    .iter()
                    .any(|idx| idx.index_type == IndexType::IvfPq && idx.columns == vec!["vector"]),
                "canon_vectors missing IvfPq index: {cv_indices:?}"
            );
        }
    }

    let stats = wiki_fts_stats(project_dir.clone()).await.unwrap();
    println!("[phase1c] wiki_fts_stats: {:?}", stats);
    assert!(stats.ready);
    assert_eq!(stats.doc_count, expected_fts_docs);

    // ── Warm Latency Smoke Measurements ───────────────────────────────────
    let _ = do_vector_search_chunks(project_dir.clone(), sample_query_vec.clone(), 8)
        .await
        .unwrap();
    let t0 = Instant::now();
    let vec_hits = do_vector_search_chunks(project_dir.clone(), sample_query_vec.clone(), 8)
        .await
        .unwrap();
    println!(
        "[phase1c] warm wiki vector_search: hits={}, {:.2}ms",
        vec_hits.len(),
        t0.elapsed().as_secs_f64() * 1000.0
    );
    assert!(!vec_hits.is_empty());

    let canon_state = CanonCommandState::default();
    let _ = canon_search_impl(
        &canon_state,
        project_dir.clone(),
        "陈哥".into(),
        None,
        None,
        None,
        Some(8),
        Some(sample_query_vec.clone()),
    )
    .await
    .unwrap();
    let t1 = Instant::now();
    let canon_hits = canon_search_impl(
        &canon_state,
        project_dir.clone(),
        "协议".into(),
        None,
        None,
        None,
        Some(8),
        Some(sample_query_vec),
    )
    .await
    .unwrap();
    println!(
        "[phase1c] warm canon hybrid search: hits={}, {:.2}ms",
        canon_hits.hits.len(),
        t1.elapsed().as_secs_f64() * 1000.0
    );
    assert!(!canon_hits.hits.is_empty());

    let _ = wiki_fts_search(project_dir.clone(), "身体".into(), Some(8))
        .await
        .unwrap();
    let t2 = Instant::now();
    let fts_hits = wiki_fts_search(project_dir, "身体".into(), Some(8))
        .await
        .unwrap();
    println!(
        "[phase1c] warm wiki_fts search: hits={}, {:.2}ms",
        fts_hits.len(),
        t2.elapsed().as_secs_f64() * 1000.0
    );
    assert!(!fts_hits.is_empty());
}
