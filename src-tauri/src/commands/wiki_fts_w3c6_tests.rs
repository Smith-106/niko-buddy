// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::fs_scope::with_test_scope_override;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("qmai_wiki_fts_w3c6_{tag}_{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir temp");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_delete_blob_content_tokens_and_blocked_init_parent() {
    // 1) title_tokens is valid TEXT, content_tokens is BLOB -> triggers row.get(2)? at L348.
    let conn = Connection::open_in_memory().expect("open mem");
    conn.execute_batch(
        "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, title TEXT, content TEXT);
         CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);
         INSERT INTO wiki_docs VALUES (1, 'a.md', 't', 'c');
         INSERT INTO wiki_docs_tokens VALUES (1, 'ok_title', X'FF');",
    )
    .expect("seed blob content_tokens");
    let err = delete_doc_in_tx(&conn, "a.md").expect_err("blob content_tokens must fail");
    assert!(err.contains("查询待删除文档失败"), "{err}");

    // 2) init_write_connection when parent is a regular file -> triggers create_dir_all err (L261).
    let tmp = TempDirGuard::new("init_parent");
    let blocker = tmp.0.join("not-a-dir");
    fs::write(&blocker, b"blocker").unwrap();
    let err_init =
        init_write_connection(&blocker.join("wiki-fts.sqlite")).expect_err("file parent must fail");
    assert!(err_init.contains("创建 wiki-fts 目录失败"), "{err_init}");
}

#[test]
fn w3c6_search_or_fallback_error_and_view_schema_failures() {
    let tmp = TempDirGuard::new("schema_and_or");
    let note = tmp.0.join("QM/notes/doc.md");
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "# 标题\n\nSeedBody").unwrap();
    let proj = tmp.0.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let root = resolve_wiki_root(&proj).unwrap();
        let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();

        // 1) L943: AND query returns 0 rows cleanly, OR fallback hits NULL content row -> Err.
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);
                 CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);
                 CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens, content='wiki_docs_tokens', content_rowid='rowid_id');
                 INSERT INTO wiki_docs VALUES (1, 'a.md', '/QM/a.md', 't', NULL, 0);
                 INSERT INTO wiki_docs_tokens VALUES (1, 'alpha', 'alpha');
                 INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens) VALUES (1, 'alpha', 'alpha');",
            )
            .unwrap();
        }
        let err_or = wiki_fts_search_sync(&proj, "alpha beta", Some(5))
            .expect_err("OR fallback hitting NULL content must fail");
        assert!(err_or.contains("读取 wiki-fts 命中行失败"), "{err_or}");

        // 2) L770: VIEW named wiki_docs causes DROP TABLE IF EXISTS wiki_docs to fail on rebuild.
        let view_dir = TempDirGuard::new("view_drop");
        let vnote = view_dir.0.join("QM/doc.md");
        fs::create_dir_all(vnote.parent().unwrap()).unwrap();
        fs::write(&vnote, "# V\n\nbody").unwrap();
        let vproj = view_dir.0.to_string_lossy().to_string();
        let vroot = resolve_wiki_root(&vproj).unwrap();
        let vdb = wiki_fts_db_path_from_root(&vroot.project_root, Access::Write).unwrap();
        {
            let conn = init_write_connection(&vdb).unwrap();
            conn.execute_batch("CREATE VIEW wiki_docs AS SELECT 1 AS id;")
                .unwrap();
        }
        let err_drop = wiki_fts_rebuild_sync(&vproj).expect_err("view wiki_docs must fail drop");
        assert!(err_drop.contains("清理旧 wiki-fts 表失败"), "{err_drop}");

        // 3) L771 & L841: VIEW named wiki_docs_fts_data causes ensure_schema CREATE VIRTUAL TABLE to fail.
        let shadow_dir = TempDirGuard::new("view_shadow");
        let snote = shadow_dir.0.join("QM/doc.md");
        fs::create_dir_all(snote.parent().unwrap()).unwrap();
        fs::write(&snote, "# S\n\nbody").unwrap();
        let sproj = shadow_dir.0.to_string_lossy().to_string();
        let sroot = resolve_wiki_root(&sproj).unwrap();
        let sdb = wiki_fts_db_path_from_root(&sroot.project_root, Access::Write).unwrap();
        {
            let conn = init_write_connection(&sdb).unwrap();
            conn.execute_batch("CREATE VIEW wiki_docs_fts_data AS SELECT 1 AS id;")
                .unwrap();
        }
        let err_re =
            wiki_fts_rebuild_sync(&sproj).expect_err("shadow view must fail rebuild ensure_schema");
        assert!(err_re.contains("初始化 wiki-fts schema 失败"), "{err_re}");
        let err_up = wiki_fts_upsert_sync(&sproj, "QM/doc.md")
            .expect_err("shadow view must fail upsert ensure_schema");
        assert!(err_up.contains("初始化 wiki-fts schema 失败"), "{err_up}");
    });
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempDirGuard;
    use crate::fs_scope::with_test_scope_override;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(Vec<(PathBuf, u32)>);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = fs::set_permissions(p, fs::Permissions::from_mode(*m));
            }
        }
    }

    #[test]
    fn w3c6_unix_readonly_db_fails_transactions() {
        let tmp = TempDirGuard::new("unix_ro_db");
        let note = tmp.0.join("QM/doc.md");
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, "# RO\n\ncontent").unwrap();
        let proj = tmp.0.to_string_lossy().to_string();

        with_test_scope_override(false, None, || {
            let seeded = wiki_fts_rebuild_sync(&proj).expect("seed");
            assert_eq!(seeded.indexed, 1);
            let root = resolve_wiki_root(&proj).unwrap();
            let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();
            let db_dir = db_path.parent().unwrap().to_path_buf();

            let orig_file = fs::metadata(&db_path).unwrap().permissions().mode();
            let orig_dir = fs::metadata(&db_dir).unwrap().permissions().mode();
            let _restore = ModeRestore(vec![
                (db_path.clone(), orig_file),
                (db_dir.clone(), orig_dir),
            ]);
            fs::set_permissions(&db_path, fs::Permissions::from_mode(0o444)).unwrap();
            fs::set_permissions(&db_dir, fs::Permissions::from_mode(0o555)).unwrap();

            // Skip if running as root where chmod does not block writes.
            if fs::OpenOptions::new().write(true).open(&db_path).is_ok() {
                return;
            }

            // L763 / L840 / L891 (or init_write_connection pragma error on read-only DB).
            assert!(wiki_fts_rebuild_sync(&proj).is_err());
            assert!(wiki_fts_upsert_sync(&proj, "QM/doc.md").is_err());
            assert!(wiki_fts_delete_sync(&proj, "QM/doc.md").is_err());
        });
    }
}
