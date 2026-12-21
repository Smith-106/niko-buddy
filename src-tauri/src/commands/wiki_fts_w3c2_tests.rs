use super::*;
use crate::fs_scope::with_test_scope_override;

fn make_temp_dir(tag: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("qmai_wiki_fts_w3c2_{tag}_{}", uuid::Uuid::new_v4()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("mkdir temp");
    dir
}

#[test]
fn extract_markdown_title_skips_empty_h1_heading() {
    assert_eq!(
        extract_markdown_title("fallback.md", "#   \n\n# 真实标题\n正文"),
        "真实标题"
    );
    assert_eq!(
        extract_markdown_title("dir/note.md", "#   \n\n正文"),
        "note"
    );
}

#[test]
fn build_quoted_fts_queries_caps_at_max_tokens_and_handles_punctuation() {
    let (and_empty, or_empty) = build_quoted_fts_queries("   \t\n  ");
    assert!(and_empty.is_empty());
    assert!(or_empty.is_none());

    let (and_single, or_single) = build_quoted_fts_queries("alpha");
    assert_eq!(and_single, "\"alpha\"");
    assert!(or_single.is_none());

    let (and_quote, or_quote) = build_quoted_fts_queries("foo\"bar");
    assert_eq!(and_quote, "\"foo\" \"bar\"");
    assert_eq!(or_quote.as_deref(), Some("\"foo\" OR \"bar\""));

    let many: String = (0..30)
        .map(|i| format!("tok{i:02}"))
        .collect::<Vec<_>>()
        .join(" ");
    let (and_many, or_many) = build_quoted_fts_queries(&many);
    let terms: Vec<&str> = and_many.split(' ').collect();
    assert_eq!(terms.len(), MAX_QUERY_TOKENS);
    assert!(or_many.is_some());
}

#[test]
fn delete_and_insert_and_query_report_sql_errors_on_corrupt_or_missing_tables() {
    // 1) 空库缺少表
    let empty_conn = Connection::open_in_memory().expect("open mem");
    let err_del_missing =
        delete_doc_in_tx(&empty_conn, "a.md").expect_err("missing table delete must fail");
    assert!(
        err_del_missing.contains("查询待删除文档失败"),
        "{err_del_missing}"
    );
    let err_ins_missing = insert_doc_fresh_in_tx(&empty_conn, "a.md", "v/a.md", "t", "c", 1)
        .expect_err("missing table insert must fail");
    assert!(
        err_ins_missing.contains("写入 wiki_docs 失败"),
        "{err_ins_missing}"
    );
    let err_query_missing = run_fts_query(&empty_conn, "\"a\"", 5, "a", "/proj", "QM")
        .expect_err("missing fts table query must fail");
    assert!(
        err_query_missing.contains("准备 wiki-fts 检索 SQL 失败"),
        "{err_query_missing}"
    );

    // 2) 重复 rel_path 触发 UNIQUE 约束
    let conn = Connection::open_in_memory().expect("open mem");
    ensure_schema(&conn).expect("schema");
    insert_doc_fresh_in_tx(&conn, "a.md", "v/a.md", "title", "body", 1).expect("first insert");
    let err_dup = insert_doc_fresh_in_tx(&conn, "a.md", "v/a.md", "title", "body", 2)
        .expect_err("dup rel_path must fail");
    assert!(err_dup.contains("写入 wiki_docs 失败"), "{err_dup}");

    // 3) 删除时 wiki_docs_fts 缺失
    let conn_no_fts = Connection::open_in_memory().expect("open mem");
    ensure_schema(&conn_no_fts).expect("schema");
    insert_doc_fresh_in_tx(&conn_no_fts, "a.md", "v/a.md", "t", "c", 1).expect("insert");
    conn_no_fts
        .execute_batch("DROP TABLE wiki_docs_fts;")
        .expect("drop fts");
    let err_del_fts =
        delete_doc_in_tx(&conn_no_fts, "a.md").expect_err("missing fts on delete must fail");
    assert!(
        err_del_fts.contains("FTS5 删除旧索引项失败"),
        "{err_del_fts}"
    );
    let err_ins_fts = insert_doc_fresh_in_tx(&conn_no_fts, "b.md", "v/b.md", "t", "c", 1)
        .expect_err("missing fts on insert must fail");
    assert!(
        err_ins_fts.contains("写入 wiki_docs_fts 失败"),
        "{err_ins_fts}"
    );

    // 4) 插入时 wiki_docs_tokens 缺失
    let conn_no_tok = Connection::open_in_memory().expect("open mem");
    ensure_schema(&conn_no_tok).expect("schema");
    conn_no_tok
        .execute_batch("DROP TABLE wiki_docs_tokens;")
        .expect("drop tokens");
    let err_ins_tok = insert_doc_fresh_in_tx(&conn_no_tok, "a.md", "v/a.md", "t", "c", 1)
        .expect_err("missing tokens on insert must fail");
    assert!(
        err_ins_tok.contains("写入 wiki_docs_tokens 失败"),
        "{err_ins_tok}"
    );

    // 5) 列类型损坏导致 row.get 失败
    let corrupt_conn = Connection::open_in_memory().expect("open mem");
    corrupt_conn
        .execute_batch(
            "CREATE TABLE wiki_docs (id TEXT, rel_path TEXT, title TEXT, content TEXT);
             CREATE TABLE wiki_docs_tokens (rowid_id INTEGER, title_tokens TEXT, content_tokens TEXT);
             INSERT INTO wiki_docs VALUES ('not-an-int', 'a.md', 't', 'c');",
        )
        .expect("corrupt schema");
    let err_corrupt =
        delete_doc_in_tx(&corrupt_conn, "a.md").expect_err("corrupt id type must fail");
    assert!(err_corrupt.contains("查询待删除文档失败"), "{err_corrupt}");

    // 6) 只读打开不存在文件
    let missing = make_temp_dir("missing_ro").join("does_not_exist.sqlite");
    let err_ro = open_read_only(&missing).expect_err("missing ro db must fail");
    assert!(err_ro.contains("只读打开 wiki-fts 失败"), "{err_ro}");
    let _ = fs::remove_dir_all(missing.parent().unwrap());
}

#[test]
fn collect_wiki_markdown_files_handles_missing_and_file_root() {
    let base = make_temp_dir("collect");
    let missing = base.join("nope");
    let res_missing = collect_wiki_markdown_files(&missing);
    assert!(res_missing.files.is_empty());
    assert!(res_missing.errors.is_empty());

    let file_root = base.join("not_a_dir.md");
    fs::write(&file_root, "hello").unwrap();
    let res_file = collect_wiki_markdown_files(&file_root);
    assert!(res_file.files.is_empty());
    assert!(
        res_file.errors.iter().any(|e| e.contains("读取目录失败")),
        "got: {:?}",
        res_file.errors
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        struct RestorePerms(PathBuf, u32);
        impl Drop for RestorePerms {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
            }
        }
        let locked = base.join("locked_sub");
        fs::create_dir_all(&locked).unwrap();
        let orig = fs::metadata(&locked).unwrap().permissions().mode();
        let _guard = RestorePerms(locked.clone(), orig);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let res_locked = collect_wiki_markdown_files(&base);
        // root 下运行仍可读，非 root 应记录读取目录失败
        let _ = res_locked.errors;
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn wiki_fts_rebuild_search_delete_stats_cover_error_and_fallback_paths() {
    let base = make_temp_dir("ops");
    fs::create_dir_all(base.join("QM/notes")).unwrap();
    let proj = base.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // 全部为非法 UTF-8 -> 重建中止错误
        fs::write(base.join("QM/notes/a_bad.md"), [0xFFu8, 0xFEu8]).unwrap();
        let err_abort = wiki_fts_rebuild_sync(&proj).expect_err("all unreadable must abort");
        assert!(err_abort.contains("wiki-fts 重建中止"), "{err_abort}");

        // 混合：首篇坏、次篇好、末篇坏 -> 全部走 errors.push
        fs::write(
            base.join("QM/notes/b_good.md"),
            "# 标题\n\nAlphaToken BetaToken",
        )
        .unwrap();
        fs::write(base.join("QM/notes/c_bad.md"), [0xFFu8, 0xFEu8]).unwrap();
        let rebuilt = wiki_fts_rebuild_sync(&proj).expect("partial rebuild succeeds");
        assert_eq!(rebuilt.indexed, 1);
        assert_eq!(rebuilt.errors.len(), 2);

        // 纯标点查询 -> and_expr.is_empty() 早返
        let empty_hits = wiki_fts_search_sync(&proj, "!@#$%", None).expect("punct query ok");
        assert!(empty_hits.is_empty());

        // AND 未命中 -> 回退 OR 命中
        let or_hits = wiki_fts_search_sync(&proj, "AlphaToken NonExistentWord", Some(5))
            .expect("or fallback ok");
        assert_eq!(or_hits.len(), 1);

        // 损坏 meta.updated_at -> stats 兜底返回 0
        let root = resolve_wiki_root(&proj).unwrap();
        let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('updated_at', 'not-a-number')",
                [],
            )
            .unwrap();
        }
        let stats = wiki_fts_stats_sync(&proj).expect("stats ok");
        assert!(stats.ready);
        assert_eq!(stats.updated_at, 0);

        // 库存在但缺少预期表 -> delete 返回 deleted=false
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch("DROP TABLE wiki_docs_fts;").unwrap();
        }
        bump_write_gen_and_evict(&wiki_fts_lock_key(&db_path));
        let del = wiki_fts_delete_sync(&proj, "QM/notes/b_good.md").expect("delete no-table ok");
        assert!(!del.deleted);
    });

    let _ = fs::remove_dir_all(&base);
}
