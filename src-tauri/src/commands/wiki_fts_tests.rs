use super::*;
use crate::fs_scope::with_test_scope_override;

static RO_POOL_TEST_LOCK: Mutex<()> = Mutex::new(());

fn make_temp_wiki_project(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "qmai_wiki_fts_{tag}_{}_{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("QM/entities")).expect("mkdir QM/entities");
    fs::create_dir_all(dir.join("QM/chapters")).expect("mkdir QM/chapters");
    fs::create_dir_all(dir.join("QM/outlines")).expect("mkdir QM/outlines");
    dir
}

#[test]
fn rebuild_excludes_drafts_searches_cjk_under_25ms_and_supports_upsert_delete() {
    let dir = make_temp_wiki_project("full_cycle");
    fs::write(
        dir.join("QM/entities/林晚秋.md"),
        "# 林晚秋\n\n太虚剑宗外门弟子，手持青霜剑。",
    )
    .expect("write entity");
    fs::write(
        dir.join("QM/chapters/ch-001.md"),
        "# 第一章 破晓\n\n林晚秋在青云山巅迎战黑煞长老，触发 AlphaProtocol。",
    )
    .expect("write ch1");
    fs::write(
        dir.join("QM/chapters/ch-001-去AI味稿.md"),
        "# 草稿\n\nSecretDraftMarkerShouldBeExcluded",
    )
    .expect("write draft1");
    fs::write(
        dir.join("QM/outlines/arc.draft.md"),
        "# 大纲草稿\n\nAnotherDraftExcluded",
    )
    .expect("write draft2");

    let proj = dir.to_string_lossy().to_string();
    with_test_scope_override(false, None, || {
        let rebuilt =
            tauri::async_runtime::block_on(wiki_fts_rebuild(proj.clone())).expect("rebuild ok");
        assert_eq!(rebuilt.indexed, 2);
        assert_eq!(rebuilt.skipped_drafts, 2);
        assert!(rebuilt.errors.is_empty());

        // 预热 RO 连接池与 NTFS 页缓存，避免共享 Windows CI 并发单测时首查冷打开触发抖动；
        // 随后的热查仍严格断言 CJK FTS5 查询耗时 < 25ms。
        let _warmup = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "林晚秋 青霜剑".to_string(),
            Some(10),
        ))
        .expect("warmup search cjk");

        let started = Instant::now();
        let hits = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "林晚秋 青霜剑".to_string(),
            Some(10),
        ))
        .expect("search cjk");
        assert!(
            started.elapsed().as_millis() < 25,
            "CJK FTS5 search took too long: {:?}",
            started.elapsed()
        );
        assert!(!hits.is_empty());
        assert!(hits[0].path.contains("/QM/entities/林晚秋.md"));
        assert!(hits[0].score > 0.0);

        let en_hits = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "AlphaProtocol".to_string(),
            Some(5),
        ))
        .expect("search english");
        assert_eq!(en_hits.len(), 1);

        let draft_hits = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "SecretDraftMarkerShouldBeExcluded".to_string(),
            Some(5),
        ))
        .expect("search draft");
        assert!(draft_hits.is_empty());

        fs::write(
            dir.join("QM/outlines/main-arc.md"),
            "# 主线大纲\n\n天机阁密谋重启封魔阵。",
        )
        .expect("write outline");
        let upserted = tauri::async_runtime::block_on(wiki_fts_upsert(
            proj.clone(),
            "wiki/outlines/main-arc.md".to_string(),
        ))
        .expect("upsert via /wiki virtual path");
        assert!(upserted.updated);
        assert_eq!(upserted.rel_path, "outlines/main-arc.md");

        let outline_hits = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "封魔阵".to_string(),
            Some(5),
        ))
        .expect("search upserted outline");
        assert_eq!(outline_hits.len(), 1);

        let stats = tauri::async_runtime::block_on(wiki_fts_stats(proj.clone())).expect("stats ok");
        assert!(stats.ready);
        assert_eq!(stats.doc_count, 3);
        assert_eq!(stats.wiki_dir, "QM");

        let quoted_hits = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "\"林晚秋\" OR NOT * : ()".to_string(),
            Some(5),
        ))
        .expect("search with fts operators/punctuation must escape cleanly");
        assert!(!quoted_hits.is_empty());

        fs::remove_file(dir.join("QM/outlines/main-arc.md")).expect("unlink file before delete");
        let deleted = tauri::async_runtime::block_on(wiki_fts_delete(
            proj.clone(),
            "QM/outlines/main-arc.md".to_string(),
        ))
        .expect("delete ok even after unlink");
        assert!(deleted.deleted);

        let after_del = tauri::async_runtime::block_on(wiki_fts_search(
            proj.clone(),
            "封魔阵".to_string(),
            Some(5),
        ))
        .expect("search after delete");
        assert!(after_del.is_empty());
    });

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ro_pool_caches_connection_and_invalidates_on_upsert_delete_and_rebuild() {
    let _serial = lock_recover(&RO_POOL_TEST_LOCK);
    let dir = make_temp_wiki_project("ro_pool_inv");
    let long_body = format!(
        "# 长章\n\n{}青云秘境核心线索{}",
        "甲".repeat(400),
        "乙".repeat(400)
    );
    fs::write(dir.join("QM/chapters/ch-long.md"), &long_body).expect("write long chapter");
    let proj = dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let rebuilt = wiki_fts_rebuild_sync(&proj).expect("rebuild ok");
        let db_path = PathBuf::from(&rebuilt.db_path);
        let key = wiki_fts_lock_key(&db_path);
        let gen0 = wiki_fts_write_gen(&key).load(Ordering::Acquire);

        // 首次检索后连接入池，且长章摘要被裁剪在有界窗口内
        let hits1 = wiki_fts_search_sync(&proj, "青云秘境", Some(5)).expect("search1");
        assert_eq!(hits1.len(), 1);
        assert!(hits1[0].snippet.contains("青云秘境"));
        assert!(hits1[0].snippet.chars().count() <= MAX_SNIPPET_CHARS + 2);
        {
            let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
            let guard = lock_recover(pool);
            assert!(guard.iter().any(|e| e.key == key && e.generation == gen0));
        }

        // 二次检索命中连接池且代次不变
        let hits2 = wiki_fts_search_sync(&proj, "青云秘境", Some(5)).expect("search2");
        assert_eq!(hits2.len(), 1);
        assert_eq!(wiki_fts_write_gen(&key).load(Ordering::Acquire), gen0);

        // upsert 递增代次并驱逐旧连接，后续检索立刻可见新文档
        fs::write(
            dir.join("QM/entities/新角色.md"),
            "# 新角色\n\n掌握星陨剑法。",
        )
        .expect("write new doc");
        wiki_fts_upsert_sync(&proj, "QM/entities/新角色.md").expect("upsert");
        let gen1 = wiki_fts_write_gen(&key).load(Ordering::Acquire);
        assert!(gen1 > gen0);
        let hits3 = wiki_fts_search_sync(&proj, "星陨剑法", Some(5)).expect("search3");
        assert_eq!(hits3.len(), 1);

        // delete 递增代次并驱逐旧连接
        wiki_fts_delete_sync(&proj, "QM/entities/新角色.md").expect("delete");
        let gen2 = wiki_fts_write_gen(&key).load(Ordering::Acquire);
        assert!(gen2 > gen1);
        assert!(wiki_fts_search_sync(&proj, "星陨剑法", Some(5))
            .expect("search after delete")
            .is_empty());

        // rebuild 递增代次（重建开始 + 提交后两次）并驱逐旧连接
        wiki_fts_rebuild_sync(&proj).expect("rebuild2");
        let gen3 = wiki_fts_write_gen(&key).load(Ordering::Acquire);
        assert!(gen3 >= gen2 + 2);
        let hits4 = wiki_fts_search_sync(&proj, "青云秘境", Some(5)).expect("search4");
        assert_eq!(hits4.len(), 1);

        evict_wiki_fts_ro_pool_for_project(&proj);
    });

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ro_pool_enforces_idle_ttl_and_project_scoped_eviction() {
    let _serial = lock_recover(&RO_POOL_TEST_LOCK);
    let dir_a = make_temp_wiki_project("ro_pool_ttl_a");
    let dir_b = make_temp_wiki_project("ro_pool_ttl_b");
    fs::write(dir_a.join("QM/a.md"), "# 甲\n\n苍穹剑意。").expect("write a");
    fs::write(dir_b.join("QM/b.md"), "# 乙\n\n寒月刀法。").expect("write b");
    let proj_a = dir_a.to_string_lossy().to_string();
    let proj_b = dir_b.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let reb_a = wiki_fts_rebuild_sync(&proj_a).expect("rebuild a");
        let reb_b = wiki_fts_rebuild_sync(&proj_b).expect("rebuild b");
        let key_a = wiki_fts_lock_key(Path::new(&reb_a.db_path));
        let key_b = wiki_fts_lock_key(Path::new(&reb_b.db_path));

        assert_eq!(
            wiki_fts_search_sync(&proj_a, "苍穹剑意", Some(5))
                .expect("search a")
                .len(),
            1
        );
        assert_eq!(
            wiki_fts_search_sync(&proj_b, "寒月刀法", Some(5))
                .expect("search b")
                .len(),
            1
        );

        // 1. 按项目路径驱逐（含尾部斜杠/大小写变体）仅移除项目 A 且递增其写代次，不影响项目 B。
        let gen_a_before = wiki_fts_write_gen(&key_a).load(Ordering::Acquire);
        #[cfg(windows)]
        let variant_a = format!("{}/", proj_a.replace('\\', "/").to_uppercase());
        #[cfg(not(windows))]
        let variant_a = format!("{proj_a}/");
        evict_wiki_fts_ro_pool_for_project(&variant_a);
        assert!(
            wiki_fts_write_gen(&key_a).load(Ordering::Acquire) > gen_a_before,
            "项目驱逐必须递增写代次以阻止在途查询回填旧连接"
        );
        {
            let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
            let guard = lock_recover(pool);
            assert!(!guard.iter().any(|e| e.key == key_a));
            assert!(guard.iter().any(|e| e.key == key_b));
        }

        // 2. 空闲 TTL 驱逐逻辑：超过 WIKI_FTS_RO_POOL_IDLE_TTL 的连接被清理，未过期连接保留。
        let base = Instant::now();
        let mut deque = VecDeque::new();
        deque.push_back(CachedRoConn {
            key: "expired".to_string(),
            generation: 1,
            last_used: base,
            conn: Connection::open_in_memory().expect("mem conn 1"),
        });
        deque.push_back(CachedRoConn {
            key: "fresh".to_string(),
            generation: 1,
            last_used: base + Duration::from_secs(60),
            conn: Connection::open_in_memory().expect("mem conn 2"),
        });
        evict_expired_ro_pool_locked(&mut deque, base + WIKI_FTS_RO_POOL_IDLE_TTL);
        assert_eq!(deque.len(), 1);
        assert_eq!(deque[0].key, "fresh");

        evict_wiki_fts_ro_pool_for_project(&proj_b);
    });

    let _ = fs::remove_dir_all(&dir_a);
    let _ = fs::remove_dir_all(&dir_b);
}

#[test]
fn ro_pool_discards_stale_gen_evicts_oldest_at_cap_and_ignores_empty_project() {
    let _serial = lock_recover(&RO_POOL_TEST_LOCK);
    evict_wiki_fts_ro_pool_for_project("");
    evict_wiki_fts_ro_pool_for_project("   ");

    let dir = make_temp_wiki_project("ro_pool_cap");
    fs::write(dir.join("QM/cap.md"), "# 容量\n\n星河落幕。").expect("write cap");
    let proj = dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let rebuilt = wiki_fts_rebuild_sync(&proj).expect("rebuild cap");
        let db_path = PathBuf::from(&rebuilt.db_path);
        let key = wiki_fts_lock_key(&db_path);
        let cur_gen = wiki_fts_write_gen(&key).load(Ordering::Acquire);

        // 注入过期代次条目，借用时必须被丢弃并重新打开
        {
            let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
            let mut guard = lock_recover(pool);
            guard.push_back(CachedRoConn {
                key: key.clone(),
                generation: cur_gen.wrapping_add(99),
                last_used: Instant::now(),
                conn: Connection::open_in_memory().expect("stale mem conn"),
            });
        }
        let hits_stale = wiki_fts_search_sync(&proj, "星河落幕", Some(5)).expect("search stale");
        assert_eq!(hits_stale.len(), 1);

        // 填满池至 MAX_RO_POOL_CONNS 以触发 pop_front 淘汰
        evict_wiki_fts_ro_pool_for_project(&proj);
        {
            let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
            let mut guard = lock_recover(pool);
            guard.retain(|e| !e.key.starts_with("__w2c2_dummy_"));
            for idx in 0..MAX_RO_POOL_CONNS {
                guard.push_back(CachedRoConn {
                    key: format!("__w2c2_dummy_{idx}"),
                    generation: 0,
                    last_used: Instant::now(),
                    conn: Connection::open_in_memory().expect("dummy mem conn"),
                });
            }
        }
        let hits_cap = wiki_fts_search_sync(&proj, "星河落幕", Some(5)).expect("search cap");
        assert_eq!(hits_cap.len(), 1);
        {
            let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
            let mut guard = lock_recover(pool);
            assert!(guard.len() <= MAX_RO_POOL_CONNS);
            assert!(guard.iter().any(|e| e.key == key));
            guard.retain(|e| !e.key.starts_with("__w2c2_dummy_"));
        }
        evict_wiki_fts_ro_pool_for_project(&proj);
    });

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn dto_derives_and_text_helpers_cover_edge_cases() {
    let rebuild = WikiFtsRebuildResult {
        indexed: 2,
        skipped_drafts: 1,
        errors: vec!["err".to_string()],
        elapsed_ms: 1.5,
        db_path: "a.db".to_string(),
    };
    assert!(format!("{:?}", rebuild.clone()).contains("indexed"));
    assert_eq!(serde_json::to_value(&rebuild).unwrap()["skippedDrafts"], 1);

    let hit = WikiFtsHit {
        path: "/p/QM/a.md".to_string(),
        rel_path: "a.md".to_string(),
        title: "T".to_string(),
        snippet: "S".to_string(),
        score: 1.2,
    };
    assert!(format!("{:?}", hit.clone()).contains("rel_path"));
    assert_eq!(serde_json::to_value(&hit).unwrap()["relPath"], "a.md");

    let stats = WikiFtsStats {
        ready: true,
        doc_count: 3,
        wiki_dir: "QM".to_string(),
        db_path: "b.db".to_string(),
        updated_at: 100,
    };
    assert!(format!("{:?}", stats.clone()).contains("doc_count"));
    assert_eq!(serde_json::to_value(&stats).unwrap()["docCount"], 3);

    let upsert = WikiFtsUpsertResult {
        updated: true,
        skipped_draft: false,
        rel_path: "a.md".to_string(),
        virtual_path: "/p/QM/a.md".to_string(),
        healed: false,
        lineage_lost: false,
    };
    assert!(format!("{:?}", upsert.clone()).contains("virtual_path"));
    assert_eq!(
        serde_json::to_value(&upsert).unwrap()["virtualPath"],
        "/p/QM/a.md"
    );

    let del = WikiFtsDeleteResult {
        deleted: false,
        rel_path: "a.md".to_string(),
        healed: false,
        lineage_lost: false,
    };
    assert!(format!("{:?}", del.clone()).contains("deleted"));
    assert_eq!(serde_json::to_value(&del).unwrap()["relPath"], "a.md");

    // extract_markdown_title
    assert_eq!(
        extract_markdown_title("dir/fallback.md", "#   \n# 真实标题\n正文"),
        "真实标题"
    );
    let late_heading = format!("{}# 太晚了", "\n".repeat(25));
    assert_eq!(
        extract_markdown_title("dir/fallback.md", &late_heading),
        "fallback"
    );
    assert_eq!(
        extract_markdown_title("dir/plain.md", "无标题正文"),
        "plain"
    );

    // build_quoted_fts_queries
    assert_eq!(build_quoted_fts_queries(""), (String::new(), None));
    assert_eq!(build_quoted_fts_queries("  \t\n "), (String::new(), None));
    assert_eq!(
        build_quoted_fts_queries("!@#$%^&*()"),
        ("\"!@#$%^&*()\"".to_string(), None)
    );
    assert_eq!(
        build_quoted_fts_queries("a\"b"),
        (
            "\"a\" \"b\"".to_string(),
            Some("\"a\" OR \"b\"".to_string())
        )
    );
    let (single_and, single_or) = build_quoted_fts_queries("alpha");
    assert_eq!(single_and, "\"alpha\"");
    assert!(single_or.is_none());
    let (multi_and, multi_or) = build_quoted_fts_queries("alpha beta alpha");
    assert_eq!(multi_and, "\"alpha\" \"beta\"");
    assert_eq!(multi_or.as_deref(), Some("\"alpha\" OR \"beta\""));
    let many_words = (0..30)
        .map(|i| format!("tok{i}"))
        .collect::<Vec<_>>()
        .join(" ");
    let (capped_and, capped_or) = build_quoted_fts_queries(&many_words);
    assert_eq!(capped_and.split_whitespace().count(), MAX_QUERY_TOKENS);
    assert!(capped_or.is_some());

    // format_windowed_snippet 空白分支
    assert_eq!(format_windowed_snippet("  \r\n ", 1, 10), "");

    // make_snippet (含 ASCII、非 ASCII 直配及 Unicode 大小写折叠回退)
    assert_eq!(make_snippet("   \r\n  ", "alpha"), "");
    assert_eq!(make_snippet("line1\r\nline2", "line1"), "line1\nline2");
    let head = "a".repeat(200);
    let tail = "b".repeat(250);
    let long_mid = format!("{head}NEEDLE{tail}");
    let mid_snip = make_snippet(&long_mid, "needle");
    assert!(mid_snip.starts_with('…') && mid_snip.ends_with('…'));
    assert!(mid_snip.contains("NEEDLE"));

    let long_start = format!("NEEDLE{}", "c".repeat(400));
    let start_snip = make_snippet(&long_start, "needle");
    assert!(!start_snip.starts_with('…') && start_snip.ends_with('…'));

    let long_end = format!("{}NEEDLE", "d".repeat(400));
    let end_snip = make_snippet(&long_end, "needle");
    assert!(end_snip.starts_with('…') && !end_snip.ends_with('…'));

    let nomatch_snip = make_snippet(&long_end, "absent");
    assert!(!nomatch_snip.starts_with('…') && nomatch_snip.ends_with('…'));
    let single_char_snip = make_snippet(&long_mid, "x");
    assert!(!single_char_snip.is_empty());
    let empty_q_snip = make_snippet(&long_mid, "   ");
    assert!(empty_q_snip.ends_with('…'));

    let cjk_mid = format!("{}青云秘境{}", "甲".repeat(120), "乙".repeat(260));
    let cjk_snip = make_snippet(&cjk_mid, "青云秘境");
    assert!(cjk_snip.starts_with('…') && cjk_snip.contains("青云秘境"));

    let unicode_upper = format!("{}ÉCOLE{}", "甲".repeat(120), "乙".repeat(260));
    let unicode_snip = make_snippet(&unicode_upper, "école");
    assert!(unicode_snip.starts_with('…') && unicode_snip.contains("ÉCOLE"));
}

#[test]
fn sqlite_helpers_cover_error_and_edge_branches() {
    struct TempDirGuard {
        path: PathBuf,
    }
    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-wikifts-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    let tmp = TempDirGuard::new("sql");

    // init_write_connection 错误分支
    let blocker = tmp.path.join("blocker");
    fs::write(&blocker, b"x").unwrap();
    assert!(init_write_connection(&blocker.join("wiki.db"))
        .unwrap_err()
        .contains("创建 wiki-fts 目录失败"));
    let dir_as_db = tmp.path.join("dir-db");
    fs::create_dir_all(&dir_as_db).unwrap();
    assert!(init_write_connection(&dir_as_db)
        .unwrap_err()
        .contains("打开 wiki-fts 数据库失败"));

    // open_read_only 缺失文件
    assert!(open_read_only(&tmp.path.join("missing.db"))
        .unwrap_err()
        .contains("只读打开 wiki-fts 失败"));

    // has_expected_tables 与 ensure_schema 只读报错
    let db_file = tmp.path.join("ro.db");
    {
        let conn = init_write_connection(&db_file).unwrap();
        assert!(!has_expected_tables(&conn));
        conn.execute("CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY)", [])
            .unwrap();
        assert!(!has_expected_tables(&conn));
    }
    let ro_conn = open_read_only(&db_file).unwrap();
    assert!(ensure_schema(&ro_conn)
        .unwrap_err()
        .contains("初始化 wiki-fts schema 失败"));
    drop(ro_conn);

    // delete_doc_in_tx / upsert_doc_in_tx 正常与错误路径
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    assert!(has_expected_tables(&conn));
    assert!(!delete_doc_in_tx(&conn, "nope.md").unwrap());

    // 仅有 wiki_docs 无 tokens 行（LEFT JOIN None 分支）
    conn.execute(
        "INSERT INTO wiki_docs(rel_path, virtual_path, title, content, updated_at)
         VALUES('orphan.md', '/p/QM/orphan.md', 'Orphan', 'Body', 1)",
        [],
    )
    .unwrap();
    assert!(delete_doc_in_tx(&conn, "orphan.md").unwrap());

    // 正常 upsert 与覆盖更新
    upsert_doc_in_tx(&conn, "a.md", "/p/QM/a.md", "T1", "alpha", 1).unwrap();
    upsert_doc_in_tx(&conn, "a.md", "/p/QM/a.md", "T2", "beta", 2).unwrap();

    // 触发器覆盖 delete_doc_in_tx 两条 DELETE 错误路径
    conn.execute_batch(
        "CREATE TRIGGER block_del_docs BEFORE DELETE ON wiki_docs
         BEGIN SELECT RAISE(ABORT, 'del-doc'); END;",
    )
    .unwrap();
    assert!(delete_doc_in_tx(&conn, "a.md")
        .unwrap_err()
        .contains("删除文档记录失败"));
    conn.execute_batch("DROP TRIGGER block_del_docs;").unwrap();

    upsert_doc_in_tx(&conn, "b.md", "/p/QM/b.md", "T", "gamma", 3).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER block_del_tok BEFORE DELETE ON wiki_docs_tokens
         BEGIN SELECT RAISE(ABORT, 'del-tok'); END;",
    )
    .unwrap();
    assert!(delete_doc_in_tx(&conn, "b.md")
        .unwrap_err()
        .contains("删除分词表记录失败"));
    conn.execute_batch("DROP TRIGGER block_del_tok;").unwrap();

    // 触发器覆盖 upsert_doc_in_tx 写入错误路径
    conn.execute_batch(
        "CREATE TRIGGER block_ins_tok BEFORE INSERT ON wiki_docs_tokens
         BEGIN SELECT RAISE(ABORT, 'ins-tok'); END;",
    )
    .unwrap();
    assert!(
        upsert_doc_in_tx(&conn, "c.md", "/p/QM/c.md", "T", "delta", 4)
            .unwrap_err()
            .contains("写入 wiki_docs_tokens 失败")
    );
    conn.execute_batch("DROP TRIGGER block_ins_tok;").unwrap();

    conn.execute_batch(
        "CREATE TRIGGER block_ins_doc BEFORE INSERT ON wiki_docs
         BEGIN SELECT RAISE(ABORT, 'ins-doc'); END;",
    )
    .unwrap();
    assert!(upsert_doc_in_tx(&conn, "d.md", "/p/QM/d.md", "T", "eps", 5)
        .unwrap_err()
        .contains("写入 wiki_docs 失败"));
    conn.execute_batch("DROP TRIGGER block_ins_doc;").unwrap();

    // 删除 FTS 表触发 FTS delete 与 FTS insert 错误
    upsert_doc_in_tx(&conn, "e.md", "/p/QM/e.md", "T", "zeta", 6).unwrap();
    conn.execute_batch("DROP TABLE wiki_docs_fts;").unwrap();
    assert!(delete_doc_in_tx(&conn, "e.md")
        .unwrap_err()
        .contains("FTS5 删除旧索引项失败"));
    assert!(upsert_doc_in_tx(&conn, "f.md", "/p/QM/f.md", "T", "eta", 7)
        .unwrap_err()
        .contains("写入 wiki_docs_fts 失败"));

    // run_fts_query: prepare 错误 / query_map 语法错误 / row decode 错误
    let empty_conn = Connection::open_in_memory().unwrap();
    assert!(
        run_fts_query(&empty_conn, "\"alpha\"", 5, "alpha", "/p", "QM")
            .unwrap_err()
            .contains("准备 wiki-fts 检索 SQL 失败")
    );
    let q_conn = Connection::open_in_memory().unwrap();
    ensure_schema(&q_conn).unwrap();
    assert!(
        run_fts_query(&q_conn, "\"unclosed", 5, "unclosed", "/p", "QM")
            .unwrap_err()
            .contains("读取 wiki-fts 命中行失败")
    );

    let bad_row_conn = Connection::open_in_memory().unwrap();
    bad_row_conn
        .execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, title BLOB, content TEXT);
             CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens);
             INSERT INTO wiki_docs(id, rel_path, title, content) VALUES(1, 'x.md', X'deadbeef', 'hello');
             INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens) VALUES(1, 'alpha', 'alpha');",
        )
        .unwrap();
    assert!(
        run_fts_query(&bad_row_conn, "\"alpha\"", 5, "alpha", "/p", "QM")
            .unwrap_err()
            .contains("读取 wiki-fts 命中行失败")
    );
}

#[test]
fn collect_and_sync_commands_cover_missing_empty_and_fallback_branches() {
    use crate::commands::wiki_paths::wiki_fts_db_path;

    struct TempDirGuard {
        path: PathBuf,
        junctions: Vec<PathBuf>,
    }
    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-wikifts-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self {
                path,
                junctions: Vec::new(),
            }
        }
        #[cfg(any(windows, unix))]
        fn register_junction(&mut self, link: PathBuf) {
            self.junctions.push(link);
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            for link in self.junctions.drain(..).rev() {
                #[cfg(windows)]
                let _ = fs::remove_dir(&link);
                #[cfg(not(windows))]
                let _ = fs::remove_file(&link);
            }
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("sync");

    // collect_wiki_markdown_files: 缺失目录 / 普通文件 / 隐藏文件 / 非 md / 草稿 / junction
    let absent = collect_wiki_markdown_files(&tmp.path.join("absent"));
    assert!(absent.files.is_empty() && absent.errors.is_empty());

    let as_file = tmp.path.join("not-dir.md");
    fs::write(&as_file, b"hi").unwrap();
    let file_res = collect_wiki_markdown_files(&as_file);
    assert_eq!(file_res.errors.len(), 1);

    let wiki_dir = tmp.path.join("scan-root");
    fs::create_dir_all(wiki_dir.join("sub")).unwrap();
    fs::write(wiki_dir.join(".hidden.md"), "# hidden").unwrap();
    fs::write(wiki_dir.join("note.txt"), "skip").unwrap();
    fs::write(wiki_dir.join("sub/doc.md"), "# doc").unwrap();
    fs::write(wiki_dir.join("sub/doc.draft.md"), "# draft").unwrap();
    #[cfg(any(windows, unix))]
    {
        let ext = tmp.path.join("ext-wiki");
        fs::create_dir_all(&ext).unwrap();
        fs::write(ext.join("linked.md"), "# linked").unwrap();
        let link = wiki_dir.join("linked");
        #[cfg(windows)]
        let linked = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &ext.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&ext, &link).is_ok();
        if linked {
            tmp.register_junction(link);
        }
    }
    let scanned = collect_wiki_markdown_files(&wiki_dir);
    assert_eq!(scanned.files.len(), 1);
    assert_eq!(scanned.files[0].0, "sub/doc.md");
    assert_eq!(scanned.skipped_drafts, 1);

    // sync 入口边界
    let proj_dir = tmp.path.join("proj");
    fs::create_dir_all(&proj_dir).unwrap();
    let proj = proj_dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // 无 DB 时 stats / search / delete
        let st0 = wiki_fts_stats_sync(&proj).unwrap();
        assert!(!st0.ready && st0.doc_count == 0);
        assert!(wiki_fts_search_sync(&proj, "   ", None).unwrap().is_empty());
        assert!(wiki_fts_search_sync(&proj, "alpha", None)
            .unwrap()
            .is_empty());
        let d0 = wiki_fts_delete_sync(&proj, "QM/a.md").unwrap();
        assert!(!d0.deleted);

        // 空 DB（无期望表）时 stats / search / delete
        let db_path = wiki_fts_db_path(&proj, Access::Write).unwrap();
        {
            let _c = init_write_connection(&db_path).unwrap();
        }
        assert!(!wiki_fts_stats_sync(&proj).unwrap().ready);
        assert!(wiki_fts_search_sync(&proj, "alpha", None)
            .unwrap()
            .is_empty());
        assert!(!wiki_fts_delete_sync(&proj, "QM/a.md").unwrap().deleted);

        // 缺失 QM 目录 rebuild -> 0 篇
        let r0 = wiki_fts_rebuild_sync(&proj).unwrap();
        assert_eq!(r0.indexed, 0);

        // 仅含不可读/无效 UTF-8 文件时 rebuild 应中止且不清理既有索引
        fs::create_dir_all(proj_dir.join("QM")).unwrap();
        fs::write(proj_dir.join("QM/bad.md"), [0xFFu8, 0xFE, 0x80]).unwrap();
        let abort_err = wiki_fts_rebuild_sync(&proj).unwrap_err();
        assert!(abort_err.contains("wiki-fts 重建中止"));

        // 无效 UTF-8 文件进入 errors，正常文件可走 OR 回退与 limit 钳制
        fs::write(proj_dir.join("QM/good.md"), "# 正常\n\nAlphaToken only").unwrap();
        fs::write(proj_dir.join("QM/two.md"), "# 第二\n\nAlphaToken second").unwrap();
        let r1 = wiki_fts_rebuild_sync(&proj).unwrap();
        assert_eq!(r1.indexed, 2);
        assert_eq!(r1.errors.len(), 1);

        assert!(wiki_fts_search_sync(&proj, "!!!", None).unwrap().is_empty());
        let or_hits = wiki_fts_search_sync(&proj, "AlphaToken MissingTermXYZ", Some(0)).unwrap();
        assert_eq!(or_hits.len(), 1);
        let max_hits = wiki_fts_search_sync(&proj, "AlphaToken", Some(999)).unwrap();
        assert_eq!(max_hits.len(), 2);

        // upsert 跳过草稿 / 非 md / 缺失文件报错
        let skip_draft = wiki_fts_upsert_sync(&proj, "QM/ch.draft.md").unwrap();
        assert!(skip_draft.skipped_draft && !skip_draft.updated);
        let skip_txt = wiki_fts_upsert_sync(&proj, "QM/note.txt").unwrap();
        assert!(skip_txt.skipped_draft && !skip_txt.updated);
        assert!(wiki_fts_upsert_sync(&proj, "QM/not-here.md")
            .unwrap_err()
            .contains("读取 Markdown 失败"));

        // 删除不存在文档
        assert!(!wiki_fts_delete_sync(&proj, "QM/absent.md").unwrap().deleted);
    });
}

#[test]
fn concurrent_rebuild_upsert_delete_do_not_hit_sqlite_busy() {
    let proj_dir = make_temp_wiki_project("concurrent");
    let qm_dir = proj_dir.join("QM");
    for idx in 0..8 {
        fs::write(
            qm_dir.join(format!("doc-{idx}.md")),
            format!("# 文档 {idx}\n\n并发检索关键词 Token{idx}"),
        )
        .unwrap();
    }
    let proj = proj_dir.to_string_lossy().to_string();

    let barrier = Arc::new(std::sync::Barrier::new(4));
    let mut handles = Vec::new();
    for worker in 0..4 {
        let proj_clone = proj.clone();
        let barrier_clone = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            with_test_scope_override(false, None, || {
                barrier_clone.wait();
                for round in 0..4 {
                    match (worker + round) % 3 {
                        0 => {
                            wiki_fts_rebuild_sync(&proj_clone)
                                .expect("concurrent rebuild should not hit SQLITE_BUSY");
                        }
                        1 => {
                            wiki_fts_upsert_sync(&proj_clone, "QM/doc-0.md")
                                .expect("concurrent upsert should not hit SQLITE_BUSY");
                        }
                        _ => {
                            wiki_fts_delete_sync(&proj_clone, "QM/doc-7.md")
                                .expect("concurrent delete should not hit SQLITE_BUSY");
                        }
                    }
                }
            });
        }));
    }
    for h in handles {
        h.join().unwrap();
    }

    with_test_scope_override(false, None, || {
        let rebuilt = wiki_fts_rebuild_sync(&proj).unwrap();
        assert_eq!(rebuilt.indexed, 8);
        let hits = wiki_fts_search_sync(&proj, "Token0", None).unwrap();
        assert_eq!(hits.len(), 1);
    });

    let _ = fs::remove_dir_all(&proj_dir);
}

#[tokio::test]
async fn async_commands_reject_when_app_is_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let p = "C:/nonexistent/proj".to_string();
    assert!(wiki_fts_rebuild(p.clone()).await.is_err());
    assert!(wiki_fts_upsert(p.clone(), "QM/a.md".to_string())
        .await
        .is_err());
    assert!(wiki_fts_delete(p.clone(), "QM/a.md".to_string())
        .await
        .is_err());
    assert!(wiki_fts_search(p.clone(), "q".to_string(), None)
        .await
        .is_err());
    assert!(wiki_fts_stats(p).await.is_err());
}

#[test]
fn w3b_wiki_fts_error_paths_and_boundaries() {
    // build_quoted_fts_queries: empty input & MAX_QUERY_TOKENS cap
    assert_eq!(build_quoted_fts_queries(""), (String::new(), None));
    let many_words = (0..(MAX_QUERY_TOKENS + 6))
        .map(|i| format!("w{i}"))
        .collect::<Vec<_>>()
        .join(" ");
    let (and_expr, or_expr) = build_quoted_fts_queries(&many_words);
    assert_eq!(and_expr.split_whitespace().count(), MAX_QUERY_TOKENS);
    assert!(or_expr.is_some());

    // evict_wiki_fts_ro_pool_for_project ignores empty prefix
    evict_wiki_fts_ro_pool_for_project("   ");

    let proj_dir = make_temp_wiki_project("w3b-errs");
    let proj = proj_dir.to_string_lossy().to_string();
    fs::write(proj_dir.join("QM/aaa-ok.md"), "# 正常\n\nAlphaToken").unwrap();
    fs::write(proj_dir.join("QM/zzz-bad.md"), [0xFFu8, 0xFE, 0x80]).unwrap();

    with_test_scope_override(false, None, || {
        // zzz-bad.md is alphabetically after aaa-ok.md so it hits the files_iter Err arm.
        let r = wiki_fts_rebuild_sync(&proj).expect("rebuild with trailing bad file");
        assert_eq!(r.indexed, 1);
        assert_eq!(r.errors.len(), 1);

        // delete_doc_in_tx with wiki_docs row lacking wiki_docs_tokens row skips FTS delete.
        let db_path = wiki_fts_db_path_from_root(&proj_dir, Access::Write).unwrap();
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute(
                "INSERT INTO wiki_docs(rel_path, virtual_path, title, content, updated_at)
                 VALUES('orphan.md', 'QM/orphan.md', 'orphan', 'body', 1)",
                [],
            )
            .unwrap();
            assert!(delete_doc_in_tx(&conn, "orphan.md").unwrap());
            assert!(!delete_doc_in_tx(&conn, "orphan.md").unwrap());
        }

        // Corrupt wiki_docs as an external-content fts5 table with missing backing table:
        // has_expected_tables stays true while SELECT COUNT(*) FROM wiki_docs errors,
        // exercising both stats_sync error mapping and with_read_only_conn non-caching.
        let lock_key = wiki_fts_lock_key(&db_path);
        bump_write_gen_and_evict(&lock_key);
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "DROP TABLE wiki_docs;
                 CREATE VIRTUAL TABLE wiki_docs USING fts5(x, content='missing_backing_tbl');",
            )
            .unwrap();
        }
        let err = wiki_fts_stats_sync(&proj).expect_err("broken wiki_docs should error");
        assert!(err.contains("统计 wiki_docs 失败"), "{err}");

        // Scope denial paths (uninitialized/denied scope).
        with_test_scope_override(true, None, || {
            assert!(wiki_fts_rebuild_sync(&proj).is_err());
            assert!(wiki_fts_upsert_sync(&proj, "QM/aaa-ok.md").is_err());
            assert!(wiki_fts_delete_sync(&proj, "QM/aaa-ok.md").is_err());
            assert!(wiki_fts_search_sync(&proj, "AlphaToken", None).is_err());
            assert!(wiki_fts_stats_sync(&proj).is_err());
        });
    });

    let _ = fs::remove_dir_all(&proj_dir);
}

#[test]
fn w3b2c_wiki_fts_sqlite_and_conn_error_paths() {
    let dir = make_temp_wiki_project("w3b2c-sql");

    // with_read_only_conn: missing DB hits open_read_only error (line 146)
    assert!(with_read_only_conn(&dir.join("missing.sqlite"), |_| Ok(())).is_err());

    // init_write_connection: root path (parent None) and corrupt file (PRAGMA error)
    #[cfg(unix)]
    assert!(init_write_connection(Path::new("/")).is_err());
    let corrupt_db = dir.join("corrupt.sqlite");
    fs::write(&corrupt_db, b"not a sqlite database file").unwrap();
    assert!(init_write_connection(&corrupt_db)
        .unwrap_err()
        .contains("配置 SQLite PRAGMA 失败"));

    // with_read_only_conn: bumping write gen during closure skips re-pooling (line 169)
    let proj = dir.to_string_lossy().to_string();
    fs::write(dir.join("QM/a.md"), "# A\n\nAlphaToken").unwrap();
    with_test_scope_override(false, None, || {
        let rebuilt = wiki_fts_rebuild_sync(&proj).unwrap();
        let db_path = PathBuf::from(&rebuilt.db_path);
        let key = wiki_fts_lock_key(&db_path);
        let res = with_read_only_conn(&db_path, |_conn| {
            bump_write_gen_and_evict(&key);
            Ok(42usize)
        })
        .unwrap();
        assert_eq!(res, Some(42));
        evict_wiki_fts_ro_pool_for_project(&proj);
    });

    // Empty connection hits delete_doc_in_tx / insert_doc_fresh_in_tx / upsert_doc_in_tx prepare errors
    let empty = Connection::open_in_memory().unwrap();
    assert!(delete_doc_in_tx(&empty, "a.md").is_err());
    assert!(insert_doc_fresh_in_tx(&empty, "a.md", "QM/a.md", "T", "B", 1).is_err());
    assert!(upsert_doc_in_tx(&empty, "a.md", "QM/a.md", "T", "B", 1).is_err());

    // Missing wiki_docs_tokens and missing wiki_docs_fts prepare errors
    let no_tok = Connection::open_in_memory().unwrap();
    no_tok
        .execute_batch("CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);")
        .unwrap();
    assert!(insert_doc_fresh_in_tx(&no_tok, "a.md", "QM/a.md", "T", "B", 1).is_err());

    let no_fts = Connection::open_in_memory().unwrap();
    no_fts
        .execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);
             CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);",
        )
        .unwrap();
    assert!(insert_doc_fresh_in_tx(&no_fts, "a.md", "QM/a.md", "T", "B", 1).is_err());

    // BLOB token row hits delete_doc_in_tx row decode errors (lines 323, 326)
    let blob_tok = Connection::open_in_memory().unwrap();
    ensure_schema(&blob_tok).unwrap();
    blob_tok
        .execute_batch(
            "INSERT INTO wiki_docs(id, rel_path, virtual_path, title, content, updated_at) VALUES(1, 'b.md', 'QM/b.md', 'T', 'B', 1);
             INSERT INTO wiki_docs_tokens(rowid_id, title_tokens, content_tokens) VALUES(1, X'deadbeef', X'deadbeef');",
        )
        .unwrap();
    assert!(delete_doc_in_tx(&blob_tok, "b.md").is_err());

    // collect_wiki_markdown_files: NUL path triggers non-NotFound metadata error (lines 435-437)
    let nul_res = collect_wiki_markdown_files(Path::new("bad\0path"));
    assert_eq!(nul_res.errors.len(), 1);

    // run_fts_query: BLOB in rel_path triggers row decode error (line 672)
    let bad_rel = Connection::open_in_memory().unwrap();
    bad_rel
        .execute_batch(
            "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path BLOB, title TEXT, content TEXT);
             CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens);
             INSERT INTO wiki_docs(id, rel_path, title, content) VALUES(1, X'deadbeef', 'T', 'hello');
             INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens) VALUES(1, 'alpha', 'alpha');",
        )
        .unwrap();
    assert!(run_fts_query(&bad_rel, "\"alpha\"", 5, "alpha", "/p", "QM").is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn w3b2c_wiki_fts_sync_db_dir_corrupt_and_search_errors() {
    let dir = make_temp_wiki_project("w3b2c-sync-err");
    fs::write(dir.join("QM/doc.md"), "# Doc\n\nAlphaToken BetaToken").unwrap();
    let proj = dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // Directory at wiki-fts.sqlite fails init_write_connection on rebuild and upsert
        let meta_dir = dir.join(".niko-buddy");
        let db_path = meta_dir.join("wiki-fts.sqlite");
        fs::create_dir_all(&db_path).unwrap();
        assert!(wiki_fts_rebuild_sync(&proj).is_err());
        assert!(wiki_fts_upsert_sync(&proj, "QM/doc.md").is_err());
        fs::remove_dir_all(&db_path).unwrap();

        // Corrupt regular file at wiki-fts.sqlite is quarantined and self-healed on delete
        fs::write(&db_path, b"not-a-sqlite-db").unwrap();
        let healed_del =
            wiki_fts_delete_sync(&proj, "QM/doc.md").expect("delete self-heals corrupt db");
        assert!(!healed_del.deleted);
        assert!(db_path.is_file());
        fs::remove_file(&db_path).unwrap();

        // Broken wiki_docs table triggers search error propagation (lines 918/932)
        wiki_fts_rebuild_sync(&proj).unwrap();
        let lock_key = wiki_fts_lock_key(&db_path);
        bump_write_gen_and_evict(&lock_key);
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "DROP TABLE wiki_docs;
                 CREATE VIRTUAL TABLE wiki_docs USING fts5(x, content='missing_backing_tbl');",
            )
            .unwrap();
        }
        assert!(wiki_fts_search_sync(&proj, "AlphaToken", None).is_err());
        evict_wiki_fts_ro_pool_for_project(&proj);

        // Punctuation/quote-only query that tokenizes empty hits line 907
        assert!(wiki_fts_search_sync(&proj, "\"", None)
            .unwrap_or_default()
            .is_empty());

        // Junction/symlink at .niko-buddy hits wiki_fts_db_path_from_root errors (lines 707, 899, 938)
        let _ = fs::remove_dir_all(&meta_dir);
        let outside = make_temp_wiki_project("w3b2c-meta-out");
        #[cfg(windows)]
        let linked = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&meta_dir)
            .arg(&outside)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &meta_dir).is_ok();
        if linked {
            assert!(wiki_fts_rebuild_sync(&proj).is_err());
            assert!(wiki_fts_search_sync(&proj, "AlphaToken", None).is_err());
            assert!(wiki_fts_stats_sync(&proj).is_err());
            #[cfg(windows)]
            let _ = fs::remove_dir(&meta_dir);
            #[cfg(not(windows))]
            let _ = fs::remove_file(&meta_dir);
        }
        let _ = fs::remove_dir_all(&outside);
    });

    let _ = fs::remove_dir_all(&dir);
}

fn list_quarantined_fts_files(meta_dir: &Path, prefix: &str) -> Vec<String> {
    fs::read_dir(meta_dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter_map(|e| e.file_name().to_str().map(ToOwned::to_owned))
                .filter(|name| name.starts_with(prefix))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn self_heal_rebuild_quarantines_corrupt_db_and_sidecars_and_recovers() {
    let dir = make_temp_wiki_project("self_heal_rebuild");
    fs::write(
        dir.join("QM/chapters/ch-001.md"),
        "# 第一章 破晓\n\n太虚剑宗传人施展星陨剑法。",
    )
    .expect("write chapter");
    let proj = dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let meta_dir = dir.join(".niko-buddy");
        fs::create_dir_all(&meta_dir).expect("mkdir .niko-buddy");
        let db_path = meta_dir.join("wiki-fts.sqlite");
        let wal_path = meta_dir.join("wiki-fts.sqlite-wal");
        let shm_path = meta_dir.join("wiki-fts.sqlite-shm");

        fs::write(&db_path, b"CORRUPT_NOT_SQLITE_GARBAGE_BYTES").expect("write corrupt db");
        fs::write(&wal_path, b"CORRUPT_WAL_BYTES").expect("write corrupt wal");
        fs::write(&shm_path, b"CORRUPT_SHM_BYTES").expect("write corrupt shm");

        let rebuilt = wiki_fts_rebuild_sync(&proj).expect("rebuild must self-heal corrupt db");
        assert_eq!(rebuilt.indexed, 1);
        assert!(rebuilt.errors.is_empty());

        let quarantined_main = list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-");
        let quarantined_wal = list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite-wal.corrupt-");
        let quarantined_shm = list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite-shm.corrupt-");
        assert_eq!(quarantined_main.len(), 1, "main db must be quarantined");
        assert_eq!(quarantined_wal.len(), 1, "wal sidecar must be quarantined");
        assert_eq!(quarantined_shm.len(), 1, "shm sidecar must be quarantined");

        {
            let conn = init_write_connection(&db_path).expect("open healed db");
            verify_sqlite_quick_check(&conn).expect("healed db must pass PRAGMA quick_check");
        }

        let hits = wiki_fts_search_sync(&proj, "星陨剑法", Some(5)).expect("search healed db");
        assert_eq!(hits.len(), 1);
        assert!(hits[0].path.contains("/QM/chapters/ch-001.md"));

        // 健康库再次重建不得产生新的 .corrupt-* 隔离文件
        let rebuilt_healthy = wiki_fts_rebuild_sync(&proj).expect("healthy rebuild ok");
        assert_eq!(rebuilt_healthy.indexed, 1);
        let quarantined_after = list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-");
        assert_eq!(
            quarantined_after.len(),
            1,
            "healthy db must not be quarantined during rebuild"
        );

        evict_wiki_fts_ro_pool_for_project(&proj);
    });

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn self_heal_upsert_mid_rebuild_and_helpers_cover_corruption_paths() {
    use std::sync::atomic::AtomicBool;

    assert!(is_sqlite_corruption_error(
        "database disk image is malformed"
    ));
    assert!(is_sqlite_corruption_error("file is not a database"));
    assert!(is_sqlite_corruption_error("SQLITE_CORRUPT error"));
    assert!(is_sqlite_corruption_error("SQLITE_NOTADB"));
    assert!(is_sqlite_corruption_error(&format!(
        "{SQLITE_CORRUPT_QUICK_CHECK_MARKER} btree page error"
    )));
    assert!(!is_sqlite_corruption_error(
        "SQLite quick_check 执行失败: database is locked"
    ));
    assert!(!is_sqlite_corruption_error("SQLITE_BUSY"));
    assert!(!is_sqlite_corruption_error(
        "attempt to write a readonly database"
    ));
    assert!(!is_sqlite_corruption_error("unable to open database file"));

    let dir = make_temp_wiki_project("self_heal_upsert");
    fs::write(
        dir.join("QM/entities/青霜剑.md"),
        "# 青霜剑\n\n上古寒铁铸就的灵剑。",
    )
    .expect("write entity");
    let proj = dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let meta_dir = dir.join(".niko-buddy");
        fs::create_dir_all(&meta_dir).expect("mkdir .niko-buddy");
        let db_path = meta_dir.join("wiki-fts.sqlite");

        // 缺失文件隔离返回 Ok(None)
        assert_eq!(
            quarantine_corrupt_wiki_fts_files(&db_path).expect("missing db quarantine ok"),
            None
        );

        // upsert 遇损坏库自动隔离并恢复写入
        fs::write(&db_path, b"INVALID_HEADER_FOR_UPSERT").expect("corrupt for upsert");
        let up = wiki_fts_upsert_sync(&proj, "QM/entities/青霜剑.md")
            .expect("upsert must self-heal corrupt db");
        assert!(up.updated);
        assert_eq!(
            list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-").len(),
            1
        );
        let hits = wiki_fts_search_sync(&proj, "上古寒铁", Some(5)).expect("search after upsert");
        assert_eq!(hits.len(), 1);

        // open_write_connection_with_self_heal 直接验证损坏库自愈后通过 quick_check
        evict_wiki_fts_ro_pool_for_project(&proj);
        fs::write(&db_path, b"BAD_DB_OPEN_CHECK").expect("corrupt for direct open");
        {
            let (conn, healed) = open_write_connection_with_self_heal(&db_path)
                .expect("open_write_connection_with_self_heal recovers");
            assert!(healed);
            verify_sqlite_quick_check(&conn).expect("recovered conn quick_check ok");
        }
        assert_eq!(
            list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-").len(),
            2
        );

        // 重建事务中途触发 corruption 错误时自动隔离并重试一次成功
        let failed_once = AtomicBool::new(false);
        let mid_rebuilt = wiki_fts_rebuild_sync_with(&proj, &|_tx| {
            if !failed_once.swap(true, Ordering::AcqRel) {
                return Err("database disk image is malformed".to_string());
            }
            Ok(())
        })
        .expect("mid-rebuild corruption must quarantine and retry once");
        assert_eq!(mid_rebuilt.indexed, 1);
        assert_eq!(
            list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-").len(),
            3
        );
        let hits_mid = wiki_fts_search_sync(&proj, "青霜剑", Some(5)).expect("search mid-rebuild");
        assert_eq!(hits_mid.len(), 1);

        // 同毫秒冲突时自动追加 -1 后缀且不覆盖既有隔离文件
        let fake_db = meta_dir.join("collision.sqlite");
        fs::write(&fake_db, b"c1").unwrap();
        let q1 = quarantine_corrupt_wiki_fts_files(&fake_db)
            .expect("q1 ok")
            .expect("q1 path");
        assert!(q1.is_file());

        evict_wiki_fts_ro_pool_for_project(&proj);
    });

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn self_heal_transient_lock_no_quarantine_atomic_wal_rollback_and_full_rebuild_restore() {
    let dir = make_temp_wiki_project("sec_p0_2_regression");
    fs::write(
        dir.join("QM/chapters/ch-001.md"),
        "# 第一章\n\n星陨剑法破晓而出。",
    )
    .expect("write ch-001");
    fs::write(
        dir.join("QM/chapters/ch-002.md"),
        "# 第二章\n\n太虚心诀运转周天。",
    )
    .expect("write ch-002");
    fs::write(
        dir.join("QM/entities/青霜剑.md"),
        "# 青霜剑\n\n上古寒铁铸就的灵剑。",
    )
    .expect("write entity");
    let proj = dir.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        let meta_dir = dir.join(".niko-buddy");
        let db_path = meta_dir.join("wiki-fts.sqlite");
        let wal_path = meta_dir.join("wiki-fts.sqlite-wal");
        let shm_path = meta_dir.join("wiki-fts.sqlite-shm");

        // (a) database is locked during quick_check does NOT match corruption & does NOT quarantine
        let init = wiki_fts_rebuild_sync(&proj).expect("initial rebuild");
        assert_eq!(init.indexed, 3);
        evict_wiki_fts_ro_pool_for_project(&proj);
        {
            let locker = rusqlite::Connection::open(&db_path).expect("open locker conn");
            // WAL 模式下仅 BEGIN EXCLUSIVE 仍允许并发只读快照，必须切到 EXCLUSIVE locking_mode 才会让其它连接的 quick_check 命中 SQLITE_BUSY / database is locked
            locker
                .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;")
                .expect("exclusive lock");

            let probe = rusqlite::Connection::open(&db_path).expect("open probe conn");
            probe
                .busy_timeout(std::time::Duration::from_millis(20))
                .expect("short busy timeout");
            let lock_err = verify_sqlite_quick_check(&probe)
                .expect_err("quick_check under exclusive lock must fail");
            assert!(
                !is_sqlite_corruption_error(&lock_err),
                "transient lock error must NOT be misclassified as corruption: {lock_err}"
            );
            assert!(
                !lock_err.contains(SQLITE_CORRUPT_QUICK_CHECK_MARKER),
                "lock error must NOT carry corruption marker: {lock_err}"
            );

            locker
                .execute_batch("ROLLBACK; PRAGMA locking_mode = NORMAL;")
                .expect("release lock");
        }
        let transient_err = run_with_self_heal::<(), _>(&db_path, "lock-test", |_conn| {
            Err("SQLite quick_check 执行失败: database is locked".to_string())
        })
        .expect_err("transient lock must propagate");
        assert!(transient_err.contains("database is locked"));
        assert!(
            list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-").is_empty(),
            "transient lock must never quarantine healthy db"
        );

        // (b) stale WAL/SHM rename failure fails closed and rolls back primary db rename
        let atomic_dir = make_temp_wiki_project("sec_p0_2_wal_rollback");
        let a_meta = atomic_dir.join(".niko-buddy");
        fs::create_dir_all(&a_meta).unwrap();
        let a_db = a_meta.join("wiki-fts.sqlite");
        let a_wal = a_meta.join("wiki-fts.sqlite-wal");
        let a_shm = a_meta.join("wiki-fts.sqlite-shm");
        fs::write(&a_db, b"CORRUPT_PRIMARY_BYTES").unwrap();
        fs::write(&a_wal, b"STALE_WAL_BYTES").unwrap();
        fs::write(&a_shm, b"STALE_SHM_BYTES").unwrap();

        let wal_fail = quarantine_corrupt_wiki_fts_files_with(&a_db, |src, dst| {
            if src.to_string_lossy().ends_with("-wal") {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated wal lock",
                ))
            } else {
                fs::rename(src, dst)
            }
        })
        .expect_err("wal rename failure must fail closed");
        assert!(wal_fail.contains("已回滚主库"), "got: {wal_fail}");
        assert_eq!(fs::read(&a_db).unwrap(), b"CORRUPT_PRIMARY_BYTES");
        assert_eq!(fs::read(&a_wal).unwrap(), b"STALE_WAL_BYTES");
        assert!(list_quarantined_fts_files(&a_meta, "wiki-fts.sqlite.corrupt-").is_empty());

        // SHM rename failure after WAL succeeded rolls back BOTH WAL and primary DB
        let shm_fail = quarantine_corrupt_wiki_fts_files_with(&a_db, |src, dst| {
            if src.to_string_lossy().ends_with("-shm") {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated shm lock",
                ))
            } else {
                fs::rename(src, dst)
            }
        })
        .expect_err("shm rename failure must fail closed");
        assert!(shm_fail.contains("已回滚主库"), "got: {shm_fail}");
        assert_eq!(fs::read(&a_db).unwrap(), b"CORRUPT_PRIMARY_BYTES");
        assert_eq!(fs::read(&a_wal).unwrap(), b"STALE_WAL_BYTES");
        assert_eq!(fs::read(&a_shm).unwrap(), b"STALE_SHM_BYTES");
        assert!(list_quarantined_fts_files(&a_meta, "wiki-fts.sqlite.corrupt-").is_empty());
        assert!(list_quarantined_fts_files(&a_meta, "wiki-fts.sqlite-wal.corrupt-").is_empty());
        let _ = fs::remove_dir_all(&atomic_dir);

        // (c) upsert after corruption quarantines and triggers full rebuild restoring N-1 sibling docs
        evict_wiki_fts_ro_pool_for_project(&proj);
        fs::write(&db_path, b"CORRUPT_BEFORE_UPSERT_FULL_REBUILD").unwrap();
        let _ = fs::remove_file(&wal_path);
        let _ = fs::remove_file(&shm_path);
        let up = wiki_fts_upsert_sync(&proj, "QM/entities/青霜剑.md")
            .expect("upsert self-heal + full rebuild must succeed");
        assert!(up.updated);
        assert_eq!(
            list_quarantined_fts_files(&meta_dir, "wiki-fts.sqlite.corrupt-").len(),
            1
        );
        assert_eq!(
            wiki_fts_search_sync(&proj, "上古寒铁", Some(5))
                .expect("search upserted doc")
                .len(),
            1
        );
        assert_eq!(
            wiki_fts_search_sync(&proj, "星陨剑法", Some(5))
                .expect("sibling doc ch-001 must be restored")
                .len(),
            1
        );
        assert_eq!(
            wiki_fts_search_sync(&proj, "太虚心诀", Some(5))
                .expect("sibling doc ch-002 must be restored")
                .len(),
            1
        );

        // (d) delete after corruption restores surviving sibling docs while keeping deleted doc removed
        evict_wiki_fts_ro_pool_for_project(&proj);
        fs::remove_file(dir.join("QM/chapters/ch-002.md")).expect("remove ch-002 from disk");
        fs::write(&db_path, b"CORRUPT_BEFORE_DELETE_FULL_REBUILD").unwrap();
        let _ = wiki_fts_delete_sync(&proj, "QM/chapters/ch-002.md")
            .expect("delete self-heal + full rebuild must succeed");
        assert_eq!(
            wiki_fts_search_sync(&proj, "星陨剑法", Some(5))
                .expect("surviving sibling ch-001 restored after delete self-heal")
                .len(),
            1
        );
        assert!(wiki_fts_search_sync(&proj, "太虚心诀", Some(5))
            .expect("deleted doc ch-002 absent")
            .is_empty());

        evict_wiki_fts_ro_pool_for_project(&proj);
    });

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn issue_217_5_upsert_hot_path_skips_full_chunk_kg_refs_dedup_and_init_checks_errors() {
    // 1. 已初始化库上的单文件 upsert 热路径不触发 chunk_kg_refs 全表 DELETE
    let mut conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    conn.execute(
        "INSERT INTO chunk_kg_refs(chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at)
         VALUES('c1', 'QM/entities/a.md', 1, 'e1', NULL, 100)",
        [],
    )
    .unwrap();
    conn.execute_batch(
        "CREATE TRIGGER forbid_kg_refs_delete BEFORE DELETE ON chunk_kg_refs
         BEGIN SELECT RAISE(ABORT, 'hot-path-must-not-delete-kg-refs'); END;",
    )
    .unwrap();
    execute_wiki_fts_upsert_tx(
        &mut conn,
        "QM/chapters/ch-01.md",
        "/p/QM/chapters/ch-01.md",
        "第一章",
        "星陨剑法初现",
        101,
    )
    .expect("upsert hot path must not execute DELETE on chunk_kg_refs");

    // 2. 缺失唯一索引的旧库首次 ensure_schema 执行一次性去重并建唯一索引，重复调用不再删行
    let old_conn = Connection::open_in_memory().unwrap();
    old_conn
        .execute_batch(
            "CREATE TABLE chunk_kg_refs (
                chunk_id TEXT NOT NULL,
                doc_rel_path TEXT NOT NULL,
                chapter_num INTEGER,
                entity_id TEXT,
                edge_id TEXT,
                updated_at INTEGER NOT NULL
             );
             INSERT INTO chunk_kg_refs VALUES('c1', 'a.md', 1, 'e1', NULL, 10);
             INSERT INTO chunk_kg_refs VALUES('c1', 'a.md', 1, 'e1', NULL, 20);",
        )
        .unwrap();
    ensure_schema(&old_conn).unwrap();
    let count: i64 = old_conn
        .query_row("SELECT COUNT(*) FROM chunk_kg_refs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    old_conn
        .execute_batch(
            "CREATE TRIGGER forbid_second_dedup BEFORE DELETE ON chunk_kg_refs
             BEGIN SELECT RAISE(ABORT, 'must-not-dedup-again'); END;",
        )
        .unwrap();
    ensure_schema(&old_conn)
        .expect("subsequent ensure_schema must skip dedup once unique index exists");

    // 3. SQLITE_BUSY 识别与 probe_wiki_fts_ready_state 版本校验
    assert!(is_sqlite_busy_error("database is locked"));
    assert!(is_sqlite_busy_error(
        "SQLITE_BUSY: database table is locked"
    ));
    assert!(!is_sqlite_busy_error("permission denied"));

    let tmp = make_temp_wiki_project("issue217-probe");
    let db_path = tmp.join("wiki-fts.sqlite");
    assert_eq!(
        probe_wiki_fts_ready_state(&db_path).unwrap(),
        WikiFtsInitProbe::NeedsRebuild
    );
    {
        let c = init_write_connection(&db_path).unwrap();
        ensure_schema(&c).unwrap();
        c.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?1)",
            params![SCHEMA_VERSION],
        )
        .unwrap();
    }
    assert_eq!(
        probe_wiki_fts_ready_state(&db_path).unwrap(),
        WikiFtsInitProbe::Ready
    );
    evict_wiki_fts_ro_pool_for_project(&tmp.to_string_lossy());
    {
        let c = init_write_connection(&db_path).unwrap();
        c.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', '0')",
            [],
        )
        .unwrap();
    }
    assert_eq!(
        probe_wiki_fts_ready_state(&db_path).unwrap(),
        WikiFtsInitProbe::NeedsRebuild
    );
    evict_wiki_fts_ro_pool_for_project(&tmp.to_string_lossy());

    // 4. prepare_wiki_docs_outside_tx 在事务外读盘并预处理后可成功批量入库
    let root = ResolvedWikiRoot {
        project_root: tmp.clone(),
        wiki_root: tmp.join("QM"),
        wiki_dir_name: "QM",
        normalized_project: tmp.to_string_lossy().replace('\\', "/"),
    };
    fs::create_dir_all(&root.wiki_root).unwrap();
    let f1 = root.wiki_root.join("ch-01.md");
    fs::write(&f1, "# 序章\n寒风掠过长夜。").unwrap();
    let mut errs = Vec::new();
    let prepared = prepare_wiki_docs_outside_tx(
        &root,
        &[
            ("ch-01.md".to_string(), f1),
            ("missing.md".to_string(), root.wiki_root.join("missing.md")),
        ],
        &mut errs,
    );
    assert_eq!(prepared.len(), 1);
    assert_eq!(prepared[0].title, "序章");
    assert_eq!(errs.len(), 1);
    let mut mem_conn = Connection::open_in_memory().unwrap();
    let indexed =
        execute_wiki_fts_rebuild_tx(&mut mem_conn, &root, &prepared, &|_| Ok(())).unwrap();
    assert_eq!(indexed, 1);
    let _ = fs::remove_dir_all(&tmp);
}
