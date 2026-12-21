// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::fs_scope::with_test_scope_override;

fn make_temp_dir(tag: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("qmai_wiki_fts_w3c3_{tag}_{}", uuid::Uuid::new_v4()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("mkdir temp");
    dir
}

#[test]
fn w3c3_open_read_only_on_non_sqlite_file() {
    let base = make_temp_dir("non_sqlite");
    let bad = base.join("garbage.sqlite");
    fs::write(&bad, b"this is definitely not a sqlite database").unwrap();
    // PRAGMA setup may succeed lazily before first page read; verify any query fails cleanly.
    if let Ok(conn) = open_read_only(&bad) {
        assert!(conn.execute_batch("SELECT * FROM sqlite_master;").is_err());
    }
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c3_delete_and_query_handle_corrupt_column_types_and_bad_fts_expr() {
    // 1) BLOB token columns trigger row.get(1)? / row.get(2)? errors in delete_doc_in_tx.
    let conn_del = Connection::open_in_memory().expect("open mem");
    conn_del
        .execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, title TEXT, content TEXT);
             CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);
             INSERT INTO wiki_docs VALUES (1, 'a.md', 't', 'c');
             INSERT INTO wiki_docs_tokens VALUES (1, X'FF', X'FF');",
        )
        .expect("seed blob tokens");
    let err_del = delete_doc_in_tx(&conn_del, "a.md").expect_err("blob tokens must fail");
    assert!(err_del.contains("查询待删除文档失败"), "{err_del}");

    // 2) NULL content in wiki_docs triggers row.get(2)? error in run_fts_query.
    let conn_q = Connection::open_in_memory().expect("open mem");
    conn_q
        .execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, title TEXT, content TEXT);
             CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);
             CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens, content='wiki_docs_tokens', content_rowid='rowid_id');
             INSERT INTO wiki_docs VALUES (1, 'a.md', 't', NULL);
             INSERT INTO wiki_docs_tokens VALUES (1, 'alpha', 'alpha');
             INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens) VALUES (1, 'alpha', 'alpha');",
        )
        .expect("seed null content");
    let err_null = run_fts_query(&conn_q, "\"alpha\"", 5, "alpha", "/proj", "QM")
        .expect_err("null excerpt must fail");
    assert!(err_null.contains("读取 wiki-fts 命中行失败"), "{err_null}");

    // 3) Malformed FTS5 match expression triggers execute/read query error.
    let err_syntax = run_fts_query(&conn_q, "\"unterminated", 5, "alpha", "/proj", "QM")
        .expect_err("bad fts syntax must fail");
    assert!(
        err_syntax.contains("执行 wiki-fts 检索失败")
            || err_syntax.contains("读取 wiki-fts 命中行失败"),
        "{err_syntax}"
    );
}

#[test]
fn w3c3_upsert_and_delete_propagate_trigger_abort_errors() {
    let base = make_temp_dir("triggers");
    let note = base.join("QM/notes/doc.md");
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "# 标题\n\nTriggerAlpha").unwrap();
    let proj = base.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // Seed DB and doc.
        let seeded = wiki_fts_upsert_sync(&proj, "QM/notes/doc.md").expect("initial upsert");
        assert!(seeded.updated);

        let root = resolve_wiki_root(&proj).unwrap();
        let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();

        // 1) Trigger on wiki_docs BEFORE INSERT aborts upsert_doc_in_tx.
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_docs BEFORE INSERT ON wiki_docs
                 BEGIN SELECT RAISE(ABORT, 'inject_docs'); END;",
            )
            .unwrap();
        }
        let err_docs =
            wiki_fts_upsert_sync(&proj, "QM/notes/doc.md").expect_err("docs trigger must fail");
        assert!(err_docs.contains("inject_docs"), "{err_docs}");
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch("DROP TRIGGER fail_docs;").unwrap();
        }

        // 2) Trigger on meta BEFORE INSERT aborts updated_at update.
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_meta BEFORE INSERT ON meta
                 BEGIN SELECT RAISE(ABORT, 'inject_meta'); END;",
            )
            .unwrap();
        }
        let err_meta =
            wiki_fts_upsert_sync(&proj, "QM/notes/doc.md").expect_err("meta trigger must fail");
        assert!(err_meta.contains("更新 wiki-fts 时间戳失败"), "{err_meta}");
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch("DROP TRIGGER fail_meta;").unwrap();
        }

        // 3) Trigger on wiki_docs BEFORE DELETE aborts wiki_fts_delete_sync.
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_del BEFORE DELETE ON wiki_docs
                 BEGIN SELECT RAISE(ABORT, 'inject_del'); END;",
            )
            .unwrap();
        }
        let err_del =
            wiki_fts_delete_sync(&proj, "QM/notes/doc.md").expect_err("del trigger must fail");
        assert!(err_del.contains("inject_del"), "{err_del}");
    });

    let _ = fs::remove_dir_all(&base);
}
