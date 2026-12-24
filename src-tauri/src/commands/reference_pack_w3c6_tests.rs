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

#[test]
fn w3c7_validate_pack_file_assert_safe_fs_path_with_scope_off() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c7-safe-path");
    let dotdot = tmp.path.join("a").join("..").join("pack.sqlite");

    // L114: bypasses .git block and disabled fs_scope, then fails assert_safe_fs_path on `..`.
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = validate_pack_file(&dotdot.to_string_lossy())
            .err()
            .expect("path containing '..' must be rejected by assert_safe_fs_path");
        assert!(!err.is_empty());
    });
}

#[test]
fn w3c7_corrupt_wiki_pages_rootpage_and_or_fallback_error() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c7-corrupt-pages");

    let init_schema = |conn: &Connection| {
        conn.execute_batch(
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
             );
             INSERT INTO pack_meta(key, value) VALUES
               ('pack_id', 'w3c7-pack'),
               ('schema_version', 'reference-pack/1.0');",
        )
        .expect("init schema");
    };

    let insert_page = |conn: &Connection, id: &str, title: &str, summary: &str, content: &str| {
        conn.execute(
            "INSERT INTO wiki_pages(
               id, collection, kb_id, kb_name, slug, title, page_type, status,
               wiki_path, category_path, summary, content, aliases, updated_at
             ) VALUES (?, 'craft', 'kb1', 'KB', ?, ?, 'concept', 'published', ?, '[]', ?, ?, '[]', '')",
            rusqlite::params![id, id, title, format!("concept/{id}"), summary, content],
        )
        .expect("insert wiki_page");
        let rowid = conn.last_insert_rowid();
        let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
        let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
        let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
        conn.execute(
            "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
            rusqlite::params![rowid, t_tok, s_tok, c_tok],
        )
        .expect("insert fts");
    };

    // 1. Real `wiki_pages` table with corrupted rootpage byte 0 passes verify_pack_schema
    // (page 1 intact) and fails inspect_pack_sync count query/row iteration (L471 / L473).
    let bad_root = tmp.path.join("bad_root.sqlite");
    let (root_page_size, wiki_rootpage): (usize, usize) = {
        let conn = Connection::open(&bad_root).expect("open bad_root");
        init_schema(&conn);
        insert_page(&conn, "p1", "alpha", "alpha summary", "alpha content");
        let ps: i64 = conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .expect("page_size");
        let rp: i64 = conn
            .query_row(
                "SELECT rootpage FROM sqlite_master WHERE type='table' AND name='wiki_pages'",
                [],
                |r| r.get(0),
            )
            .expect("rootpage");
        (ps as usize, rp as usize)
    };
    assert!(wiki_rootpage >= 2, "unexpected rootpage: {wiki_rootpage}");
    let mut bad_root_bytes = std::fs::read(&bad_root).expect("read bad_root");
    let bad_root_off = (wiki_rootpage - 1) * root_page_size;
    assert!(bad_root_off < bad_root_bytes.len());
    bad_root_bytes[bad_root_off] = 0xFF;
    std::fs::write(&bad_root, &bad_root_bytes).expect("write corrupt bad_root");

    // 2. Separate DB where `p_beta` sits on a distinct leaf page from `wiki_pages` rootpage & `p_alpha`.
    // Query `"alpha beta"` gets 0 AND hits (without touching `p_beta` page), then OR fallback fails (L547).
    let or_corrupt = tmp.path.join("or_corrupt.sqlite");
    let (or_page_size, or_rootpage): (usize, usize) = {
        let conn = Connection::open(&or_corrupt).expect("open or_corrupt");
        init_schema(&conn);
        insert_page(&conn, "p_alpha", "alpha", "alpha summary", "alpha content");
        let pad_summary = "P".repeat(500);
        for idx in 0..20 {
            let pid = format!("p_pad_{idx}");
            insert_page(&conn, &pid, "pad", &pad_summary, "pad");
        }
        insert_page(
            &conn,
            "p_beta",
            "beta",
            "beta summary",
            "BETA_CORRUPT_SENTINEL_999",
        );
        let ps: i64 = conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .expect("page_size");
        let rp: i64 = conn
            .query_row(
                "SELECT rootpage FROM sqlite_master WHERE type='table' AND name='wiki_pages'",
                [],
                |r| r.get(0),
            )
            .expect("rootpage");
        (ps as usize, rp as usize)
    };
    let mut or_bytes = std::fs::read(&or_corrupt).expect("read or_corrupt");
    let needle = b"BETA_CORRUPT_SENTINEL_999";
    let pos = or_bytes
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("find beta sentinel");
    let beta_page_idx = pos / or_page_size;
    let beta_page_off = beta_page_idx * or_page_size;
    assert!(
        beta_page_idx >= 1 && beta_page_idx + 1 != or_rootpage,
        "beta page must be separate from page 0 and rootpage (idx={beta_page_idx}, root={or_rootpage})"
    );
    let page_slice = &or_bytes[beta_page_off..beta_page_off + or_page_size];
    assert!(
        !page_slice
            .windows(b"alpha content".len())
            .any(|w| w == b"alpha content"),
        "alpha row must not share the corrupted beta leaf page"
    );
    or_bytes[beta_page_off] = 0xFF;
    std::fs::write(&or_corrupt, &or_bytes).expect("write corrupt or_corrupt");

    crate::fs_scope::with_test_scope_override(false, None, || {
        let err_count = match inspect_pack_sync(&bad_root.to_string_lossy()) {
            Ok(_) => panic!("corrupt wiki_pages rootpage must fail inspect_pack_sync"),
            Err(err) => err,
        };
        assert!(
            err_count.contains("REFERENCE_PACK_COUNT_QUERY_FAILED")
                || err_count.contains("REFERENCE_PACK_COUNT_ROW_FAILED"),
            "unexpected err: {err_count}"
        );

        let err_or = match search_pack_sync(
            &or_corrupt.to_string_lossy(),
            "alpha beta",
            None,
            Some(5),
            None,
        ) {
            Ok(_) => panic!("OR fallback touching corrupted beta leaf page must fail"),
            Err(err) => err,
        };
        assert!(
            err_or.contains("REFERENCE_PACK_ROW_DECODE_FAILED")
                || err_or.contains("REFERENCE_PACK_QUERY_FAILED"),
            "unexpected err: {err_or}"
        );
    });
}

#[test]
fn w3c8_decode_fts_hit_row_prepare_errors_and_cache_eviction() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c8-refpack");

    // 1) L320-324: decode_fts_hit_row handles raw_rank >= 0.0 and raw_rank < 0.0.
    let mem = Connection::open_in_memory().expect("open in-memory sqlite");
    let hit_pos = mem
        .query_row(
            "SELECT 'id1', 'craft', 'T', 'slug', 'p/1', 'concept', 'published', '', 'excerpt text', 3.0",
            [],
            decode_fts_hit_row,
        )
        .expect("decode positive rank");
    assert!((hit_pos.score - 0.25).abs() < 1e-9);
    assert_eq!(hit_pos.snippet, "excerpt text");

    let hit_zero = mem
        .query_row(
            "SELECT 'id2', 'craft', 'T', 'slug', 'p/2', 'concept', 'published', 'summary text', 'excerpt', 0.0",
            [],
            decode_fts_hit_row,
        )
        .expect("decode zero rank");
    assert!((hit_zero.score - 1.0).abs() < 1e-9);
    assert_eq!(hit_zero.snippet, "summary text");

    let hit_neg = mem
        .query_row(
            "SELECT 'id3', 'craft', 'T', 'slug', 'p/3', 'concept', 'published', 'sum', 'exc', -2.5",
            [],
            decode_fts_hit_row,
        )
        .expect("decode negative rank");
    assert!((hit_neg.score - 2.5).abs() < 1e-9);

    // 2) L346 / L366: execute_fts_hit_query & execute_fast_fts_hit_query prepare_cached errors.
    let err_std = execute_fts_hit_query(&mem, "SELECT * FROM nonexistent_w3c8", &[])
        .expect_err("invalid SQL must fail prepare_cached");
    assert!(
        err_std.contains("REFERENCE_PACK_PREPARE_FAILED"),
        "{err_std}"
    );

    let err_fast = execute_fast_fts_hit_query(&mem, "SELECT * FROM nonexistent_w3c8", &[])
        .expect_err("invalid fast SQL must fail prepare_cached");
    assert!(
        err_fast.contains("REFERENCE_PACK_PREPARE_FAILED"),
        "{err_fast}"
    );

    // 3) L218-220: opening > MAX_CACHED_CONNS valid packs triggers LRU/FIFO eviction.
    crate::fs_scope::with_test_scope_override(false, None, || {
        for i in 0..(MAX_CACHED_CONNS + 2) {
            let db_path = tmp.path.join(format!("pack_{i}.sqlite"));
            let conn = Connection::open(&db_path).expect("create pack");
            conn.execute_batch(&format!(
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
                 );
                 INSERT INTO pack_meta(key, value) VALUES
                   ('pack_id', 'w3c8-{i}'),
                   ('schema_version', 'reference-pack/1.0');"
            ))
            .expect("init pack schema");
            drop(conn);

            let info = inspect_pack_sync(&db_path.to_string_lossy()).expect("inspect pack");
            assert_eq!(info.pack_id, format!("w3c8-{i}"));
        }
        let cache = PACK_CACHE.lock().expect("lock pack cache");
        assert!(cache.len() <= MAX_CACHED_CONNS);
        assert_eq!(cache.len(), MAX_CACHED_CONNS);
    });
}

#[cfg(unix)]
#[test]
fn w3c8_unix_symlink_parent_into_git_dir_is_denied() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c8-git-symlink");
    let git_dir = tmp.path.join("repo/.git");
    std::fs::create_dir_all(&git_dir).expect("mkdir .git");
    let real_pack = git_dir.join("pack.sqlite");
    {
        let conn = Connection::open(&real_pack).expect("create git sqlite");
        conn.execute_batch("CREATE TABLE t(x INT);")
            .expect("create t");
    }
    let alias_dir = tmp.path.join("gitlink");
    symlink(&git_dir, &alias_dir).expect("symlink to .git");
    let via_alias = alias_dir.join("pack.sqlite");

    // Note: when assert_safe_fs_path blocks symlink ancestors (L114), it shadows L143-147.
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = match validate_pack_file(&via_alias.to_string_lossy()) {
            Ok(_) => panic!("path resolving into .git must be denied"),
            Err(err) => err,
        };
        assert!(
            err.contains("REFERENCE_PACK_DENIED") || err.contains("symlink"),
            "unexpected err: {err}"
        );
    });
}

#[test]
fn w3c10_exact_sql_fallback_collections_and_struct_derives() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c10-exact-sql");
    let db_path = tmp.path.join("exact_fallback.sqlite");
    {
        let conn = Connection::open(&db_path).expect("create sqlite");
        conn.execute_batch(
            "CREATE TABLE wiki_pages(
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
        .expect("init schema without pack_meta");

        conn.execute(
            "INSERT INTO wiki_pages(
               id, collection, kb_id, kb_name, slug, title, page_type, status,
               wiki_path, category_path, summary, content, aliases, updated_at
             ) VALUES ('d1', 'craft', 'kb1', 'KB', 'draft-one', 'shadow', 'concept', 'draft',
                       'concept/draft-one', '[]', 'shadow draft', 'shadow body', '[]', '')",
            [],
        )
        .expect("insert draft page");
        let rowid = conn.last_insert_rowid();
        let tok = crate::canon::store_state::tokenize_fts_cjk("shadow");
        conn.execute(
            "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
            rusqlite::params![rowid, tok, tok, tok],
        )
        .expect("insert draft fts");
    }

    // Exercise normalize_requested_collections blank-only & duplicate branches.
    assert_eq!(
        normalize_requested_collections(Some(vec!["  ".into(), "\t".into()])).unwrap(),
        None
    );
    assert_eq!(
        normalize_requested_collections(Some(vec![" craft ".into(), "CRAFT".into(), " ".into()]))
            .unwrap(),
        Some(vec!["craft".to_string()])
    );

    crate::fs_scope::with_test_scope_override(false, None, || {
        // Pack without pack_meta table exercises inspect_pack_sync defaults + Clone/Debug.
        let inspected = inspect_pack_sync(&db_path.to_string_lossy()).expect("inspect ok");
        let inspected_clone = inspected.clone();
        assert!(format!("{inspected_clone:?}").contains("reference-pack/1.0"));

        // Draft-only match with include_drafts=false produces 0 fast_hits and falls through to exact_sql.
        let res_no_draft = search_pack_sync(
            &db_path.to_string_lossy(),
            "shadow",
            Some(vec!["craft".into()]),
            Some(5),
            Some(false),
        )
        .expect("search excluding drafts ok");
        assert!(res_no_draft.hits.is_empty());

        // With include_drafts=true, draft row is returned; exercise Clone/Debug on Hit and SearchResult.
        let res_with_draft = search_pack_sync(
            &db_path.to_string_lossy(),
            "shadow",
            Some(vec!["craft".into()]),
            Some(5),
            Some(true),
        )
        .expect("search including drafts ok");
        assert_eq!(res_with_draft.hits.len(), 1);
        let res_clone = res_with_draft.clone();
        let hit_clone = res_clone.hits[0].clone();
        assert!(format!("{res_clone:?}").contains("shadow"));
        assert!(format!("{hit_clone:?}").contains("d1"));

        // Exercise Serialize + Deserialize roundtrips on ReferencePack* DTOs.
        let insp_json = serde_json::to_value(&inspected_clone).expect("serialize inspect result");
        let insp_rt: ReferencePackInspectResult =
            serde_json::from_value(insp_json).expect("deserialize inspect result");
        assert_eq!(insp_rt.schema_version, "reference-pack/1.0");
        assert!(
            serde_json::from_value::<ReferencePackInspectResult>(serde_json::json!({})).is_err()
        );

        let hit_json = serde_json::to_value(&hit_clone).expect("serialize hit");
        let hit_rt: ReferencePackHit = serde_json::from_value(hit_json).expect("deserialize hit");
        assert_eq!(hit_rt.id, "d1");
        assert!(serde_json::from_value::<ReferencePackHit>(serde_json::json!({})).is_err());

        let search_json = serde_json::to_value(&res_clone).expect("serialize search result");
        let search_rt: ReferencePackSearchResult =
            serde_json::from_value(search_json).expect("deserialize search result");
        assert_eq!(search_rt.hits.len(), 1);
        assert!(
            serde_json::from_value::<ReferencePackSearchResult>(serde_json::json!({})).is_err()
        );
    });
}
