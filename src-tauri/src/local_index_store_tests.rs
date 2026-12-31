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

fn try_create_symlink_file(original: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(original, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(original, link).is_ok()
    }
}

fn try_create_symlink_dir(original: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(original, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(original, link).is_ok()
    }
}

#[test]
fn cov_deserialize_created_at_uuid_and_project_key_validation() {
    for invalid_json in [
        r#"{"id":"abc","createdAt":true}"#,
        r#"{"id":"abc","createdAt":[]}"#,
        r#"{"id":"abc","createdAt":{}}"#,
    ] {
        let err = serde_json::from_str::<ProjectIdentityFile>(invalid_json).unwrap_err();
        assert!(
            err.to_string().contains("invalid createdAt type"),
            "unexpected err for {invalid_json}: {err}"
        );
    }

    assert!(!is_valid_project_uuid("."));
    assert!(!is_valid_project_uuid("   "));
    assert!(!is_valid_project_uuid(&"a".repeat(129)));
    assert!(is_valid_project_uuid(&"a".repeat(128)));
    assert!(is_valid_project_uuid("proj_Valid-09"));
    assert!(!is_valid_project_uuid("bad.name"));
    assert!(!is_valid_project_uuid("bad\\name"));
    assert!(!is_valid_project_uuid("bad name"));

    let id_a = deterministic_project_fallback_id(Path::new("/tmp/novels/book_a/"));
    let id_b = deterministic_project_fallback_id(Path::new("/tmp/novels/book_a"));
    assert_eq!(id_a, id_b);
    assert!(id_a.starts_with("proj-"));
    assert_eq!(id_a.len(), 5 + 24);
    assert_eq!(
        normalize_project_key(Path::new("  /demo/path///  ")),
        "/demo/path"
    );

    let proj_tmp = TempDir::new().unwrap();
    let meta_dir = proj_tmp.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&meta_dir).unwrap();
    let meta_file = meta_dir.join(PROJECT_IDENTITY_FILE);
    fs::write(&meta_file, r#"{"id":"  trimmed_uuid-1  "}"#).unwrap();
    assert_eq!(
        read_project_uuid_if_present(proj_tmp.path()).as_deref(),
        Some("trimmed_uuid-1")
    );

    fs::remove_file(&meta_file).unwrap();
    fs::create_dir_all(&meta_file).unwrap();
    assert!(read_project_uuid_if_present(proj_tmp.path()).is_none());
    // Existing directory at project.json falls back cleanly without overwriting
    let fallback = ensure_project_uuid(proj_tmp.path()).expect("fallback for dir project.json");
    assert_eq!(fallback, deterministic_project_fallback_id(proj_tmp.path()));
    assert!(meta_file.is_dir());
}

#[test]
fn cov_project_override_guards_and_nested_root_overrides() {
    let dir_outer = TempDir::new().unwrap();
    let dir_inner = TempDir::new().unwrap();
    let dir_proj_a1 = TempDir::new().unwrap();
    let dir_proj_a2 = TempDir::new().unwrap();
    let proj_a = TempDir::new().unwrap();
    let proj_b = TempDir::new().unwrap();

    let outer = set_local_index_root_override(Some(dir_outer.path().to_path_buf()));
    assert_eq!(
        resolve_local_index_base().as_deref(),
        Some(dir_outer.path())
    );
    {
        let _inner = set_local_index_root_override(Some(dir_inner.path().to_path_buf()));
        assert_eq!(
            resolve_local_index_base().as_deref(),
            Some(dir_inner.path())
        );
    }
    assert_eq!(
        resolve_local_index_base().as_deref(),
        Some(dir_outer.path())
    );

    {
        let _p1 = set_local_index_root_override_for_project(
            proj_a.path(),
            dir_proj_a1.path().to_path_buf(),
        );
        assert_eq!(
            resolve_local_index_base_for_project(proj_a.path()).as_deref(),
            Some(dir_proj_a1.path())
        );
        assert_eq!(
            resolve_local_index_base_for_project(proj_b.path()).as_deref(),
            Some(dir_outer.path())
        );
        assert_eq!(
            resolve_local_index_base_for_project(Path::new("")).as_deref(),
            Some(dir_outer.path())
        );
        {
            let _p2 = set_local_index_root_override_for_project(
                proj_a.path(),
                dir_proj_a2.path().to_path_buf(),
            );
            assert_eq!(
                resolve_local_index_base_for_project(proj_a.path()).as_deref(),
                Some(dir_proj_a2.path())
            );
        }
        assert_eq!(
            resolve_local_index_base_for_project(proj_a.path()).as_deref(),
            Some(dir_proj_a1.path())
        );
    }
    assert_eq!(
        resolve_local_index_base_for_project(proj_a.path()).as_deref(),
        Some(dir_outer.path())
    );

    drop(outer);
    let _none = set_local_index_root_override(None);
    assert!(resolve_local_index_base().is_none());
    assert!(resolve_project_local_index_dir(proj_a.path(), true)
        .expect("ok none")
        .is_none());
}

#[test]
fn cov_ensure_project_uuid_mkdir_error_and_register_fts_edge_cases() {
    let proj_tmp = TempDir::new().unwrap();
    let local_tmp = TempDir::new().unwrap();
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    // Blocking `.niko-buddy` with a regular file forces LOCAL_INDEX_MKDIR_ERROR
    fs::write(proj_tmp.path().join(PROJECT_META_DIR), b"blocking-file").unwrap();
    let err = ensure_project_uuid(proj_tmp.path()).unwrap_err();
    assert!(err.contains("LOCAL_INDEX_MKDIR_ERROR"), "err={err}");
    let dir_err = resolve_project_local_index_dir(proj_tmp.path(), true).unwrap_err();
    assert!(dir_err.contains("LOCAL_INDEX_MKDIR_ERROR"));

    // validate_managed_local_index_path when managed_root does not yet exist
    let fresh_base = TempDir::new().unwrap();
    let managed_target = fresh_base
        .path()
        .join(PROJECT_INDEXES_SUBDIR)
        .join("uuid-1");
    assert!(validate_managed_local_index_path(fresh_base.path(), &managed_target).is_ok());

    // register_project_fts_db_path / lookup edge cases
    register_project_fts_db_path(Path::new(""), Path::new("ignored.sqlite"));
    let unique_proj = local_tmp.path().join("unregistered-unique-project");
    assert!(lookup_registered_project_fts_db_path(&unique_proj.to_string_lossy()).is_none());

    let db1 = local_tmp.path().join("db1.sqlite");
    let db2 = local_tmp.path().join("db2.sqlite");
    register_project_fts_db_path(&unique_proj, &db1);
    assert_eq!(
        lookup_registered_project_fts_db_path(&unique_proj.to_string_lossy()),
        Some(db1)
    );
    register_project_fts_db_path(&unique_proj, &db2);
    assert_eq!(
        lookup_registered_project_fts_db_path(&unique_proj.to_string_lossy()),
        Some(db2)
    );

    // Readonly FTS resolution does not create `.niko-buddy/project.json`
    let ro_proj = TempDir::new().unwrap();
    let (fts_path, is_local) = resolve_wiki_fts_db_path(ro_proj.path(), false).unwrap();
    assert!(is_local);
    assert!(fts_path
        .to_string_lossy()
        .contains(&deterministic_project_fallback_id(ro_proj.path())));
    assert!(!ro_proj
        .path()
        .join(PROJECT_META_DIR)
        .join(PROJECT_IDENTITY_FILE)
        .exists());
}

#[test]
fn cov_migrate_dir_and_copy_dir_no_symlinks_branches() {
    let base_tmp = TempDir::new().unwrap();
    let outside_tmp = TempDir::new().unwrap();
    let root = base_tmp.path().join(PROJECT_INDEXES_SUBDIR);
    let src_dir = root.join("src_proj").join(LANCEDB_DIR_NAME);
    let target_root = root.join("dst_proj");
    let dst_dir = target_root.join(LANCEDB_DIR_NAME);

    // Missing src_dir -> Ok(false)
    assert!(!migrate_dir_component_if_missing(
        base_tmp.path(),
        &src_dir,
        &dst_dir,
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap());

    // src_dir is a regular file -> Ok(false)
    fs::create_dir_all(src_dir.parent().unwrap()).unwrap();
    fs::write(&src_dir, b"not-a-dir").unwrap();
    assert!(!migrate_dir_component_if_missing(
        base_tmp.path(),
        &src_dir,
        &dst_dir,
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap());
    fs::remove_file(&src_dir).unwrap();

    // Outside managed root / traversal errors
    let outside_dir = outside_tmp.path().join("outside_lance");
    fs::create_dir_all(&outside_dir).unwrap();
    assert!(migrate_dir_component_if_missing(
        base_tmp.path(),
        &outside_dir,
        &dst_dir,
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_OUTSIDE_MANAGED_ROOT"));

    fs::create_dir_all(src_dir.join("nested/deep")).unwrap();
    fs::write(src_dir.join("nested/deep/chunk.bin"), b"deep-data").unwrap();
    assert!(migrate_dir_component_if_missing(
        base_tmp.path(),
        &src_dir,
        &root.join("dst_proj/../escape"),
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_TRAVERSAL_REJECTED"));

    // target_root blocked by a regular file -> LOCAL_INDEX_MKDIR_ERROR (Windows) or LOCAL_INDEX_STAT_ERROR (Linux ENOTDIR)
    fs::create_dir_all(&root).unwrap();
    fs::write(&target_root, b"blocking-file").unwrap();
    let blocked_dir_err = migrate_dir_component_if_missing(
        base_tmp.path(),
        &src_dir,
        &dst_dir,
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap_err();
    assert!(
        blocked_dir_err.contains("LOCAL_INDEX_MKDIR_ERROR")
            || blocked_dir_err.contains("LOCAL_INDEX_STAT_ERROR"),
        "unexpected err: {blocked_dir_err}"
    );
    fs::remove_file(&target_root).unwrap();

    // Happy path with nested subdirectories
    assert!(migrate_dir_component_if_missing(
        base_tmp.path(),
        &src_dir,
        &dst_dir,
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap());
    assert_eq!(
        fs::read(dst_dir.join("nested/deep/chunk.bin")).unwrap(),
        b"deep-data"
    );
    // Second call sees existing dst_dir -> Ok(false)
    assert!(!migrate_dir_component_if_missing(
        base_tmp.path(),
        &src_dir,
        &dst_dir,
        &target_root,
        LANCEDB_DIR_NAME,
    )
    .unwrap());

    // Direct copy_dir_no_symlinks error branches
    assert!(copy_dir_no_symlinks(
        &outside_tmp.path().join("nonexistent"),
        &outside_tmp.path().join("dst1")
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_STAT_ERROR"));

    let plain_file = outside_tmp.path().join("plain.txt");
    fs::write(&plain_file, b"hello").unwrap();
    assert!(
        copy_dir_no_symlinks(&plain_file, &outside_tmp.path().join("dst2"))
            .unwrap_err()
            .contains("LOCAL_INDEX_READDIR_ERROR")
    );

    let blocking_dst = outside_tmp.path().join("blocking_dst");
    fs::write(&blocking_dst, b"block").unwrap();
    assert!(copy_dir_no_symlinks(&src_dir, &blocking_dst)
        .unwrap_err()
        .contains("LOCAL_INDEX_MKDIR_ERROR"));
}

#[test]
fn cov_sqlite_validation_sidecar_staging_and_fts_migration_branches() {
    let base_tmp = TempDir::new().unwrap();
    let root = base_tmp.path().join(PROJECT_INDEXES_SUBDIR);
    let fb_dir = root.join("fb_fts");
    let dst_dir = root.join("dst_fts");
    fs::create_dir_all(&fb_dir).unwrap();
    fs::create_dir_all(&dst_dir).unwrap();

    // is_valid_sqlite_file branches
    let missing_db = fb_dir.join("missing.sqlite");
    assert!(!is_valid_sqlite_file(&missing_db));
    let short_db = fb_dir.join("short.sqlite");
    fs::write(&short_db, b"abc").unwrap();
    assert!(!is_valid_sqlite_file(&short_db));
    let garbage_db = fb_dir.join("garbage.sqlite");
    fs::write(&garbage_db, b"not-a-valid-sqlite-header-payload").unwrap();
    assert!(!is_valid_sqlite_file(&garbage_db));

    // try_checkpoint_sqlite_wal_truncate no-op branches (missing wal / non-sqlite main)
    try_checkpoint_sqlite_wal_truncate(&garbage_db);
    let fake_wal = PathBuf::from(format!("{}-wal", garbage_db.to_string_lossy()));
    fs::write(&fake_wal, b"fake-wal").unwrap();
    try_checkpoint_sqlite_wal_truncate(&garbage_db);

    // cleanup_staged_fts_files removes temp main + sidecar
    let tmp_main = dst_dir.join("tmp-main");
    let tmp_side = dst_dir.join("tmp-side");
    fs::write(&tmp_main, b"m").unwrap();
    fs::write(&tmp_side, b"s").unwrap();
    cleanup_staged_fts_files(&tmp_main, &[(tmp_side.clone(), dst_dir.join("unused"))]);
    assert!(!tmp_main.exists());
    assert!(!tmp_side.exists());

    // stage_fts_sidecars_for_migration: zero-byte sidecars and directory sidecars are skipped
    let src_db = fb_dir.join(WIKI_FTS_DB_FILE);
    let dst_db = dst_dir.join(WIKI_FTS_DB_FILE);
    fs::write(&src_db, b"fake-main").unwrap();
    let src_wal = PathBuf::from(format!("{}-wal", src_db.to_string_lossy()));
    let src_shm = PathBuf::from(format!("{}-shm", src_db.to_string_lossy()));
    fs::write(&src_wal, b"").unwrap();
    fs::create_dir_all(&src_shm).unwrap();
    let staged_empty =
        stage_fts_sidecars_for_migration(base_tmp.path(), &src_db, &dst_db, &dst_dir, "n1")
            .unwrap();
    assert!(staged_empty.is_empty());

    // Non-empty sidecar with invalid dst path -> Err and cleans up
    fs::write(&src_wal, b"non-empty-wal").unwrap();
    fs::remove_dir(&src_shm).unwrap();
    fs::write(&src_shm, b"non-empty-shm").unwrap();
    let outside_dst_db = base_tmp.path().join("outside.sqlite");
    assert!(stage_fts_sidecars_for_migration(
        base_tmp.path(),
        &src_db,
        &outside_dst_db,
        &dst_dir,
        "n2",
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_OUTSIDE_MANAGED_ROOT"));

    // Missing target_dir causes copy error
    let missing_target = root.join("missing_target_dir");
    assert!(stage_fts_sidecars_for_migration(
        base_tmp.path(),
        &src_db,
        &missing_target.join(WIKI_FTS_DB_FILE),
        &missing_target,
        "n3",
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_COPY_ERROR"));

    // migrate_fts_component_if_missing: existing dst_side is preserved instead of overwritten
    let dst_wal = PathBuf::from(format!("{}-wal", dst_db.to_string_lossy()));
    fs::write(&dst_wal, b"keep-existing-dst-wal").unwrap();
    assert!(migrate_fts_component_if_missing(base_tmp.path(), &fb_dir, &dst_dir).unwrap());
    assert_eq!(fs::read(&dst_db).unwrap(), b"fake-main");
    assert_eq!(fs::read(&dst_wal).unwrap(), b"keep-existing-dst-wal");
    // Second call sees dst_db already exists -> Ok(false)
    assert!(!migrate_fts_component_if_missing(base_tmp.path(), &fb_dir, &dst_dir).unwrap());

    // Missing src_db -> Ok(false); directory src_db -> Ok(false)
    let fb_empty = root.join("fb_empty");
    let dst_empty = root.join("dst_empty");
    fs::create_dir_all(&fb_empty).unwrap();
    assert!(!migrate_fts_component_if_missing(base_tmp.path(), &fb_empty, &dst_empty).unwrap());
    fs::create_dir_all(fb_empty.join(WIKI_FTS_DB_FILE)).unwrap();
    assert!(!migrate_fts_component_if_missing(base_tmp.path(), &fb_empty, &dst_empty).unwrap());

    // target_dir blocked by a file -> LOCAL_INDEX_MKDIR_ERROR (Windows) or LOCAL_INDEX_STAT_ERROR (Linux ENOTDIR)
    let blocked_target = root.join("blocked_fts_target");
    fs::write(&blocked_target, b"block").unwrap();
    let blocked_fts_err =
        migrate_fts_component_if_missing(base_tmp.path(), &fb_dir, &blocked_target).unwrap_err();
    assert!(
        blocked_fts_err.contains("LOCAL_INDEX_MKDIR_ERROR")
            || blocked_fts_err.contains("LOCAL_INDEX_STAT_ERROR"),
        "unexpected err: {blocked_fts_err}"
    );
}

#[test]
fn cov_maybe_migrate_fallback_and_lancedb_resolution_branches() {
    let local_tmp = TempDir::new().unwrap();
    let root = local_tmp.path().join(PROJECT_INDEXES_SUBDIR);
    fs::create_dir_all(&root).unwrap();

    // Missing fallback_dir -> Ok(false)
    let target_dir = root.join("uuid-fb-test");
    assert!(!maybe_migrate_fallback_local_index(
        local_tmp.path(),
        "proj-nonexistent",
        "uuid-fb-test",
        &target_dir,
    )
    .unwrap());

    // fallback_dir is a regular file -> Ok(false)
    fs::write(root.join("proj-file"), b"not-a-dir").unwrap();
    assert!(!maybe_migrate_fallback_local_index(
        local_tmp.path(),
        "proj-file",
        "uuid-fb-test",
        &target_dir,
    )
    .unwrap());

    // target_dir outside managed root -> Err
    let fb_real = root.join("proj-real-fb");
    fs::create_dir_all(fb_real.join(WAL_DIR_NAME)).unwrap();
    fs::write(fb_real.join(WAL_DIR_NAME).join("w.log"), b"wal-data").unwrap();
    assert!(maybe_migrate_fallback_local_index(
        local_tmp.path(),
        "proj-real-fb",
        "uuid-fb-test",
        &local_tmp.path().join("outside-target"),
    )
    .unwrap_err()
    .contains("LOCAL_INDEX_OUTSIDE_MANAGED_ROOT"));

    // First call migrates WAL; second call hits FALLBACK_MIGRATION_DONE cache -> Ok(false)
    assert!(maybe_migrate_fallback_local_index(
        local_tmp.path(),
        "proj-real-fb",
        "uuid-fb-test",
        &target_dir,
    )
    .unwrap());
    assert_eq!(
        fs::read(target_dir.join(WAL_DIR_NAME).join("w.log")).unwrap(),
        b"wal-data"
    );
    assert!(!maybe_migrate_fallback_local_index(
        local_tmp.path(),
        "proj-real-fb",
        "uuid-fb-test",
        &target_dir,
    )
    .unwrap());

    // resolve_lancedb_dir / resolve_lancedb_dir_readonly branches
    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    // Nonexistent project_root does not create project.json
    let missing_proj = local_tmp.path().join("does-not-exist-proj");
    let lance_missing = resolve_lancedb_dir(&missing_proj);
    assert!(lance_missing.starts_with(&root));
    assert!(!missing_proj.exists());

    // resolve_lancedb_dir_readonly: falls back to proj-<hash>/lancedb when primary is absent
    let ro_proj = TempDir::new().unwrap();
    let ro_uuid = ensure_project_uuid(ro_proj.path()).unwrap();
    let ro_fb_id = deterministic_project_fallback_id(ro_proj.path());
    let ro_primary = root.join(&ro_uuid).join(LANCEDB_DIR_NAME);
    let ro_fallback = root.join(&ro_fb_id).join(LANCEDB_DIR_NAME);
    // Neither exists -> returns primary
    assert_eq!(resolve_lancedb_dir_readonly(ro_proj.path()), ro_primary);
    // Fallback exists, primary does not -> returns fallback
    fs::create_dir_all(&ro_fallback).unwrap();
    assert_eq!(resolve_lancedb_dir_readonly(ro_proj.path()), ro_fallback);
    // Primary exists -> returns primary
    fs::create_dir_all(&ro_primary).unwrap();
    assert_eq!(resolve_lancedb_dir_readonly(ro_proj.path()), ro_primary);

    // resolve_lancedb_dir: second call hits LEGACY_LANCEDB_MIGRATION_DONE cache
    let _ = resolve_lancedb_dir(ro_proj.path());
    let _ = resolve_lancedb_dir(ro_proj.path());

    // resolve_lancedb_dir: legacy migration failure logs warn and still returns local path
    let err_proj = TempDir::new().unwrap();
    let err_uuid = ensure_project_uuid(err_proj.path()).unwrap();
    fs::create_dir_all(
        err_proj
            .path()
            .join(PROJECT_META_DIR)
            .join(LANCEDB_DIR_NAME),
    )
    .unwrap();
    fs::write(
        err_proj
            .path()
            .join(PROJECT_META_DIR)
            .join(LANCEDB_DIR_NAME)
            .join("part.bin"),
        b"x",
    )
    .unwrap();
    // Block local_dir with a regular file so copy_dir_no_symlinks fails
    fs::write(root.join(&err_uuid), b"block-local-dir").unwrap();
    let returned = resolve_lancedb_dir(err_proj.path());
    assert_eq!(returned, root.join(&err_uuid).join(LANCEDB_DIR_NAME));

    // maybe_migrate_legacy_lancedb edge cases
    let same_legacy = ro_proj.path().join(PROJECT_META_DIR).join(LANCEDB_DIR_NAME);
    assert!(!maybe_migrate_legacy_lancedb(ro_proj.path(), &same_legacy).unwrap());
    assert!(
        !maybe_migrate_legacy_lancedb(ro_proj.path(), &local_tmp.path().join("fresh-dst")).unwrap()
    );
    fs::write(&same_legacy, b"file-not-dir").unwrap();
    assert!(
        !maybe_migrate_legacy_lancedb(ro_proj.path(), &local_tmp.path().join("fresh-dst2"))
            .unwrap()
    );

    // None override falls back to `<project>/.niko-buddy/lancedb`
    drop(_guard);
    let _none = set_local_index_root_override(None);
    assert_eq!(resolve_lancedb_dir(ro_proj.path()), same_legacy);
    assert_eq!(resolve_lancedb_dir_readonly(ro_proj.path()), same_legacy);
}

#[test]
fn cov_cleanup_legacy_fts_and_ensure_legacy_indexes_migrated_branches() {
    let local_tmp = TempDir::new().unwrap();
    let proj_tmp = TempDir::new().unwrap();

    // Nonexistent project_root -> Ok(())
    let missing_proj = local_tmp.path().join("missing-proj");
    ensure_legacy_indexes_migrated(&missing_proj).unwrap();

    // Override None -> Ok(())
    {
        let _none = set_local_index_root_override(None);
        ensure_legacy_indexes_migrated(proj_tmp.path()).unwrap();
    }

    let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

    // Project with no legacy files -> Ok(())
    ensure_legacy_indexes_migrated(proj_tmp.path()).unwrap();

    // cleanup_legacy_synced_fts_files removes main/-wal/-shm and preserves unrelated files
    let meta_dir = proj_tmp.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&meta_dir).unwrap();
    let legacy_fts = meta_dir.join(WIKI_FTS_DB_FILE);
    let legacy_wal = PathBuf::from(format!("{}-wal", legacy_fts.to_string_lossy()));
    let legacy_shm = PathBuf::from(format!("{}-shm", legacy_fts.to_string_lossy()));
    let unrelated = meta_dir.join("keep.sqlite");
    fs::write(&legacy_fts, b"db").unwrap();
    fs::write(&legacy_wal, b"wal").unwrap();
    fs::write(&legacy_shm, b"shm").unwrap();
    fs::write(&unrelated, b"keep").unwrap();
    cleanup_legacy_synced_fts_files(proj_tmp.path());
    assert!(!legacy_fts.exists());
    assert!(!legacy_wal.exists());
    assert!(!legacy_shm.exists());
    assert!(unrelated.is_file());

    // cleanup_legacy_synced_fts_files does not remove directories
    fs::create_dir_all(&legacy_fts).unwrap();
    cleanup_legacy_synced_fts_files(proj_tmp.path());
    assert!(legacy_fts.is_dir());
    fs::remove_dir(&legacy_fts).unwrap();

    // When local_fts ALREADY exists, ensure_legacy_indexes_migrated preserves local_fts and deletes legacy_fts
    let (local_fts, is_local) = resolve_wiki_fts_db_path(proj_tmp.path(), true).unwrap();
    assert!(is_local);
    fs::create_dir_all(local_fts.parent().unwrap()).unwrap();
    fs::write(&local_fts, b"existing-local-fts").unwrap();
    fs::write(&legacy_fts, b"stale-legacy-fts").unwrap();
    fs::write(&legacy_wal, b"stale-wal").unwrap();
    ensure_legacy_indexes_migrated(proj_tmp.path()).unwrap();
    assert_eq!(fs::read(&local_fts).unwrap(), b"existing-local-fts");
    assert!(!legacy_fts.exists());
    assert!(!legacy_wal.exists());
}

#[test]
fn cov_leaked_test_cleanup_and_orphan_detection_edge_cases() {
    for leaked in [
        "/var/temp/qmai_run/a.md",
        "/tmp/qmai_run/a.md",
        "/users/x/Temp/niko-buddy-123/a.md",
        "/tmp/niko-buddy-123/a.md",
        "/var/temp/niko-kg-refs-9/a.md",
        "/work/.tmpABC/a.md",
        r"C:\Users\me\AppData\Local\Temp\qmai_win\ch1.md",
    ] {
        assert!(
            is_leaked_test_virtual_path(leaked),
            "should match: {leaked}"
        );
    }
    assert!(!is_leaked_test_virtual_path(
        "/home/writer/novels/book/ch1.md"
    ));

    // Missing project-indexes dir -> 0 removed / empty orphan report
    let empty_base = TempDir::new().unwrap();
    assert_eq!(
        cleanup_leaked_test_project_indexes(empty_base.path()).unwrap(),
        0
    );
    let empty_report = detect_orphan_project_indexes(empty_base.path(), &[]).unwrap();
    assert_eq!(empty_report.total_orphan_count, 0);
    assert_eq!(empty_report.total_orphan_bytes, 0);
    assert!(empty_report.orphans.is_empty());
    let empty_cleaned = cleanup_orphan_project_indexes(empty_base.path(), &[], false).unwrap();
    assert_eq!(empty_cleaned.removed_count, 0);

    // Various skipped dirs in cleanup_leaked_test_project_indexes
    let base = TempDir::new().unwrap();
    let idx_root = base.path().join(PROJECT_INDEXES_SUBDIR);
    fs::create_dir_all(&idx_root).unwrap();
    fs::write(idx_root.join("stray-file.txt"), b"ignore").unwrap();

    let no_fts = idx_root.join("dir-no-fts");
    fs::create_dir_all(&no_fts).unwrap();

    let bad_sqlite = idx_root.join("dir-bad-sqlite");
    fs::create_dir_all(&bad_sqlite).unwrap();
    fs::write(bad_sqlite.join(WIKI_FTS_DB_FILE), b"corrupt-bytes").unwrap();

    let no_table = idx_root.join("dir-no-table");
    fs::create_dir_all(&no_table).unwrap();
    {
        let conn = rusqlite::Connection::open(no_table.join(WIKI_FTS_DB_FILE)).unwrap();
        conn.execute_batch("CREATE TABLE other_tbl (x TEXT);")
            .unwrap();
    }

    let empty_table = idx_root.join("dir-empty-table");
    fs::create_dir_all(&empty_table).unwrap();
    {
        let conn = rusqlite::Connection::open(empty_table.join(WIKI_FTS_DB_FILE)).unwrap();
        conn.execute_batch("CREATE TABLE wiki_docs (virtual_path TEXT);")
            .unwrap();
    }

    let mixed_dir = idx_root.join("dir-mixed");
    fs::create_dir_all(&mixed_dir).unwrap();
    {
        let conn = rusqlite::Connection::open(mixed_dir.join(WIKI_FTS_DB_FILE)).unwrap();
        conn.execute_batch(
            "CREATE TABLE wiki_docs (virtual_path TEXT);
             INSERT INTO wiki_docs VALUES ('/tmp/niko-buddy-1/a.md');
             INSERT INTO wiki_docs VALUES ('/home/user/MyBook/ch1.md');",
        )
        .unwrap();
    }

    let leaked_only = idx_root.join("dir-leaked-only");
    fs::create_dir_all(&leaked_only).unwrap();
    {
        let conn = rusqlite::Connection::open(leaked_only.join(WIKI_FTS_DB_FILE)).unwrap();
        conn.execute_batch(
            "CREATE TABLE wiki_docs (virtual_path TEXT);
             INSERT INTO wiki_docs VALUES ('/tmp/niko-buddy-99/ch1.md');
             INSERT INTO wiki_docs VALUES ('/work/.tmpXYZ/ch2.md');",
        )
        .unwrap();
    }

    let removed = cleanup_leaked_test_project_indexes(base.path()).unwrap();
    assert_eq!(removed, 1);
    assert!(!leaked_only.exists());
    assert!(no_fts.is_dir());
    assert!(bad_sqlite.is_dir());
    assert!(no_table.is_dir());
    assert!(empty_table.is_dir());
    assert!(mixed_dir.is_dir());

    // Orphan detection: fallback-only known project + tie-break sorting + nested size calculation
    let orphan_base = TempDir::new().unwrap();
    let orphan_root = orphan_base.path().join(PROJECT_INDEXES_SUBDIR);
    fs::create_dir_all(&orphan_root).unwrap();
    fs::write(orphan_root.join("not-a-dir"), b"1234").unwrap();

    let known_no_uuid = TempDir::new().unwrap();
    let known_fb_id = deterministic_project_fallback_id(known_no_uuid.path());
    let known_fb_dir = orphan_root.join(&known_fb_id);
    fs::create_dir_all(&known_fb_dir).unwrap();
    fs::write(known_fb_dir.join("keep.bin"), [0u8; 100]).unwrap();

    let orph_b = orphan_root.join("orphan-b");
    let orph_a = orphan_root.join("orphan-a");
    let orph_big = orphan_root.join("orphan-big");
    fs::create_dir_all(orph_b.join("sub")).unwrap();
    fs::write(orph_b.join("sub/f.bin"), [1u8; 50]).unwrap();
    fs::create_dir_all(orph_a.join("sub")).unwrap();
    fs::write(orph_a.join("sub/f.bin"), [2u8; 50]).unwrap();
    fs::create_dir_all(orph_big.join("nested/deep")).unwrap();
    fs::write(orph_big.join("nested/deep/big.bin"), [3u8; 200]).unwrap();

    let known_roots = [known_no_uuid.path().to_path_buf()];
    let report = detect_orphan_project_indexes(orphan_base.path(), &known_roots).unwrap();
    assert_eq!(report.total_orphan_count, 3);
    assert_eq!(report.total_orphan_bytes, 300);
    assert_eq!(report.orphans[0].dir_name, "orphan-big");
    assert_eq!(report.orphans[1].dir_name, "orphan-a");
    assert_eq!(report.orphans[2].dir_name, "orphan-b");

    let cleaned = cleanup_orphan_project_indexes(orphan_base.path(), &known_roots, false).unwrap();
    assert_eq!(cleaned.removed_count, 3);
    assert!(known_fb_dir.is_dir());
}

#[test]
fn cov_symlink_rejection_paths_cross_platform() {
    let tmp = TempDir::new().unwrap();
    let real_file = tmp.path().join("real.json");
    let real_dir = tmp.path().join("real_dir");
    fs::write(
        &real_file,
        r#"{"id":"550e8400-e29b-41d4-a716-446655440000"}"#,
    )
    .unwrap();
    fs::create_dir_all(&real_dir).unwrap();
    fs::write(real_dir.join("inner.bin"), b"inner").unwrap();

    // 1) File symlink checks
    let proj_sym = TempDir::new().unwrap();
    let meta_dir = proj_sym.path().join(PROJECT_META_DIR);
    fs::create_dir_all(&meta_dir).unwrap();
    let sym_meta = meta_dir.join(PROJECT_IDENTITY_FILE);
    if try_create_symlink_file(&real_file, &sym_meta) {
        assert!(read_project_uuid_if_present(proj_sym.path()).is_none());
        let err = ensure_project_uuid(proj_sym.path()).unwrap_err();
        assert!(err.contains("LOCAL_INDEX_SYMLINK_REJECTED"), "err={err}");
    }

    // 2) Directory symlink & child symlink checks
    let base = TempDir::new().unwrap();
    let idx_root = base.path().join(PROJECT_INDEXES_SUBDIR);
    fs::create_dir_all(&idx_root).unwrap();

    let sym_fallback = idx_root.join("proj-sym-fb");
    if try_create_symlink_dir(&real_dir, &sym_fallback) {
        let err = maybe_migrate_fallback_local_index(
            base.path(),
            "proj-sym-fb",
            "uuid-target",
            &idx_root.join("uuid-target"),
        )
        .unwrap_err();
        assert!(err.contains("LOCAL_INDEX_SYMLINK_REJECTED"), "err={err}");

        assert!(migrate_dir_component_if_missing(
            base.path(),
            &sym_fallback,
            &idx_root.join("uuid-target").join(LANCEDB_DIR_NAME),
            &idx_root.join("uuid-target"),
            LANCEDB_DIR_NAME,
        )
        .unwrap_err()
        .contains("LOCAL_INDEX_SYMLINK_REJECTED"));

        assert!(
            copy_dir_no_symlinks(&sym_fallback, &tmp.path().join("copy-out"))
                .unwrap_err()
                .contains("LOCAL_INDEX_SYMLINK_REJECTED")
        );

        assert!(
            validate_managed_local_index_path(base.path(), &sym_fallback.join("child")).is_err()
        );

        // Orphan detector & leaked cleanup ignore symlink entries in project-indexes/
        let report = detect_orphan_project_indexes(base.path(), &[]).unwrap();
        assert_eq!(report.total_orphan_count, 0);
        assert_eq!(cleanup_leaked_test_project_indexes(base.path()).unwrap(), 0);
    }

    // 3) Symlink child inside copy_dir_no_symlinks & dir_size_bytes_no_symlink is skipped
    let copy_src = tmp.path().join("copy_src");
    let copy_dst = tmp.path().join("copy_dst");
    fs::create_dir_all(&copy_src).unwrap();
    fs::write(copy_src.join("normal.bin"), b"12345").unwrap();
    if try_create_symlink_file(&real_file, &copy_src.join("link.json")) {
        copy_dir_no_symlinks(&copy_src, &copy_dst).unwrap();
        assert!(copy_dst.join("normal.bin").is_file());
        assert!(!copy_dst.join("link.json").exists());
        assert_eq!(dir_size_bytes_no_symlink(&copy_src), 5);
    }

    // 4) Symlink legacy lancedb returns Ok(false)
    let proj_legacy = TempDir::new().unwrap();
    fs::create_dir_all(proj_legacy.path().join(PROJECT_META_DIR)).unwrap();
    let sym_legacy = proj_legacy
        .path()
        .join(PROJECT_META_DIR)
        .join(LANCEDB_DIR_NAME);
    if try_create_symlink_dir(&real_dir, &sym_legacy) {
        assert!(
            !maybe_migrate_legacy_lancedb(proj_legacy.path(), &tmp.path().join("dst_lance"))
                .unwrap()
        );
    }

    // 5) Symlink FTS db & sidecar rejection
    let fts_fb = idx_root.join("fb_sym_fts");
    let fts_dst = idx_root.join("dst_sym_fts");
    fs::create_dir_all(&fts_fb).unwrap();
    let sym_db = fts_fb.join(WIKI_FTS_DB_FILE);
    if try_create_symlink_file(&real_file, &sym_db) {
        assert!(
            migrate_fts_component_if_missing(base.path(), &fts_fb, &fts_dst)
                .unwrap_err()
                .contains("LOCAL_INDEX_SYMLINK_REJECTED")
        );
    }

    let fts_side_fb = idx_root.join("fb_sym_side");
    fs::create_dir_all(&fts_side_fb).unwrap();
    let real_db = fts_side_fb.join(WIKI_FTS_DB_FILE);
    fs::write(&real_db, b"db").unwrap();
    let sym_wal = PathBuf::from(format!("{}-wal", real_db.to_string_lossy()));
    if try_create_symlink_file(&real_file, &sym_wal) {
        assert!(stage_fts_sidecars_for_migration(
            base.path(),
            &real_db,
            &fts_dst.join(WIKI_FTS_DB_FILE),
            &fts_dst,
            "sym",
        )
        .unwrap_err()
        .contains("LOCAL_INDEX_SYMLINK_REJECTED"));
    }
}
