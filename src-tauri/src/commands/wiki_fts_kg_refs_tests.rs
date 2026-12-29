// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

struct TestTempDir(PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "niko-buddy-wiki-fts-kg-refs-{}-{}",
            std::process::id(),
            seq
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp test dir");
        Self(path)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn mk_ref(
    chunk_id: &str,
    doc: &str,
    chapter_num: Option<i64>,
    entity_id: Option<&str>,
    edge_id: Option<&str>,
) -> ChunkKgRefInput {
    ChunkKgRefInput {
        chunk_id: chunk_id.into(),
        doc_rel_path: doc.into(),
        chapter_num,
        entity_id: entity_id.map(Into::into),
        edge_id: edge_id.map(Into::into),
    }
}

fn setup_project() -> (TestTempDir, String) {
    let dir = TestTempDir::new();
    let _ = crate::fs_scope::grant_dir_subtree(dir.path());
    let wiki_dir = dir.path().join("wiki");
    fs::create_dir_all(wiki_dir.join("chapters")).expect("create chapters dir");
    fs::write(
        wiki_dir.join("chapters/chapter-001.md"),
        "# 第一章\n林风持有青冥剑。\n",
    )
    .expect("write ch1");
    let proj = dir.path().to_string_lossy().to_string();
    (dir, proj)
}

#[test]
fn issue201_5_normalize_rel_path_strips_wiki_and_qm_prefixes() {
    assert_eq!(
        normalize_rel_path("QM/chapters/chapter-003.md"),
        "chapters/chapter-003.md"
    );
    assert_eq!(
        normalize_rel_path("/wiki/chapters/chapter-003.md"),
        "chapters/chapter-003.md"
    );
    assert_eq!(
        normalize_rel_path("\\QM\\entities\\hero.md"),
        "entities/hero.md"
    );
    assert_eq!(
        normalize_rel_path("chapters/chapter-003.md"),
        "chapters/chapter-003.md"
    );
}

#[test]
fn upsert_preview_delete_and_scoped_query_roundtrip() {
    let (_dir, proj) = setup_project();

    let upsert = wiki_upsert_chunk_kg_refs_sync(
        &proj,
        None,
        vec![
            mk_ref(
                "ch1-c1",
                "QM/chapters/chapter-001.md",
                Some(1),
                Some("ent:linfeng"),
                Some("edge:ch1-sword"),
            ),
            mk_ref(
                "ch1-c2",
                "wiki/chapters/chapter-001.md",
                Some(1),
                Some("ent:shared"),
                None,
            ),
            mk_ref(
                "ch2-c1",
                "chapters/chapter-002.md",
                Some(2),
                Some("ent:shared"),
                Some("edge:ch2-secret"),
            ),
            mk_ref(
                "manual-c1",
                "manual/relations.md",
                None,
                Some("ent:linfeng"),
                Some("edge:manual-bond"),
            ),
        ],
    )
    .expect("upsert refs");
    assert_eq!(upsert.upserted, 4);
    assert_eq!(upsert.replaced_docs, 3);

    // 防剧透局部子图查询：max_chapter = 1 不得返回第 2 章与 chapter_num=None 的行
    let scoped = wiki_query_scoped_kg_ids_sync(&proj, Some(1), None).expect("scoped query");
    assert!(scoped.lineage_available);
    assert!(scoped.warning.is_none());
    assert_eq!(scoped.matched_chunk_count, 2);
    assert_eq!(scoped.entity_ids, vec!["ent:linfeng", "ent:shared"]);
    assert_eq!(scoped.edge_ids, vec!["edge:ch1-sword"]);

    // 删章预览 chapter-001（传入 QM/ 前缀与无前缀一致命中）
    let preview_ch1 = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["QM/chapters/chapter-001.md".into()],
        Some(1),
        Some(false),
    )
    .expect("preview ch1");
    assert!(preview_ch1.lineage_available);
    assert_eq!(preview_ch1.removed_entity_ids, vec!["ent:linfeng"]);
    assert_eq!(preview_ch1.retained_entity_ids, vec!["ent:shared"]);
    assert_eq!(preview_ch1.removed_edge_ids, vec!["edge:ch1-sword"]);
    assert_eq!(
        preview_ch1.removed_with_endpoint_relations,
        vec!["edge:manual-bond"]
    );

    let preview_ch2 = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-002.md".into()],
        Some(2),
        Some(false),
    )
    .expect("preview ch2");
    assert!(preview_ch2.lineage_available);
    assert_eq!(preview_ch2.retained_entity_ids, vec!["ent:shared"]);
    assert!(preview_ch2.removed_entity_ids.is_empty());
    assert_eq!(preview_ch2.removed_edge_ids, vec!["edge:ch2-secret"]);
    assert!(preview_ch2.removed_with_endpoint_relations.is_empty());

    let preview_untracked = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-099.md".into()],
        Some(99),
        Some(false),
    )
    .expect("preview untracked ch99");
    assert!(!preview_untracked.lineage_available);
    assert!(preview_untracked.doc_rel_paths.is_empty());

    let applied = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-002.md".into()],
        Some(2),
        Some(true),
    )
    .expect("apply delete ch2");
    assert_eq!(applied.removed_edge_ids, vec!["edge:ch2-secret"]);

    let scoped_after =
        wiki_query_scoped_kg_ids_sync(&proj, Some(2), None).expect("scoped after delete");
    assert!(!scoped_after
        .edge_ids
        .contains(&"edge:ch2-secret".to_string()));
}

#[test]
fn legacy_db_without_chunk_kg_refs_stays_compatible_and_fails_closed() {
    let (dir, proj) = setup_project();
    let db_path = dir.path().join(".niko-buddy/wiki-fts.sqlite");
    fs::create_dir_all(db_path.parent().expect("parent")).expect("mkdir");
    {
        let conn = Connection::open(&db_path).expect("open legacy db");
        conn.execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);
             CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);
             CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens);",
        )
        .expect("create legacy tables");
    }

    let scoped = wiki_query_scoped_kg_ids_sync(&proj, Some(5), None).expect("legacy scoped");
    assert!(!scoped.lineage_available);
    assert!(scoped.entity_ids.is_empty());
    assert!(scoped
        .warning
        .as_deref()
        .unwrap_or("")
        .contains("Fail-Closed"));

    let preview = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-001.md".into()],
        Some(1),
        Some(false),
    )
    .expect("legacy preview");
    assert!(!preview.lineage_available);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tauri_command_wrappers_and_edge_cases_cover_all_paths() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let (_dir, proj) = setup_project();

    let missing_scoped = wiki_query_scoped_kg_ids(proj.clone(), Some(3), None)
        .await
        .expect("missing db scoped");
    assert!(!missing_scoped.lineage_available);
    assert!(missing_scoped.warning.is_some());

    let missing_preview = wiki_preview_delete_chunk_kg_refs(
        proj.clone(),
        vec!["chapters/chapter-001.md".into()],
        Some(1),
        Some(false),
    )
    .await
    .expect("missing db preview");
    assert!(!missing_preview.lineage_available);
    assert_eq!(
        missing_preview.doc_rel_paths,
        vec!["chapters/chapter-001.md"]
    );

    let empty_preview =
        wiki_preview_delete_chunk_kg_refs(proj.clone(), vec!["  ".into()], None, Some(false))
            .await
            .expect("empty preview");
    assert!(!empty_preview.lineage_available);

    let empty_upsert = wiki_upsert_chunk_kg_refs(
        proj.clone(),
        None,
        vec![
            mk_ref(
                "   ",
                "chapters/chapter-001.md",
                Some(1),
                Some("ent:a"),
                None,
            ),
            mk_ref("c1", "chapters/chapter-001.md", Some(1), Some("  "), None),
        ],
    )
    .await
    .expect("empty upsert");
    assert_eq!(empty_upsert.upserted, 0);
    assert_eq!(empty_upsert.replaced_docs, 0);

    let dup_row = mk_ref(
        "c1",
        "\\chapters\\chapter-001.md",
        Some(1),
        Some("ent:hero"),
        Some("edge:shared"),
    );
    let upserted = wiki_upsert_chunk_kg_refs(
        proj.clone(),
        Some(vec!["chapters/chapter-001.md".into()]),
        vec![
            dup_row.clone(),
            dup_row,
            mk_ref(
                "c2",
                "chapters/chapter-002.md",
                Some(2),
                Some("ent:ally"),
                Some("edge:shared"),
            ),
            mk_ref(
                "manual:m1",
                "manual:bonds",
                None,
                Some("ent:hero"),
                Some("edge:manual-hero"),
            ),
        ],
    )
    .await
    .expect("upsert via command");
    assert_eq!(upserted.upserted, 3);

    let filtered = wiki_query_scoped_kg_ids(
        proj.clone(),
        None,
        Some(vec!["chapters/chapter-002.md".into()]),
    )
    .await
    .expect("doc_paths filtered");
    assert!(filtered.lineage_available);
    assert_eq!(filtered.entity_ids, vec!["ent:ally"]);
    assert_eq!(filtered.edge_ids, vec!["edge:shared"]);

    let del_ch1 = wiki_preview_delete_chunk_kg_refs(
        proj.clone(),
        vec!["chapters/chapter-001.md".into()],
        Some(1),
        Some(true),
    )
    .await
    .expect("delete ch1");
    assert!(del_ch1.lineage_available);
    assert_eq!(del_ch1.removed_entity_ids, vec!["ent:hero"]);
    assert!(del_ch1.removed_edge_ids.is_empty());
    assert_eq!(
        del_ch1.removed_with_endpoint_relations,
        vec!["edge:manual-hero"]
    );

    let _ = wiki_preview_delete_chunk_kg_refs(
        proj.clone(),
        vec!["chapters/chapter-002.md".into(), "manual:bonds".into()],
        None,
        Some(true),
    )
    .await
    .expect("clear all");
    let empty_table_scoped = wiki_query_scoped_kg_ids(proj.clone(), None, None)
        .await
        .expect("empty table scoped");
    assert!(!empty_table_scoped.lineage_available);
    assert!(empty_table_scoped
        .warning
        .as_deref()
        .unwrap_or("")
        .contains("为空"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn covers_dto_derives_edge_branches_corrupt_db_and_app_lock() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let (dir, proj) = setup_project();

    let input_dto = ChunkKgRefInput {
        chunk_id: "c-dbg".into(),
        doc_rel_path: "chapters/chapter-001.md".into(),
        chapter_num: Some(1),
        entity_id: Some("ent:a".into()),
        edge_id: None,
    };
    let input_clone = input_dto.clone();
    assert!(format!("{input_clone:?}").contains("c-dbg"));
    let de_full: ChunkKgRefInput = serde_json::from_value(serde_json::json!({
        "chunkId": "c-de",
        "docRelPath": "chapters/ch-1.md",
        "chapterNum": 1,
        "entityId": "ent:de",
        "edgeId": "edge:de"
    }))
    .expect("deserialize full ChunkKgRefInput");
    assert_eq!(de_full.chunk_id, "c-de");
    let de_min: ChunkKgRefInput = serde_json::from_value(serde_json::json!({
        "chunkId": "c-min",
        "docRelPath": "chapters/ch-2.md"
    }))
    .expect("deserialize minimal ChunkKgRefInput");
    assert!(de_min.chapter_num.is_none());
    assert!(serde_json::from_value::<ChunkKgRefInput>(serde_json::json!({})).is_err());

    let replace_only = wiki_upsert_chunk_kg_refs_sync(
        &proj,
        Some(vec!["chapters/chapter-001.md".into(), "  ".into()]),
        vec![],
    )
    .expect("replace-only upsert");
    assert_eq!(replace_only.upserted, 0);
    assert_eq!(replace_only.replaced_docs, 1);
    assert!(format!("{:?}", replace_only.clone()).contains("replaced_docs"));
    assert_eq!(
        serde_json::to_value(&replace_only).expect("serialize upsert result")["replacedDocs"],
        1
    );

    let mixed = wiki_upsert_chunk_kg_refs_sync(
        &proj,
        None,
        vec![
            mk_ref("skip-blank-doc", "   ", Some(1), Some("ent:ignored"), None),
            mk_ref(
                "ch1-edge-only",
                "chapters/chapter-001.md",
                Some(1),
                None,
                Some("edge:only"),
            ),
            mk_ref(
                "ch1-ent",
                "chapters/chapter-001.md",
                Some(1),
                Some("ent:e1"),
                None,
            ),
            mk_ref(
                "ch2-keep",
                "chapters/chapter-002.md",
                Some(2),
                Some("ent:keep"),
                None,
            ),
            mk_ref(
                "manual:chunk-only-prefix",
                "notes/custom.md",
                None,
                Some("ent:e1"),
                Some("edge:m-chunk"),
            ),
            mk_ref(
                "m-no-edge",
                "manual/incomplete.md",
                None,
                Some("ent:e1"),
                None,
            ),
            mk_ref(
                "m-keep",
                "manual/surviving.md",
                None,
                Some("ent:keep"),
                Some("edge:m-keep"),
            ),
        ],
    )
    .expect("mixed upsert");
    assert_eq!(mixed.upserted, 6);

    let preview_none = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-001.md".into()],
        None,
        None,
    )
    .expect("preview apply_delete=None");
    assert!(preview_none.lineage_available);
    assert_eq!(preview_none.removed_entity_ids, vec!["ent:e1"]);
    assert_eq!(preview_none.removed_edge_ids, vec!["edge:only"]);
    assert_eq!(
        preview_none.removed_with_endpoint_relations,
        vec!["edge:m-chunk"]
    );
    assert!(format!("{:?}", preview_none.clone()).contains("lineage_available"));
    assert_eq!(
        serde_json::to_value(&preview_none).expect("serialize delete preview")["lineageAvailable"],
        true
    );

    let untracked_apply = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-099.md".into()],
        Some(99),
        Some(true),
    )
    .expect("untracked apply");
    assert!(!untracked_apply.lineage_available);

    let blank_docs_scoped =
        wiki_query_scoped_kg_ids_sync(&proj, None, Some(vec!["  ".into()])).expect("blank doc_paths");
    assert!(blank_docs_scoped.lineage_available);
    assert!(blank_docs_scoped
        .edge_ids
        .contains(&"edge:only".to_string()));
    assert!(format!("{:?}", blank_docs_scoped.clone()).contains("matched_chunk_count"));
    assert_eq!(
        serde_json::to_value(&blank_docs_scoped).expect("serialize scoped kg result")
            ["lineageAvailable"],
        true
    );

    let unmatched_scoped = wiki_query_scoped_kg_ids_sync(
        &proj,
        None,
        Some(vec!["chapters/nonexistent.md".into()]),
    )
    .expect("unmatched doc_paths");
    assert!(unmatched_scoped.lineage_available);
    assert_eq!(unmatched_scoped.matched_chunk_count, 0);

    let (legacy_dir, legacy_proj) = setup_project();
    let legacy_db = legacy_dir.path().join(".niko-buddy/wiki-fts.sqlite");
    fs::create_dir_all(legacy_db.parent().expect("parent")).expect("mkdir");
    {
        let conn = Connection::open(&legacy_db).expect("open legacy");
        conn.execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);",
        )
        .expect("create legacy table");
    }
    let legacy_apply = wiki_preview_delete_chunk_kg_refs_sync(
        &legacy_proj,
        vec!["chapters/chapter-001.md".into()],
        Some(1),
        Some(true),
    )
    .expect("legacy apply delete");
    assert!(!legacy_apply.lineage_available);

    assert!(wiki_upsert_chunk_kg_refs_sync("", None, vec![]).is_err());
    assert!(wiki_preview_delete_chunk_kg_refs_sync("", vec!["a.md".into()], None, None).is_err());
    assert!(wiki_query_scoped_kg_ids_sync("", None, None).is_err());

    let db_path = dir.path().join(".niko-buddy/wiki-fts.sqlite");
    let lock_key = wiki_fts_lock_key(&db_path);
    bump_write_gen_and_evict(&lock_key);
    fs::write(&db_path, b"not a valid sqlite database file").expect("corrupt db");
    let corrupt_preview = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-001.md".into()],
        Some(1),
        Some(false),
    );
    assert!(corrupt_preview.is_err() || !corrupt_preview.unwrap().lineage_available);
    let corrupt_scoped = wiki_query_scoped_kg_ids_sync(&proj, Some(1), None);
    assert!(corrupt_scoped.is_err() || !corrupt_scoped.unwrap().lineage_available);
    assert!(wiki_upsert_chunk_kg_refs_sync(
        &proj,
        Some(vec!["chapters/chapter-001.md".into()]),
        vec![],
    )
    .is_ok());
    bump_write_gen_and_evict(&lock_key);
    fs::write(&db_path, b"not a valid sqlite database file").expect("corrupt db again");
    let healed_apply = wiki_preview_delete_chunk_kg_refs_sync(
        &proj,
        vec!["chapters/chapter-001.md".into()],
        Some(1),
        Some(true),
    )
    .expect("apply_delete write path should self-heal corrupt sqlite");
    assert!(!healed_apply.lineage_available);
    assert!(healed_apply.removed_entity_ids.is_empty());
    assert!(healed_apply.removed_edge_ids.is_empty());

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    assert!(wiki_upsert_chunk_kg_refs(proj.clone(), None, vec![])
        .await
        .unwrap_err()
        .contains("[app_lock]"));
    assert!(
        wiki_preview_delete_chunk_kg_refs(proj.clone(), vec!["a.md".into()], None, None)
            .await
            .unwrap_err()
            .contains("[app_lock]")
    );
    assert!(wiki_query_scoped_kg_ids(proj, None, None)
        .await
        .unwrap_err()
        .contains("[app_lock]"));
}

#[test]
fn tauri_commands_dispatch_via_mock_ipc_for_valid_and_invalid_payloads() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let (_dir, proj) = setup_project();
    let (_app, win) = build_mock_app(|b| {
        b.invoke_handler(tauri::generate_handler![
            wiki_upsert_chunk_kg_refs,
            wiki_preview_delete_chunk_kg_refs,
            wiki_query_scoped_kg_ids,
        ])
    });

    let upserted = invoke_ipc_json(
        &win,
        "wiki_upsert_chunk_kg_refs",
        serde_json::json!({
            "projectPath": proj,
            "docRelPathsToReplace": ["chapters/chapter-001.md"],
            "refs": [{
                "chunkId": "ipc-c1",
                "docRelPath": "chapters/chapter-001.md",
                "chapterNum": 1,
                "entityId": "ent:ipc-hero",
                "edgeId": "edge:ipc-bond"
            }]
        }),
    )
    .expect("ipc upsert");
    assert_eq!(upserted["upserted"], 1);
    assert_eq!(upserted["replacedDocs"], 1);

    let scoped = invoke_ipc_json(
        &win,
        "wiki_query_scoped_kg_ids",
        serde_json::json!({
            "projectPath": proj,
            "maxChapter": 1,
            "docPaths": ["chapters/chapter-001.md"]
        }),
    )
    .expect("ipc scoped");
    assert_eq!(scoped["lineageAvailable"], true);
    assert_eq!(scoped["entityIds"], serde_json::json!(["ent:ipc-hero"]));

    let preview = invoke_ipc_json(
        &win,
        "wiki_preview_delete_chunk_kg_refs",
        serde_json::json!({
            "projectPath": proj,
            "docRelPaths": ["chapters/chapter-001.md"],
            "chapterNum": 1,
            "applyDelete": true
        }),
    )
    .expect("ipc preview delete");
    assert_eq!(preview["lineageAvailable"], true);
    assert_eq!(
        preview["removedEntityIds"],
        serde_json::json!(["ent:ipc-hero"])
    );

    for (cmd, payload) in [
        ("wiki_upsert_chunk_kg_refs", serde_json::json!({})),
        (
            "wiki_upsert_chunk_kg_refs",
            serde_json::json!({"projectPath": proj, "docRelPathsToReplace": 123, "refs": []}),
        ),
        (
            "wiki_upsert_chunk_kg_refs",
            serde_json::json!({"projectPath": proj, "refs": "bad"}),
        ),
        ("wiki_preview_delete_chunk_kg_refs", serde_json::json!({})),
        (
            "wiki_preview_delete_chunk_kg_refs",
            serde_json::json!({"projectPath": proj, "docRelPaths": "bad"}),
        ),
        (
            "wiki_preview_delete_chunk_kg_refs",
            serde_json::json!({"projectPath": proj, "docRelPaths": [], "chapterNum": "bad"}),
        ),
        (
            "wiki_preview_delete_chunk_kg_refs",
            serde_json::json!({"projectPath": proj, "docRelPaths": [], "applyDelete": "bad"}),
        ),
        ("wiki_query_scoped_kg_ids", serde_json::json!({})),
        (
            "wiki_query_scoped_kg_ids",
            serde_json::json!({"projectPath": proj, "maxChapter": "bad"}),
        ),
        (
            "wiki_query_scoped_kg_ids",
            serde_json::json!({"projectPath": proj, "docPaths": "bad"}),
        ),
    ] {
        assert!(invoke_ipc_json(&win, cmd, payload).is_err(), "{cmd}");
    }
}

#[test]
fn chunk_kg_refs_upsert_self_heals_corrupt_sqlite_db() {
    let dir = std::env::temp_dir().join(format!(
        "niko-kg-refs-corrupt-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(dir.join(".niko-buddy")).expect("mkdir .niko-buddy");
    std::fs::create_dir_all(dir.join("wiki").join("chapters")).expect("mkdir wiki/chapters");
    std::fs::write(
        dir.join("wiki").join("chapters").join("ch1.md"),
        "# 第一章\n\n主角启动了玄渊灵脉自愈验证装置。\n",
    )
    .expect("write wiki markdown");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir).expect("grant");
    let db_path = dir.join(".niko-buddy").join("wiki-fts.sqlite");
    std::fs::write(&db_path, b"not-a-valid-sqlite-header-payload").expect("write corrupt");

    let res = wiki_upsert_chunk_kg_refs_sync(
        &dir.to_string_lossy(),
        None,
        vec![mk_ref(
            "c-heal-1",
            "chapters/ch1.md",
            Some(1),
            Some("ent-1"),
            None,
        )],
    )
    .expect("upsert must self-heal corrupt sqlite");
    assert_eq!(res.upserted, 1);
    assert!(res.healed, "self-heal flag must be reported");

    let conn = Connection::open(&db_path).expect("open healed sqlite");
    let fts_docs: i64 = conn
        .query_row("SELECT COUNT(*) FROM wiki_docs", [], |r| r.get(0))
        .expect("count wiki_docs");
    assert_eq!(fts_docs, 1);
    let kg_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM chunk_kg_refs", [], |r| r.get(0))
        .expect("count chunk_kg_refs");
    assert_eq!(kg_rows, 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w2d_delete_cleans_orphan_kg_refs_while_upsert_preserves_and_combined_filter_works() {
    let (dir, proj) = setup_project();
    let ch2_path = dir.path().join("wiki/chapters/chapter-002.md");
    fs::write(&ch2_path, "# 第二章\n沈清霜登场。\n").expect("write ch2");
    let ch1_path = dir.path().join("wiki/chapters/chapter-001.md");

    crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj, &ch1_path.to_string_lossy())
        .expect("fts ch1");
    crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj, &ch2_path.to_string_lossy())
        .expect("fts ch2");
    wiki_upsert_chunk_kg_refs_sync(
        &proj,
        None,
        vec![
            mk_ref(
                "c1",
                "chapters/chapter-001.md",
                Some(1),
                Some("ent:ch1"),
                None,
            ),
            mk_ref(
                "c2",
                "chapters/chapter-002.md",
                Some(2),
                Some("ent:ch2"),
                None,
            ),
        ],
    )
    .expect("upsert kg refs");

    let combo = wiki_query_scoped_kg_ids_sync(
        &proj,
        Some(1),
        Some(vec![
            "chapters/chapter-001.md".into(),
            "chapters/chapter-002.md".into(),
        ]),
    )
    .expect("combo query");
    assert_eq!(combo.entity_ids, vec!["ent:ch1"]);

    crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj, &ch1_path.to_string_lossy())
        .expect("re-upsert ch1");
    let after_upsert = wiki_query_scoped_kg_ids_sync(&proj, None, None).expect("after upsert");
    assert_eq!(after_upsert.entity_ids, vec!["ent:ch1", "ent:ch2"]);

    crate::commands::wiki_fts::wiki_fts_delete_for_wal(&proj, &ch1_path.to_string_lossy())
        .expect("delete ch1");
    let after_delete = wiki_query_scoped_kg_ids_sync(&proj, None, None).expect("after delete");
    assert_eq!(after_delete.entity_ids, vec!["ent:ch2"]);
}
