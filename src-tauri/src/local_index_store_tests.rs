// SPDX-License-Identifier: MIT
use super::*;
use tempfile::TempDir;

#[test]
fn ensures_uuid_and_routes_derived_indexes_into_local_app_data() {
    let proj_tmp = TempDir::new().unwrap();
    let local_tmp = TempDir::new().unwrap();
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    let id1 = ensure_project_uuid(proj_tmp.path()).expect("create project uuid");
    assert!(is_valid_project_uuid(&id1));
    let id2 = ensure_project_uuid(proj_tmp.path()).expect("reload project uuid");
    assert_eq!(id1, id2);

    let (fts_path, is_local) =
        resolve_wiki_fts_db_path(proj_tmp.path(), true).expect("resolve fts");
    assert!(is_local);
    assert!(fts_path.starts_with(local_tmp.path().join("project-indexes").join(&id1)));
    assert!(!fts_path.starts_with(proj_tmp.path()));

    let lance_dir = resolve_lancedb_dir(proj_tmp.path());
    assert!(lance_dir.starts_with(local_tmp.path().join("project-indexes").join(&id1)));
    assert!(!lance_dir.starts_with(proj_tmp.path()));

    let wal_dir = resolve_wal_dir(proj_tmp.path());
    assert!(wal_dir.starts_with(local_tmp.path().join("project-indexes").join(&id1)));
}

#[test]
fn migrates_legacy_lancedb_non_destructively_and_rejects_bad_uuids() {
    assert!(!is_valid_project_uuid(""));
    assert!(!is_valid_project_uuid(".."));
    assert!(!is_valid_project_uuid("a/b"));
    assert!(is_valid_project_uuid(
        "550e8400-e29b-41d4-a716-446655440000"
    ));

    let proj_tmp = TempDir::new().unwrap();
    let local_tmp = TempDir::new().unwrap();
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    let legacy_file = proj_tmp
        .path()
        .join(".niko-buddy/lancedb/canon_meta.lance/data.bin");
    fs::create_dir_all(legacy_file.parent().unwrap()).unwrap();
    fs::write(&legacy_file, b"legacy-payload").unwrap();

    // resolve_lancedb_dir now idempotently wires legacy LanceDB migration (#200.6)
    let local_lance = resolve_lancedb_dir(proj_tmp.path());
    assert_eq!(
        fs::read(local_lance.join("canon_meta.lance/data.bin")).unwrap(),
        b"legacy-payload"
    );
    // Second call is idempotent no-op
    assert!(!maybe_migrate_legacy_lancedb(proj_tmp.path(), &local_lance).unwrap());
}

#[test]
fn corrupt_project_json_fallback_path_validation_and_fts_registration_contracts() {
    let proj_tmp = TempDir::new().unwrap();
    let local_tmp = TempDir::new().unwrap();
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    let meta_dir = proj_tmp.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&meta_dir).unwrap();
    let meta_file = meta_dir.join(PROJECT_IDENTITY_FILE);
    fs::write(&meta_file, b"{corrupt-project-json").unwrap();
    let fallback_id = ensure_project_uuid(proj_tmp.path()).unwrap();
    assert!(!fallback_id.is_empty());
    assert_eq!(fs::read(&meta_file).unwrap(), b"{corrupt-project-json");

    assert!(validate_managed_local_index_path(
        local_tmp.path(),
        &local_tmp.path().join("project-indexes/../escape")
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_TRAVERSAL_REJECTED"));
    assert!(
        validate_managed_local_index_path(local_tmp.path(), &proj_tmp.path().join("outside"))
            .unwrap_err()
            .contains("LOCAL_INDEX_OUTSIDE_MANAGED_ROOT")
    );

    let readonly_dir = resolve_project_local_index_dir(proj_tmp.path(), false)
        .unwrap()
        .unwrap();
    assert!(readonly_dir.starts_with(local_tmp.path().join(PROJECT_INDEXES_SUBDIR)));
    let (fts_db, is_local) = resolve_wiki_fts_db_path(proj_tmp.path(), false).unwrap();
    assert!(is_local);
    assert_eq!(
        lookup_registered_project_fts_db_path(&proj_tmp.path().to_string_lossy()),
        Some(fts_db)
    );
    assert!(lookup_registered_project_fts_db_path("").is_none());

    drop(_guard);
    let _none_guard = set_local_index_root_override(None);
    let fallback_wal = resolve_wal_dir(proj_tmp.path());
    assert!(fallback_wal.to_string_lossy().contains("niko-buddy-wal"));
    let (_, is_local_after) = resolve_wiki_fts_db_path(proj_tmp.path(), false).unwrap();
    assert!(!is_local_after);
}

#[test]
fn issue_105_parses_numeric_iso_and_missing_created_at_and_keeps_corrupt_fallback() {
    let proj_tmp = TempDir::new().unwrap();
    let meta_dir = proj_tmp.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&meta_dir).unwrap();
    let meta_file = meta_dir.join(PROJECT_IDENTITY_FILE);
    let uuid = "550e8400-e29b-41d4-a716-446655440000";

    for payload in [
        format!(r#"{{"id":"{uuid}","createdAt":1798139927134}}"#),
        format!(r#"{{"id":"{uuid}","createdAt":1798139927134.5}}"#),
        format!(r#"{{"id":"{uuid}","createdAt":"2026-12-24T00:00:00Z"}}"#),
        format!(r#"{{"id":"{uuid}"}}"#),
        format!(r#"{{"id":"{uuid}","createdAt":null}}"#),
    ] {
        fs::write(&meta_file, payload.as_bytes()).unwrap();
        assert_eq!(ensure_project_uuid(proj_tmp.path()).unwrap(), uuid);
    }

    let fallback_id = deterministic_project_fallback_id(proj_tmp.path());
    for bad in [
        r#"{"createdAt":1798139927134}"#,
        r#"{"id":"../escape","createdAt":1798139927134}"#,
    ] {
        fs::write(&meta_file, bad.as_bytes()).unwrap();
        assert_eq!(ensure_project_uuid(proj_tmp.path()).unwrap(), fallback_id);
        assert_eq!(fs::read_to_string(&meta_file).unwrap(), bad);
    }
}

#[test]
fn issue_105_migrates_fallback_components_non_destructively_and_respects_readonly_guard() {
    let proj_tmp = TempDir::new().unwrap();
    let local_tmp = TempDir::new().unwrap();
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    let uuid = "11111111-2222-3333-4444-555555555555";
    let meta_dir = proj_tmp.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&meta_dir).unwrap();
    fs::write(
        meta_dir.join(PROJECT_IDENTITY_FILE),
        format!(r#"{{"id":"{uuid}","createdAt":1798139927134}}"#),
    )
    .unwrap();

    let fallback_id = deterministic_project_fallback_id(proj_tmp.path());
    let fallback_dir = local_tmp
        .path()
        .join(PROJECT_INDEXES_SUBDIR)
        .join(&fallback_id);
    let uuid_dir = local_tmp.path().join(PROJECT_INDEXES_SUBDIR).join(uuid);

    fs::create_dir_all(fallback_dir.join("lancedb/entities.lance")).unwrap();
    fs::write(
        fallback_dir.join("lancedb/entities.lance/data"),
        b"fb-lance",
    )
    .unwrap();
    fs::write(fallback_dir.join("wiki-fts.sqlite"), b"fb-fts").unwrap();
    fs::write(fallback_dir.join("wiki-fts.sqlite-wal"), b"fb-wal").unwrap();
    fs::write(fallback_dir.join("wiki-fts.sqlite-shm"), b"fb-shm").unwrap();
    fs::create_dir_all(fallback_dir.join("wal")).unwrap();
    fs::write(fallback_dir.join("wal/intent.log"), b"fb-intent").unwrap();

    fs::create_dir_all(proj_tmp.path().join(".niko-buddy/lancedb/old.lance")).unwrap();
    fs::write(
        proj_tmp.path().join(".niko-buddy/lancedb/old.lance/data"),
        b"legacy-stale",
    )
    .unwrap();

    fs::create_dir_all(uuid_dir.join("wal")).unwrap();
    fs::write(uuid_dir.join("wal/intent.log"), b"uuid-existing-wal").unwrap();

    let ro_dir = resolve_project_local_index_dir(proj_tmp.path(), false)
        .unwrap()
        .unwrap();
    assert_eq!(ro_dir, uuid_dir);
    assert!(!uuid_dir.join("lancedb").exists());
    assert!(!uuid_dir.join("wiki-fts.sqlite").exists());

    let rw_dir = resolve_project_local_index_dir(proj_tmp.path(), true)
        .unwrap()
        .unwrap();
    assert_eq!(rw_dir, uuid_dir);
    assert_eq!(
        fs::read(uuid_dir.join("lancedb/entities.lance/data")).unwrap(),
        b"fb-lance"
    );
    assert_eq!(
        fs::read(uuid_dir.join("wiki-fts.sqlite")).unwrap(),
        b"fb-fts"
    );
    assert_eq!(
        fs::read(uuid_dir.join("wiki-fts.sqlite-wal")).unwrap(),
        b"fb-wal"
    );
    assert_eq!(
        fs::read(uuid_dir.join("wiki-fts.sqlite-shm")).unwrap(),
        b"fb-shm"
    );
    assert_eq!(
        fs::read(uuid_dir.join("wal/intent.log")).unwrap(),
        b"uuid-existing-wal"
    );
    assert!(fallback_dir.join("lancedb/entities.lance/data").is_file());

    let local_lance = resolve_lancedb_dir(proj_tmp.path());
    assert!(!maybe_migrate_legacy_lancedb(proj_tmp.path(), &local_lance).unwrap());
    assert!(!local_lance.join("old.lance").exists());
    let leftovers: Vec<_> = fs::read_dir(&uuid_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(".migrate-"))
        .collect();
    assert!(leftovers.is_empty());

    let fresh_proj = TempDir::new().unwrap();
    let ro_lance = resolve_lancedb_dir_readonly(fresh_proj.path());
    assert!(ro_lance.starts_with(local_tmp.path().join(PROJECT_INDEXES_SUBDIR)));
    assert!(!fresh_proj
        .path()
        .join(PROJECT_META_DIR)
        .join(PROJECT_IDENTITY_FILE)
        .exists());
}

#[test]
fn issue202_9_ensure_project_uuid_concurrent_opens_converge_to_single_uuid() {
    use std::sync::{Arc, Barrier};

    let proj_tmp = TempDir::new().unwrap();
    let proj_path = Arc::new(proj_tmp.path().to_path_buf());
    let threads = 16usize;
    let barrier = Arc::new(Barrier::new(threads));
    let mut handles = Vec::with_capacity(threads);

    for _ in 0..threads {
        let p = Arc::clone(&proj_path);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            ensure_project_uuid(&p).expect("ensure_project_uuid")
        }));
    }

    let ids: Vec<String> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let first = &ids[0];
    assert!(is_valid_project_uuid(first), "invalid uuid: {first}");
    for id in &ids {
        assert_eq!(id, first, "concurrent opens must never split project UUID");
    }
    assert_eq!(
        read_project_uuid_if_present(&proj_path).as_deref(),
        Some(first.as_str())
    );
}

#[test]
fn issue137_1_fts_migration_checkpoints_wal_transactions_into_migrated_db() {
    let local_tmp = TempDir::new().unwrap();
    let fallback_dir = local_tmp
        .path()
        .join(PROJECT_INDEXES_SUBDIR)
        .join("proj-waltest");
    let target_dir = local_tmp
        .path()
        .join(PROJECT_INDEXES_SUBDIR)
        .join("uuid-waltest");
    fs::create_dir_all(&fallback_dir).unwrap();

    let src_db = fallback_dir.join(WIKI_FTS_DB_FILE);
    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE t (v TEXT);
             INSERT INTO t(v) VALUES ('committed-in-wal');",
        )
        .unwrap();
    }

    let migrated = migrate_fts_component_if_missing(local_tmp.path(), &fallback_dir, &target_dir)
        .expect("migrate fts");
    assert!(migrated);
    let dst_db = target_dir.join(WIKI_FTS_DB_FILE);
    let conn = rusqlite::Connection::open(&dst_db).unwrap();
    let val: String = conn
        .query_row("SELECT v FROM t", [], |r| r.get(0))
        .expect("read migrated row");
    assert_eq!(val, "committed-in-wal");
}

#[test]
fn issue121_2_and_200_6_cleanup_leaked_test_dirs_and_legacy_index_migration() {
    let local_tmp = TempDir::new().unwrap();
    let leaked_dir = local_tmp
        .path()
        .join(PROJECT_INDEXES_SUBDIR)
        .join("leaked-uuid");
    let real_dir = local_tmp
        .path()
        .join(PROJECT_INDEXES_SUBDIR)
        .join("real-uuid");
    fs::create_dir_all(&leaked_dir).unwrap();
    fs::create_dir_all(&real_dir).unwrap();

    let make_db = |dir: &Path, vpath: &str| {
        let conn = rusqlite::Connection::open(dir.join(WIKI_FTS_DB_FILE)).unwrap();
        conn.execute_batch("CREATE TABLE wiki_docs (virtual_path TEXT);")
            .unwrap();
        conn.execute("INSERT INTO wiki_docs(virtual_path) VALUES (?1)", [vpath])
            .unwrap();
    };
    make_db(
        &leaked_dir,
        "C:/Users/me/AppData/Local/Temp/qmai_perf_wiki_fts_500/QM/chapters/ch1.md",
    );
    make_db(&real_dir, "D:/Novels/MyBook/QM/chapters/ch1.md");

    let removed = cleanup_leaked_test_project_indexes(local_tmp.path()).expect("cleanup");
    assert_eq!(removed, 1);
    assert!(!leaked_dir.exists());
    assert!(real_dir.exists());

    // #200.6: ensure_legacy_indexes_migrated migrates legacy FTS & removes legacy synced FTS files
    let proj_tmp = TempDir::new().unwrap();
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));
    let legacy_meta = proj_tmp.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&legacy_meta).unwrap();
    make_db(&legacy_meta, "D:/Novels/LegacyBook/QM/chapters/ch1.md");
    ensure_legacy_indexes_migrated(proj_tmp.path()).expect("ensure_legacy_indexes_migrated");
    assert!(!legacy_meta.join(WIKI_FTS_DB_FILE).exists());
    let (local_fts, is_local) = resolve_wiki_fts_db_path(proj_tmp.path(), false).unwrap();
    assert!(is_local);
    assert!(local_fts.is_file());
}

#[test]
fn issue_210_8_detects_and_optionally_cleans_unregistered_orphan_project_indexes() {
    let local_tmp = TempDir::new().unwrap();
    let known_proj = TempDir::new().unwrap();
    let known_uuid = ensure_project_uuid(known_proj.path()).expect("ensure known uuid");

    let idx_root = local_tmp.path().join(PROJECT_INDEXES_SUBDIR);
    let known_dir = idx_root.join(&known_uuid);
    let orphan_a = idx_root.join("orphan-uuid-aaaa");
    let orphan_b = idx_root.join("orphan-uuid-bbbb");
    fs::create_dir_all(known_dir.join(LANCEDB_DIR_NAME)).unwrap();
    fs::write(known_dir.join(WIKI_FTS_DB_FILE), vec![0u8; 64]).unwrap();

    fs::create_dir_all(orphan_a.join(LANCEDB_DIR_NAME)).unwrap();
    fs::write(
        orphan_a.join(LANCEDB_DIR_NAME).join("vec.bin"),
        vec![1u8; 512],
    )
    .unwrap();
    fs::create_dir_all(&orphan_b).unwrap();
    fs::write(orphan_b.join(WIKI_FTS_DB_FILE), vec![2u8; 128]).unwrap();

    let known_roots = vec![known_proj.path().to_path_buf()];
    let report =
        detect_orphan_project_indexes(local_tmp.path(), &known_roots).expect("detect orphans");
    assert_eq!(report.total_orphan_count, 2);
    assert_eq!(report.total_orphan_bytes, 640);
    assert_eq!(report.removed_count, 0);
    assert_eq!(report.orphans[0].dir_name, "orphan-uuid-aaaa");
    assert!(report.orphans[0].has_lancedb);
    assert!(!report.orphans[0].has_wiki_fts);
    assert_eq!(report.orphans[1].dir_name, "orphan-uuid-bbbb");
    assert!(report.orphans[1].has_wiki_fts);

    // dry_run=true 不删除磁盘文件
    let dry = cleanup_orphan_project_indexes(local_tmp.path(), &known_roots, true)
        .expect("dry run cleanup");
    assert_eq!(dry.removed_count, 0);
    assert!(orphan_a.is_dir() && orphan_b.is_dir() && known_dir.is_dir());

    // dry_run=false 仅删除孤儿目录，绝不触碰已注册项目索引
    let cleaned = cleanup_orphan_project_indexes(local_tmp.path(), &known_roots, false)
        .expect("real cleanup");
    assert_eq!(cleaned.removed_count, 2);
    assert!(!orphan_a.exists());
    assert!(!orphan_b.exists());
    assert!(known_dir.is_dir(), "known project index must remain intact");
}
