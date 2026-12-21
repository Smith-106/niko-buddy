// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-refpack-w3c6-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if let Ok(mut cache) = PACK_CACHE.lock() {
            if let Ok(canon) = std::fs::canonicalize(&self.path) {
                cache.retain(|h| !h.key.canonical_path.starts_with(&canon));
            }
        }
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c6_open_readonly_pack_corrupt_schema_page_and_empty_meta() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("schema-corrupt");

    // 1. Corrupt B-tree page 1 type byte (offset 100) while keeping the 100-byte SQLite header intact:
    // PRAGMA setup succeeds, then `SELECT COUNT(*) FROM sqlite_master` hits REFERENCE_PACK_SCHEMA_CHECK_FAILED (L187).
    let btree_bad = tmp.path.join("bad_btree.sqlite");
    {
        let c = Connection::open(&btree_bad).expect("create sqlite");
        c.execute_batch("CREATE TABLE dummy(x INT);")
            .expect("create table");
    }
    let mut raw = std::fs::read(&btree_bad).expect("read sqlite");
    assert!(raw.len() > 120, "sqlite file too small");
    raw[100] = 0xFF;
    std::fs::write(&btree_bad, &raw).expect("write corrupt sqlite");

    let err = open_readonly_pack(&btree_bad).expect_err("corrupt btree must fail");
    assert!(
        err.contains("REFERENCE_PACK_SCHEMA_CHECK_FAILED")
            || err.contains("REFERENCE_PACK_PRAGMA_FAILED"),
        "unexpected err: {err}"
    );

    // 2. Empty `pack_meta` table exercises inspect_pack_sync L461 exit with defaults.
    let empty_meta = tmp.path.join("empty_meta.sqlite");
    {
        let c = Connection::open(&empty_meta).expect("create empty_meta");
        c.execute_batch(
            "CREATE TABLE pack_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE wiki_pages(
               rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
               id TEXT NOT NULL UNIQUE,
               collection TEXT NOT NULL,
               kb_id TEXT NOT NULL,
               kb_name TEXT NOT NULL,
               slug TEXT NOT NULL,
               title TEXT NOT NULL,
               page_type TEXT NOT NULL,
               status TEXT NOT NULL,
               wiki_path TEXT NOT NULL,
               category_path TEXT NOT NULL,
               summary TEXT NOT NULL,
               content TEXT NOT NULL,
               aliases TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );
             CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(
               title_tokens, summary_tokens, content_tokens, content='', detail='column'
             );",
        )
        .expect("init schema");
    }
    crate::fs_scope::with_test_scope_override(false, None, || {
        let inspected = inspect_pack_sync(&empty_meta.to_string_lossy()).expect("inspect ok");
        assert_eq!(inspected.pack_id, "unknown");
        assert_eq!(inspected.total_pages, 0);
        assert!(inspected.built_at.is_none());
    });
}

#[cfg(unix)]
#[test]
fn w3c6_unix_validate_pack_file_rejects_symlink_and_enotdir() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("unix-val");
    let real_pack = tmp.path.join("real.sqlite");
    {
        let c = Connection::open(&real_pack).expect("create real sqlite");
        c.execute_batch("CREATE TABLE t(x INT);").expect("create t");
    }

    let sym_pack = tmp.path.join("sym.sqlite");
    symlink(&real_pack, &sym_pack).expect("create symlink");
    let err_sym = validate_pack_file(&sym_pack.to_string_lossy())
        .err()
        .expect("symlink pack must fail");
    assert!(
        err_sym.contains("symlink")
            || err_sym.contains("REFERENCE_PACK_SYMLINK_DENIED")
            || err_sym.contains("FS_SCOPE_DENIED"),
        "unexpected err: {err_sym}"
    );

    let blocker = tmp.path.join("blocker.file");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let err_enotdir = validate_pack_file(&blocker.join("pack.sqlite").to_string_lossy())
        .err()
        .expect("file/pack.sqlite must fail");
    assert!(
        err_enotdir.contains("REFERENCE_PACK_NOT_FOUND")
            || err_enotdir.contains("REFERENCE_PACK_")
            || err_enotdir.contains("failed to inspect")
            || err_enotdir.contains("FS_SCOPE_DENIED"),
        "unexpected err: {err_enotdir}"
    );
}
