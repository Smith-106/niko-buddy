// SPDX-License-Identifier: GPL-3.0-only

use super::*;
use std::cell::Cell;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-wiki-fts-repair-{tag}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn header_and_error_classification_cover_all_predicates() {
    let dir = temp_dir("predicates");
    let missing = dir.join("missing.sqlite");
    assert!(!has_corrupt_sqlite_header(&missing));
    assert!(!has_corrupt_sqlite_header(&dir));

    let empty = dir.join("empty.sqlite");
    fs::write(&empty, b"").unwrap();
    assert!(!has_corrupt_sqlite_header(&empty));

    let short = dir.join("short.sqlite");
    fs::write(&short, b"abc").unwrap();
    assert!(has_corrupt_sqlite_header(&short));

    let bad_magic = dir.join("bad.sqlite");
    fs::write(&bad_magic, b"NOT_SQLITE_HEADER_BYTES").unwrap();
    assert!(has_corrupt_sqlite_header(&bad_magic));

    let valid = dir.join("valid.sqlite");
    fs::write(&valid, SQLITE_HEADER_MAGIC).unwrap();
    assert!(!has_corrupt_sqlite_header(&valid));

    for locked in [
        "database is locked",
        "SQLITE_BUSY",
        "database table is locked",
        "database schema is locked",
        "resource locked",
    ] {
        assert!(!is_sqlite_corruption_error(locked), "{locked}");
    }
    for corrupt in [
        "SQLITE_CORRUPT_QUICK_CHECK: bad btree",
        "database disk image is malformed",
        "file is not a database",
        "malformed database schema",
        "malformed inverted index",
        "database corruption detected",
        "SQLITE_CORRUPT",
        "SQLITE_NOTADB",
        "page malformed",
    ] {
        assert!(is_sqlite_corruption_error(corrupt), "{corrupt}");
    }
    assert!(!is_sqlite_corruption_error("permission denied"));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn quarantine_handles_not_found_non_file_collision_retry_and_sidecar_rollback() {
    let dir = temp_dir("quarantine");
    let missing = dir.join("none.sqlite");
    assert_eq!(
        quarantine_corrupt_wiki_fts_files(&missing).expect("missing ok"),
        None
    );

    let dir_db = dir.join("dir.sqlite");
    fs::create_dir_all(&dir_db).unwrap();
    assert!(quarantine_corrupt_wiki_fts_files(&dir_db).is_err());

    #[cfg(unix)]
    {
        let target = dir.join("real.sqlite");
        fs::write(&target, b"junk").unwrap();
        let sym = dir.join("sym.sqlite");
        std::os::unix::fs::symlink(&target, &sym).unwrap();
        assert!(quarantine_corrupt_wiki_fts_files(&sym).is_err());
    }

    let db = dir.join("wiki-fts.sqlite");
    let wal = dir.join("wiki-fts.sqlite-wal");
    let shm = dir.join("wiki-fts.sqlite-shm");
    fs::write(&db, b"corrupt-db").unwrap();
    fs::write(&wal, b"corrupt-wal").unwrap();
    fs::write(&shm, b"corrupt-shm").unwrap();
    let attempts = Cell::new(0u32);
    let quarantined = quarantine_corrupt_wiki_fts_files_with(&db, |src, dst| {
        let n = attempts.get();
        attempts.set(n + 1);
        if n == 0 {
            return Err(std::io::Error::from_raw_os_error(32));
        }
        fs::rename(src, dst)
    })
    .expect("retryable rename ok")
    .expect("quarantined path");
    assert!(!db.exists());
    assert!(!wal.exists());
    assert!(!shm.exists());
    assert!(quarantined.exists());

    let db2 = dir.join("exhaust.sqlite");
    fs::write(&db2, b"corrupt-db2").unwrap();
    let err = quarantine_corrupt_wiki_fts_files_with(&db2, |_src, _dst| {
        Err(std::io::Error::from_raw_os_error(32))
    })
    .expect_err("exhausted retries must fail");
    assert!(err.contains("隔离损坏"));

    let db3 = dir.join("rollback-dir.sqlite");
    let wal3 = dir.join("rollback-dir.sqlite-wal");
    fs::write(&db3, b"primary").unwrap();
    fs::create_dir_all(&wal3).unwrap();
    let err3 = quarantine_corrupt_wiki_fts_files(&db3).expect_err("dir sidecar must rollback");
    assert!(err3.contains("已回滚主库"));
    assert!(db3.exists());

    let db4 = dir.join("rollback-shm.sqlite");
    let wal4 = dir.join("rollback-shm.sqlite-wal");
    let shm4 = dir.join("rollback-shm.sqlite-shm");
    fs::write(&db4, b"primary4").unwrap();
    fs::write(&wal4, b"wal4").unwrap();
    fs::write(&shm4, b"shm4").unwrap();
    let err4 = quarantine_corrupt_wiki_fts_files_with(&db4, |src, dst| {
        if src.to_string_lossy().ends_with("-shm") {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "blocked shm",
            ));
        }
        fs::rename(src, dst)
    })
    .expect_err("shm rename failure must rollback");
    assert!(err4.contains("已回滚主库"));
    assert!(db4.exists());
    assert!(wal4.exists());

    let db5 = dir.join("rollback-fail.sqlite");
    let wal5 = dir.join("rollback-fail.sqlite-wal");
    let shm5 = dir.join("rollback-fail.sqlite-shm");
    fs::write(&db5, b"primary5").unwrap();
    fs::write(&wal5, b"wal5").unwrap();
    fs::write(&shm5, b"shm5").unwrap();
    let step = Cell::new(0u32);
    let _ = quarantine_corrupt_wiki_fts_files_with(&db5, |src, dst| {
        let n = step.get();
        step.set(n + 1);
        if n < 2 {
            fs::rename(src, dst)
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "fail shm and rollback",
            ))
        }
    })
    .expect_err("must report error even if rollback fails");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn self_heal_recovers_corrupt_header_and_runtime_corruption_and_propagates_other_errors() {
    let dir = temp_dir("self-heal");
    let db = dir.join("wiki-fts.sqlite");
    fs::write(&db, b"totally-corrupt-header-data-0123456789").unwrap();

    let (conn, healed) =
        open_write_connection_with_self_heal(&db).expect("corrupt header self-heal");
    assert!(healed);
    verify_sqlite_quick_check(&conn).expect("fresh db passes quick_check");
    drop(conn);

    let (conn2, healed2) = open_write_connection_with_self_heal(&db).expect("clean open");
    assert!(!healed2);
    drop(conn2);

    let calls = Cell::new(0u32);
    let (val, healed3) = run_with_self_heal(&db, "test-op", |_c| {
        let n = calls.get();
        calls.set(n + 1);
        if n == 0 {
            Err("database disk image is malformed".to_string())
        } else {
            Ok(42usize)
        }
    })
    .expect("retry after corruption succeeds");
    assert_eq!(val, 42);
    assert!(healed3);
    assert_eq!(calls.get(), 2);

    let err = run_with_self_heal(&db, "test-op-noncorrupt", |_c| -> Result<(), String> {
        Err("database is locked".to_string())
    })
    .expect_err("non-corruption error must propagate");
    assert!(err.contains("database is locked"));

    // Corrupt B-tree page with valid SQLite header triggers quick_check failure & self-heal
    let btree_db = dir.join("btree-corrupt.sqlite");
    {
        let conn = Connection::open(&btree_db).expect("create btree db");
        conn.execute_batch(
            "PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE; CREATE TABLE t(x TEXT); INSERT INTO t VALUES (zeroblob(6000));",
        )
        .expect("seed btree db");
    }
    let mut raw_bytes = fs::read(&btree_db).expect("read btree db");
    assert!(raw_bytes.len() >= 8192);
    for b in &mut raw_bytes[4096..4200] {
        *b = 0xFF;
    }
    fs::write(&btree_db, &raw_bytes).expect("write corrupted btree page");
    assert!(!has_corrupt_sqlite_header(&btree_db));
    let (healed_conn, was_healed) =
        open_write_connection_with_self_heal(&btree_db).expect("btree corruption self-heal");
    assert!(was_healed);
    verify_sqlite_quick_check(&healed_conn).expect("healed btree db ok");
    drop(healed_conn);

    // Non-corruption open error (directory path) propagates directly
    let dir_as_db = dir.join("dir-db");
    fs::create_dir_all(&dir_as_db).unwrap();
    assert!(open_write_connection_with_self_heal(&dir_as_db).is_err());

    // Retry failure after self-heal quarantine propagates error
    let retry_calls = Cell::new(0u32);
    let retry_err = run_with_self_heal(&db, "retry-fail-op", |_c| -> Result<(), String> {
        let n = retry_calls.get();
        retry_calls.set(n + 1);
        if n == 0 {
            Err("database disk image is malformed".to_string())
        } else {
            Err("still failing after recreate".to_string())
        }
    })
    .expect_err("retry failure must propagate");
    assert!(retry_err.contains("still failing"), "{retry_err}");
    assert_eq!(retry_calls.get(), 2);

    // evaluate_quick_check_rows: empty, item error, non-ok issue, ok
    let mut empty_iter = std::iter::empty::<Result<String, String>>();
    assert!(evaluate_quick_check_rows(&mut empty_iter)
        .unwrap_err()
        .contains("returned no rows"));

    let mut err_iter = [Err::<String, String>("row read boom".into())].into_iter();
    assert!(evaluate_quick_check_rows(&mut err_iter)
        .unwrap_err()
        .contains("row read boom"));

    let mut issue_iter = [Ok("ok".to_string()), Ok("corrupt leaf page".to_string())].into_iter();
    assert!(evaluate_quick_check_rows(&mut issue_iter)
        .unwrap_err()
        .contains("corrupt leaf page"));

    let mut ok_iter = [Ok("OK".to_string())].into_iter();
    evaluate_quick_check_rows(&mut ok_iter).expect("ok quick check");

    // Deterministic quarantine filename collision loop
    let col_db = dir.join("collide.sqlite");
    fs::write(&col_db, b"corrupt-primary").unwrap();
    fs::write(dir.join("collide.sqlite.corrupt-4242"), b"existing-0").unwrap();
    fs::write(dir.join("collide.sqlite.corrupt-4242-1"), b"existing-1").unwrap();
    let col_dst =
        quarantine_corrupt_wiki_fts_files_at_epoch(&col_db, 4242, |from, to| fs::rename(from, to))
            .expect("collision quarantine ok")
            .expect("quarantined path");
    assert_eq!(
        col_dst.file_name().and_then(|n| n.to_str()),
        Some("collide.sqlite.corrupt-4242-2")
    );

    #[cfg(unix)]
    {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        use std::os::unix::fs::PermissionsExt;

        // Non-NotFound symlink_metadata error (ENOTDIR under regular file)
        let blocker = dir.join("blocker-file");
        fs::write(&blocker, b"not-a-dir").unwrap();
        assert!(quarantine_corrupt_wiki_fts_files(&blocker.join("child.sqlite")).is_err());

        // Non-UTF-8 regular filename triggers invalid filename error
        let non_utf8 = dir.join(OsString::from_vec(vec![b'b', b'a', b'd', 0xff]));
        if fs::write(&non_utf8, b"bad").is_ok() {
            assert!(quarantine_corrupt_wiki_fts_files(&non_utf8)
                .unwrap_err()
                .contains("文件名无效"));
            let _ = fs::remove_file(&non_utf8);
        }

        // Symlink sidecar triggers rollback
        let sym_db = dir.join("sym-sidecar.sqlite");
        let sym_target = dir.join("sym-sidecar-target");
        fs::write(&sym_db, b"corrupt").unwrap();
        fs::write(&sym_target, b"wal-target").unwrap();
        std::os::unix::fs::symlink(&sym_target, dir.join("sym-sidecar.sqlite-wal")).unwrap();
        assert!(quarantine_corrupt_wiki_fts_files(&sym_db)
            .unwrap_err()
            .contains("已回滚主库"));
        assert!(sym_db.exists());

        // Unreadable file returns false from has_corrupt_sqlite_header (skip if running as root)
        let unreadable = dir.join("unreadable.sqlite");
        fs::write(&unreadable, b"corrupt-bytes").unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::File::open(&unreadable).is_err() {
            assert!(!has_corrupt_sqlite_header(&unreadable));
        }
        let _ = fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o644));
    }

    let _ = fs::remove_dir_all(&dir);
}
