// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

fn temp_pack_path(label: &str, ext: &str) -> PathBuf {
    let id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "nb_refpack_test_{}_{}_{}",
        std::process::id(),
        id,
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(format!("{label}.{ext}"))
}

fn seed_test_pack(path: &Path) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch(
        "CREATE TABLE pack_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE wiki_pages (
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
           ('pack_id', 'weknora-wiki-v1'),
           ('schema_version', 'reference-pack/1.0'),
           ('built_at', '2026-12-03T05:00:00Z');",
    )
    .unwrap();

    let rows = [
        (
            "p1",
            "craft",
            "冲突与悬念",
            "章节开头三行内必须抛出核心冲突与信息差悬念。",
            "长篇网文黄金三章冲突节奏控制与微悬念钩子设计。",
            "published",
        ),
        (
            "p2",
            "world_ref",
            "唐朝官制",
            "三省六部制与科举取士流程梳理。",
            "中书门下尚书三省分工与吏户礼兵刑工六部职掌。",
            "published",
        ),
        (
            "p3",
            "stem_ref",
            "量子力学基础",
            "薛定谔方程与波函数概率诠释。",
            "量子力学中的态叠加原理与测量坍缩。",
            "published",
        ),
        (
            "p4",
            "tech",
            "内部架构文档",
            "Rust内部IPC签名与私钥管理",
            "tech collection contraband must never leak",
            "published",
        ),
        (
            "p5",
            "craft",
            "草稿悬念模板",
            "未发布草稿冲突",
            "draft conflict sample",
            "draft",
        ),
    ];

    for (id, col, title, summary, content, status) in rows {
        conn.execute(
            "INSERT INTO wiki_pages (
               id, collection, kb_id, kb_name, slug, title, page_type, status,
               wiki_path, category_path, summary, content, aliases, updated_at
             ) VALUES (?, ?, 'kb1', 'KB', ?, ?, 'concept', ?, ?, '[]', ?, ?, '[]', '')",
            rusqlite::params![
                id,
                col,
                id,
                title,
                status,
                format!("concept/{id}"),
                summary,
                content
            ],
        )
        .unwrap();
        let rowid = conn.last_insert_rowid();
        let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
        let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
        let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
        conn.execute(
            "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
            rusqlite::params![rowid, t_tok, s_tok, c_tok],
        )
        .unwrap();
    }
}

#[test]
fn reference_pack_inspect_excludes_tech_and_reads_meta() {
    let path = temp_pack_path("inspect", "sqlite");
    seed_test_pack(&path);
    let res = inspect_pack_sync(path.to_str().unwrap()).unwrap();
    assert_eq!(res.pack_id, "weknora-wiki-v1");
    assert!(!res.collection_counts.contains_key("tech"));
    assert_eq!(res.collection_counts.get("craft"), Some(&2));
    assert_eq!(res.collection_counts.get("world_ref"), Some(&1));
    assert_eq!(res.collection_counts.get("stem_ref"), Some(&1));
    assert_eq!(res.total_pages, 4);
}

#[test]
fn reference_pack_search_supports_cjk_bigrams_collection_filter_and_k11() {
    let path = temp_pack_path("search", "sqlite");
    seed_test_pack(&path);

    let craft_hits = search_pack_sync(
        path.to_str().unwrap(),
        "核心冲突 悬念",
        Some(vec!["craft".to_string()]),
        Some(5),
        Some(false),
    )
    .unwrap();
    assert_eq!(craft_hits.hits.len(), 1);
    assert_eq!(craft_hits.hits[0].id, "p1");
    assert_eq!(craft_hits.hits[0].trust, "reference_only");

    let stem_hits = search_pack_sync(
        path.to_str().unwrap(),
        "薛定谔方程",
        Some(vec!["stem_ref".to_string()]),
        Some(5),
        Some(false),
    )
    .unwrap();
    assert_eq!(stem_hits.hits.len(), 1);
    assert_eq!(stem_hits.hits[0].id, "p3");

    let blocked_err = search_pack_sync(
        path.to_str().unwrap(),
        "内部架构",
        Some(vec!["tech".to_string()]),
        Some(5),
        Some(false),
    )
    .unwrap_err();
    assert!(blocked_err.contains("REFERENCE_PACK_BLOCKED_COLLECTION"));

    let unfiltered = search_pack_sync(
        path.to_str().unwrap(),
        "contraband Rust",
        None,
        Some(10),
        Some(true),
    )
    .unwrap();
    assert!(unfiltered.hits.iter().all(|h| h.collection != "tech"));
}

#[test]
fn reference_pack_search_handles_and_to_or_fallback_and_fts_operators_safely() {
    let path = temp_pack_path("fallback", "sqlite");
    seed_test_pack(&path);

    let res = search_pack_sync(
        path.to_str().unwrap(),
        "官制 NEAR NOT \"()*^ 不存在词汇",
        None,
        Some(5),
        Some(false),
    )
    .unwrap();
    assert!(!res.hits.is_empty());
    assert_eq!(res.hits[0].id, "p2");
    assert_eq!(res.match_mode, "or");
}

#[test]
fn reference_pack_enforces_fs_scope_and_extension_guards() {
    let path = temp_pack_path("scoped", "sqlite");
    seed_test_pack(&path);

    crate::fs_scope::with_test_scope_override(true, None, || {
        let err = inspect_pack_sync(path.to_str().unwrap()).unwrap_err();
        assert!(err.contains("FS_SCOPE_DENIED"));

        crate::fs_scope::grant_open_file(&path).unwrap();
        let ok = inspect_pack_sync(path.to_str().unwrap()).unwrap();
        assert_eq!(ok.pack_id, "weknora-wiki-v1");
    });

    let bad_ext = temp_pack_path("wrong", "txt");
    std::fs::write(&bad_ext, "not sqlite").unwrap();
    let ext_err = inspect_pack_sync(bad_ext.to_str().unwrap()).unwrap_err();
    assert!(ext_err.contains("REFERENCE_PACK_INVALID_EXTENSION"));

    let mixed_err = search_pack_sync(
        path.to_str().unwrap(),
        "悬念",
        Some(vec!["craft".to_string(), "tech".to_string()]),
        Some(5),
        Some(false),
    )
    .unwrap_err();
    assert!(mixed_err.contains("REFERENCE_PACK_BLOCKED_COLLECTION"));

    assert!(has_blocked_git_component(Path::new(
        "C:/proj/.git./pack.sqlite"
    )));
    let git_err = inspect_pack_sync("C:/proj/.git./pack.sqlite").unwrap_err();
    assert!(git_err.contains("REFERENCE_PACK_DENIED"));

    let spoof = temp_pack_path("spoof_view", "sqlite");
    {
        let sconn = Connection::open(&spoof).unwrap();
        sconn
            .execute_batch(
                "CREATE TABLE dummy(x INT);
                 CREATE VIEW wiki_pages AS SELECT x FROM dummy;
                 CREATE VIEW wiki_pages_fts AS SELECT x FROM dummy;",
            )
            .unwrap();
    }
    let view_err = inspect_pack_sync(spoof.to_str().unwrap()).unwrap_err();
    assert!(view_err.contains("REFERENCE_PACK_INVALID_SCHEMA"));
}

#[test]
fn test_sparse_collection_triggers_exact_fallback_without_recall_loss() {
    let path = temp_pack_path("sparse_fallback", "sqlite");
    seed_test_pack(&path);
    let conn = Connection::open(&path).unwrap();
    let insert_doc = |id: &str, col: &str, title: &str, summary: &str, content: &str| {
        conn.execute(
            "INSERT INTO wiki_pages (
               id, collection, kb_id, kb_name, slug, title, page_type, status,
               wiki_path, category_path, summary, content, aliases, updated_at
             ) VALUES (?, ?, 'kb1', 'KB', ?, ?, 'concept', 'published', ?, '[]', ?, ?, '[]', '')",
            rusqlite::params![id, col, id, title, format!("{col}/{id}"), summary, content],
        )
        .unwrap();
        let rowid = conn.last_insert_rowid();
        let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
        let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
        let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
        conn.execute(
            "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
            rusqlite::params![rowid, t_tok, s_tok, c_tok],
        )
        .unwrap();
    };

    for idx in 0..95 {
        let id = format!("c_{idx}");
        insert_doc(
            &id,
            "corpus",
            "稀疏词汇 高频词条",
            "稀疏词汇 高频摘要",
            "稀疏词汇 稀疏词汇 语料正文",
        );
    }
    insert_doc(
        "lex_1",
        "lexicon",
        "无关联标题一",
        "普通辞书条目",
        "正文末尾附注：稀疏词汇 补充词条，其余为大量无关衬字用于稀释长度。",
    );
    insert_doc(
        "lex_2",
        "lexicon",
        "无关联标题二",
        "另一条辞书",
        "同样只在正文出现的 稀疏词汇 记录。",
    );
    drop(conn);

    let res = search_pack_sync(
        path.to_str().unwrap(),
        "稀疏词汇",
        Some(vec!["lexicon".to_string()]),
        Some(5),
        Some(false),
    )
    .unwrap();
    let ids: Vec<&str> = res.hits.iter().map(|h| h.id.as_str()).collect();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&"lex_1"));
    assert!(ids.contains(&"lex_2"));
}

#[test]
#[ignore = "Requires live D:\\writing\\_reference-packs\\corpus-165k-bm25.sqlite built by Phase 2B"]
fn bench_real_corpus_165k_bm25_pack_via_reference_pack_search() {
    let pack_path = "D:/writing/_reference-packs/corpus-165k-bm25.sqlite";
    let path_obj = Path::new(pack_path);
    assert!(
        path_obj.exists(),
        "missing Phase 2B SQLite pack at {pack_path}"
    );

    crate::fs_scope::with_test_scope_override(true, None, || {
        crate::fs_scope::grant_open_file(path_obj).unwrap();
        let inspected = inspect_pack_sync(pack_path).unwrap();
        assert_eq!(inspected.pack_id, "corpus-165k-bm25");
        assert!(inspected.total_pages >= 100_000);
        assert!(inspected.size_bytes <= 6_227_702_579);
        assert!(!inspected.collection_counts.contains_key("tech"));
        assert!(!inspected.collection_counts.contains_key("blocked"));
    });
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w30-refpack-{tag}-{}-{}",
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

fn create_pack(path: &Path, with_meta: bool, docs: &[(&str, &str, &str, &str, &str, &str)]) {
    let conn = Connection::open(path).unwrap();
    if with_meta {
        conn.execute_batch(
            "CREATE TABLE pack_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO pack_meta(key, value) VALUES
               ('pack_id', 'w30-pack'),
               ('schema_version', 'reference-pack/2.0'),
               ('built_at', '2026-12-09T00:00:00Z');",
        )
        .unwrap();
    }
    conn.execute_batch(
        "CREATE TABLE wiki_pages (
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
    .unwrap();
    for (id, col, title, summary, content, status) in docs {
        conn.execute(
            "INSERT INTO wiki_pages (
               id, collection, kb_id, kb_name, slug, title, page_type, status,
               wiki_path, category_path, summary, content, aliases, updated_at
             ) VALUES (?, ?, 'kb', 'KB', ?, ?, 'concept', ?, ?, '[]', ?, ?, '[]', '')",
            rusqlite::params![
                id,
                col,
                id,
                title,
                status,
                format!("{col}/{id}"),
                summary,
                content
            ],
        )
        .unwrap();
        let rowid = conn.last_insert_rowid();
        let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
        let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
        let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
        conn.execute(
            "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
            rusqlite::params![rowid, t_tok, s_tok, c_tok],
        )
        .unwrap();
    }
}

#[test]
fn dto_roundtrips_and_pure_helpers_cover_edges() {
    let mut counts = BTreeMap::new();
    counts.insert("craft".to_string(), 3);
    let inspect = ReferencePackInspectResult {
        pack_path: "/tmp/p.sqlite".to_string(),
        pack_id: "id".to_string(),
        schema_version: "1.0".to_string(),
        total_pages: 3,
        size_bytes: 128,
        collection_counts: counts,
        built_at: Some("2026-12-09T00:00:00Z".to_string()),
    };
    let inspect_rt: ReferencePackInspectResult =
        serde_json::from_str(&serde_json::to_string(&inspect).unwrap()).unwrap();
    assert_eq!(inspect_rt.pack_id, inspect.clone().pack_id);
    assert!(format!("{inspect:?}").contains("pack_id"));

    let hit = ReferencePackHit {
        id: "h1".to_string(),
        collection: "craft".to_string(),
        title: "T".to_string(),
        slug: "s".to_string(),
        wiki_path: "craft/h1".to_string(),
        page_type: "concept".to_string(),
        status: "published".to_string(),
        summary: "sum".to_string(),
        snippet: "snip".to_string(),
        score: 0.75,
        trust: "reference_only".to_string(),
    };
    let hit_rt: ReferencePackHit =
        serde_json::from_str(&serde_json::to_string(&hit).unwrap()).unwrap();
    assert_eq!(hit_rt.id, hit.clone().id);
    assert!(format!("{hit:?}").contains("reference_only"));

    let search = ReferencePackSearchResult {
        pack_path: "/tmp/p.sqlite".to_string(),
        query: "q".to_string(),
        match_mode: "and+or".to_string(),
        elapsed_ms: 1.2,
        hits: vec![hit],
    };
    let search_rt: ReferencePackSearchResult =
        serde_json::from_str(&serde_json::to_string(&search).unwrap()).unwrap();
    assert_eq!(search_rt.match_mode, search.clone().match_mode);
    assert!(format!("{search:?}").contains("and+or"));

    let k1 = PackCacheKey {
        canonical_path: PathBuf::from("/a.sqlite"),
        size_bytes: 10,
        modified_ns: 20,
    };
    assert!(k1 == k1.clone());

    assert!(has_allowed_sqlite_extension(Path::new("a.sqlite")));
    assert!(has_allowed_sqlite_extension(Path::new("a.SQLITE3")));
    assert!(has_allowed_sqlite_extension(Path::new("a.db")));
    assert!(!has_allowed_sqlite_extension(Path::new("a.txt")));
    assert!(!has_allowed_sqlite_extension(Path::new("noext")));
    assert!(has_blocked_git_component(Path::new("C:/p/.GIT /x.sqlite")));
    assert!(!has_blocked_git_component(Path::new(
        "C:/p/github/x.sqlite"
    )));

    assert_eq!(
        truncate_chars("  alpha \t beta \n gamma  ", 40),
        "alpha beta gamma"
    );
    assert_eq!(truncate_chars("hello world", 5), "hello...");

    assert!(build_fts_match_expressions("   \t\n ").is_none());
    let (punct_and, punct_or) = build_fts_match_expressions("!@#$%").unwrap();
    assert_eq!(punct_and, "\"!@#$%\"");
    assert!(punct_or.is_none());
    let (esc_and, esc_or) = build_fts_match_expressions("a\"b").unwrap();
    assert_eq!(esc_and, "\"a\" AND \"b\"");
    assert_eq!(esc_or.as_deref(), Some("\"a\" OR \"b\""));
    let (s_and, s_or) = build_fts_match_expressions("alpha").unwrap();
    assert_eq!(s_and, "\"alpha\"");
    assert!(s_or.is_none());
    let many = (0..22)
        .map(|i| format!("word{i}"))
        .collect::<Vec<_>>()
        .join(" ");
    let (m_and, m_or) = build_fts_match_expressions(&many).unwrap();
    assert_eq!(m_and.matches(" AND ").count(), MAX_QUERY_TOKENS - 1);
    assert!(m_or.is_some());

    assert_eq!(normalize_requested_collections(None).unwrap(), None);
    assert_eq!(
        normalize_requested_collections(Some(vec!["  ".into(), "".into()])).unwrap(),
        None
    );
    assert_eq!(
        normalize_requested_collections(Some(vec![
            "Craft".into(),
            "craft".into(),
            "WORLD_REF".into()
        ]))
        .unwrap(),
        Some(vec!["craft".to_string(), "world_ref".to_string()])
    );
    assert!(
        normalize_requested_collections(Some(vec!["blocked".into()]))
            .unwrap_err()
            .contains("REFERENCE_PACK_BLOCKED_COLLECTION")
    );
}

#[test]
fn validation_cache_eviction_and_query_error_paths() {
    let tmp = TempDirGuard::new("val-cache");
    crate::fs_scope::with_test_scope_override(false, None, || {
        assert!(validate_pack_file("   ")
            .err()
            .unwrap()
            .contains("REFERENCE_PACK_INVALID_PATH"));
        assert!(
            validate_pack_file(&tmp.path.join("missing.sqlite").to_string_lossy())
                .err()
                .unwrap()
                .contains("REFERENCE_PACK_NOT_FOUND")
        );
        let dir_pack = tmp.path.join("folder.sqlite");
        std::fs::create_dir_all(&dir_pack).unwrap();
        assert!(validate_pack_file(&dir_pack.to_string_lossy())
            .err()
            .unwrap()
            .contains("REFERENCE_PACK_NOT_A_FILE"));

        #[cfg(unix)]
        {
            let real_pack = tmp.path.join("real_link.sqlite");
            create_pack(&real_pack, false, &[]);
            let sym_pack = tmp.path.join("sym.sqlite");
            std::os::unix::fs::symlink(&real_pack, &sym_pack).unwrap();
            let sym_err = validate_pack_file(&sym_pack.to_string_lossy())
                .err()
                .unwrap();
            assert!(
                sym_err.contains("REFERENCE_PACK_SYMLINK_DENIED")
                    || sym_err.contains("FS_SCOPE_DENIED"),
                "{sym_err}"
            );
        }

        assert!(open_readonly_pack(&tmp.path.join("nope.sqlite"))
            .err()
            .unwrap()
            .contains("REFERENCE_PACK_OPEN_FAILED"));
        let corrupt = tmp.path.join("corrupt.sqlite");
        std::fs::write(&corrupt, b"not a valid sqlite file at all").unwrap();
        let corrupt_err = open_readonly_pack(&corrupt).err().unwrap();
        assert!(
            corrupt_err.contains("REFERENCE_PACK_PRAGMA_FAILED")
                || corrupt_err.contains("REFERENCE_PACK_SCHEMA_CHECK_FAILED")
        );

        let partial = tmp.path.join("partial.sqlite");
        {
            let c = Connection::open(&partial).unwrap();
            c.execute("CREATE TABLE wiki_pages(id TEXT)", []).unwrap();
        }
        assert!(open_readonly_pack(&partial)
            .err()
            .unwrap()
            .contains("REFERENCE_PACK_INVALID_SCHEMA"));

        let mut packs = Vec::new();
        for i in 0..=MAX_CACHED_CONNS {
            let p = tmp.path.join(format!("lru_{i}.sqlite"));
            create_pack(&p, false, &[]);
            packs.push(p);
        }
        let run_cached = |path: &str, f: fn(&Connection, &PackCacheKey) -> Result<u64, String>| {
            let (key, conn) = acquire_cached_pack(path)?;
            let res = f(&conn, &key);
            release_cached_pack(key, conn);
            res
        };
        for p in &packs {
            let sz = run_cached(p.to_str().unwrap(), |_c, k| Ok(k.size_bytes)).unwrap();
            assert!(sz > 0);
        }
        let hit_sz = run_cached(packs[MAX_CACHED_CONNS].to_str().unwrap(), |_c, k| {
            Ok(k.size_bytes)
        })
        .unwrap();
        assert!(hit_sz > 0);
        let err_res = run_cached(packs[0].to_str().unwrap(), |_c, _k| Err("fail-once".into()));
        assert_eq!(err_res.unwrap_err(), "fail-once");

        let mem = Connection::open_in_memory().unwrap();
        let synthetic = execute_fts_hit_query(
            &mem,
            "SELECT 'id1','craft','Title','slug','craft/id1','concept','published','   ','fallback excerpt', 3.0",
            &[],
        )
        .unwrap();
        assert_eq!(synthetic.len(), 1);
        assert_eq!(synthetic[0].snippet, "fallback excerpt");
        assert!((synthetic[0].score - 0.25).abs() < 1e-9);

        let (fast_rows, fast_cnt) = execute_fast_fts_hit_query(
            &mem,
            "SELECT 'id1','craft','Title','slug','craft/id1','concept','published','sum','exc', -2.0, 7",
            &[],
        )
        .unwrap();
        assert_eq!(fast_rows.len(), 1);
        assert_eq!(fast_cnt, 7);

        assert!(execute_fast_fts_hit_query(&mem, "SELECT FROM broken", &[])
            .unwrap_err()
            .contains("REFERENCE_PACK_PREPARE_FAILED"));
        assert!(execute_fast_fts_hit_query(
            &mem,
            "SELECT '1','c','t','s','w','p','st','sm','ex', -1.0 WHERE 1 = ?1",
            &[],
        )
        .unwrap_err()
        .contains("REFERENCE_PACK_QUERY_FAILED"));
        assert!(execute_fast_fts_hit_query(
            &mem,
            "SELECT 'id1','craft','T','s','w','c','p', X'deadbeef', 'e', -1.0, 1",
            &[]
        )
        .unwrap_err()
        .contains("REFERENCE_PACK_ROW_DECODE_FAILED"));

        assert!(execute_fts_hit_query(&mem, "SELECT FROM broken", &[])
            .unwrap_err()
            .contains("REFERENCE_PACK_PREPARE_FAILED"));
        assert!(execute_fts_hit_query(
            &mem,
            "SELECT 'id1','craft','T','s','w','c','p', X'deadbeef', 'e', -1.0",
            &[]
        )
        .unwrap_err()
        .contains("REFERENCE_PACK_ROW_DECODE_FAILED"));
        assert!(execute_fts_hit_query(
            &mem,
            "SELECT '1','c','t','s','w','p','st','sm','ex', -1.0 WHERE 1 = ?1",
            &[],
        )
        .unwrap_err()
        .contains("REFERENCE_PACK_QUERY_FAILED"));
        mem.execute_batch("CREATE VIRTUAL TABLE t_fts USING fts5(body);")
            .unwrap();
        assert!(execute_fts_hit_query(
            &mem,
            "SELECT '1','c','t','s','w','p','st','sm','ex', -1.0 FROM t_fts WHERE t_fts MATCH ?1",
            &[Value::Text("\"unclosed".into())],
        )
        .unwrap_err()
        .contains("REFERENCE_PACK_ROW_DECODE_FAILED"));

        let no_meta = tmp.path.join("no_meta.sqlite");
        create_pack(
            &no_meta,
            false,
            &[
                (
                    "d1",
                    "craft",
                    "T1",
                    "S1",
                    "AlphaToken BetaToken",
                    "published",
                ),
                ("d2", "craft", "T2", "S2", "AlphaToken only", "published"),
                ("d3", "craft", "T3", "S3", "BetaToken only", "published"),
                ("d4", "blocked", "B", "B", "secret", "published"),
                ("d5", "craft", "Draft", "", "AlphaToken draft", "draft"),
            ],
        );
        let ins = inspect_pack_sync(no_meta.to_str().unwrap()).unwrap();
        assert_eq!(ins.pack_id, "unknown");
        assert_eq!(ins.schema_version, "reference-pack/1.0");
        assert!(ins.built_at.is_none());
        assert!(!ins.collection_counts.contains_key("blocked"));
        assert_eq!(ins.total_pages, 4);

        let fast =
            search_pack_sync(no_meta.to_str().unwrap(), "AlphaToken", None, Some(1), None).unwrap();
        assert_eq!(fast.hits.len(), 1);
        assert_eq!(fast.match_mode, "and");

        let empty_q =
            search_pack_sync(no_meta.to_str().unwrap(), "   \t ", None, None, None).unwrap();
        assert_eq!(empty_q.match_mode, "empty");
        assert!(empty_q.hits.is_empty());
        let punct_q = search_pack_sync(no_meta.to_str().unwrap(), "!!!", None, None, None).unwrap();
        assert_eq!(punct_q.match_mode, "and");
        assert!(punct_q.hits.is_empty());

        let merged = search_pack_sync(
            no_meta.to_str().unwrap(),
            "AlphaToken BetaToken",
            None,
            Some(2),
            Some(false),
        )
        .unwrap();
        assert_eq!(merged.match_mode, "and+or");
        assert_eq!(merged.hits.len(), 2);
        assert_eq!(merged.hits[0].id, "d1");

        let with_draft = search_pack_sync(
            no_meta.to_str().unwrap(),
            "AlphaToken",
            None,
            None,
            Some(true),
        )
        .unwrap();
        let draft_hit = with_draft.hits.iter().find(|h| h.id == "d5").unwrap();
        assert!(draft_hit.snippet.contains("AlphaToken draft"));

        let bad_cols = tmp.path.join("bad_cols.sqlite");
        {
            let c = Connection::open(&bad_cols).unwrap();
            c.execute_batch(
                "CREATE TABLE wiki_pages(id TEXT);
                 CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(body);",
            )
            .unwrap();
        }
        assert!(inspect_pack_sync(bad_cols.to_str().unwrap())
            .unwrap_err()
            .contains("REFERENCE_PACK_COUNT_FAILED"));

        let p_str = no_meta.to_string_lossy().to_string();
        let async_ins =
            tauri::async_runtime::block_on(reference_pack_inspect(p_str.clone())).unwrap();
        assert_eq!(async_ins.total_pages, 4);
        let async_search = tauri::async_runtime::block_on(reference_pack_search(
            p_str,
            "AlphaToken".to_string(),
            Some(vec!["craft".to_string()]),
            Some(5),
            Some(false),
        ))
        .unwrap();
        assert_eq!(async_search.hits.len(), 2);
    });
}

#[tokio::test]
async fn async_commands_reject_when_app_is_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    assert!(reference_pack_inspect("C:/tmp/none.sqlite".into())
        .await
        .is_err());
    assert!(
        reference_pack_search("C:/tmp/none.sqlite".into(), "q".into(), None, None, None)
            .await
            .is_err()
    );
}

#[test]
fn w3b_reference_pack_decode_meta_and_validation_edge_paths() {
    let mem = Connection::open_in_memory().unwrap();
    // BLOB values across columns 0..9 hit every decode_fts_hit_row ? branch
    for bad_col in 0..10 {
        let mut exprs: Vec<&str> = vec![
            "'id1'", "'craft'", "'T'", "'s'", "'w'", "'c'", "'p'", "'sum'", "'exc'", "-1.0",
        ];
        exprs[bad_col] = "X'deadbeef'";
        let sql = format!("SELECT {}", exprs.join(", "));
        let err = execute_fts_hit_query(&mem, &sql, &[]).unwrap_err();
        assert!(err.contains("REFERENCE_PACK_ROW_DECODE_FAILED"), "{err}");
    }

    // Column 10 (raw_candidate_count) type mismatch in execute_fast_fts_hit_query
    let err_cnt = execute_fast_fts_hit_query(
        &mem,
        "SELECT 'id1','craft','T','s','w','c','p','sum','exc', -1.0, 'not-an-int'",
        &[],
    )
    .unwrap_err();
    assert!(
        err_cnt.contains("REFERENCE_PACK_ROW_DECODE_FAILED"),
        "{err_cnt}"
    );

    // query_fts_rows error on malformed FTS match expression
    let tmp = TempDirGuard::new("w3b-edge");
    let ok_pack = tmp.path.join("ok.sqlite");
    create_pack(
        &ok_pack,
        true,
        &[("d1", "craft", "T1", "S1", "Alpha", "published")],
    );
    let conn = Connection::open(&ok_pack).unwrap();
    assert!(query_fts_rows(&conn, "\"unclosed", None, false, 5).is_err());
    // Inject BLOB pack_meta row and verify inspect_pack_sync skips invalid rows cleanly
    conn.execute(
        "INSERT INTO pack_meta(key, value) VALUES('blob_k', X'deadbeef')",
        [],
    )
    .unwrap();
    drop(conn);

    // BLOB collection row triggers REFERENCE_PACK_COUNT_ROW_FAILED
    let bad_col_pack = tmp.path.join("bad_col_type.sqlite");
    create_pack(&bad_col_pack, false, &[]);
    {
        let c = Connection::open(&bad_col_pack).unwrap();
        c.execute(
            "INSERT INTO wiki_pages (
               id, collection, kb_id, kb_name, slug, title, page_type, status,
               wiki_path, category_path, summary, content, aliases, updated_at
             ) VALUES ('b1', X'deadbeef', 'kb', 'KB', 'b1', 'T', 'concept', 'published', 'x', '[]', '', '', '[]', '')",
            [],
        )
        .unwrap();
    }

    crate::fs_scope::with_test_scope_override(false, None, || {
        let inspected = inspect_pack_sync(ok_pack.to_str().unwrap()).unwrap();
        assert_eq!(inspected.pack_id, "w30-pack");
        assert!(!inspected.collection_counts.is_empty());

        let count_err = inspect_pack_sync(bad_col_pack.to_str().unwrap()).unwrap_err();
        assert!(
            count_err.contains("REFERENCE_PACK_COUNT_ROW_FAILED"),
            "{count_err}"
        );

        // Empty query against invalid path still fails closed in with_cached_pack
        let empty_err = search_pack_sync(
            tmp.path.join("missing.sqlite").to_str().unwrap(),
            "   ",
            None,
            None,
            None,
        )
        .unwrap_err();
        assert!(
            empty_err.contains("REFERENCE_PACK_NOT_FOUND"),
            "{empty_err}"
        );

        // Corrupt schema in search_pack_sync AND path propagates error
        let bad_schema = tmp.path.join("bad_cols_search.sqlite");
        {
            let c = Connection::open(&bad_schema).unwrap();
            c.execute_batch(
                "CREATE TABLE wiki_pages(id TEXT);
                 CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(body);",
            )
            .unwrap();
        }
        assert!(search_pack_sync(bad_schema.to_str().unwrap(), "Alpha", None, None, None).is_err());

        // Poison PACK_CACHE and confirm lock_recover still serves requests
        let _ = std::thread::spawn(|| {
            let _g = PACK_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            panic!("poison PACK_CACHE");
        })
        .join();
        let after_poison = inspect_pack_sync(ok_pack.to_str().unwrap()).unwrap();
        assert_eq!(after_poison.pack_id, "w30-pack");
        PACK_CACHE.clear_poison();

        // Junction ancestor fails assert_safe_fs_path inside validate_pack_file
        #[cfg(windows)]
        {
            let target_dir = tmp.path.join("real_dir");
            std::fs::create_dir_all(&target_dir).unwrap();
            let linked = target_dir.join("p.sqlite");
            create_pack(&linked, false, &[]);
            let junc = tmp.path.join("junc_dir");
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&junc)
                .arg(&target_dir)
                .status()
                .expect("spawn mklink /J");
            if status.success() {
                let res = validate_pack_file(junc.join("p.sqlite").to_str().unwrap());
                assert!(res.is_err());
                let _ = std::fs::remove_dir(&junc);
            }
        }
    });
}

#[test]
fn w3c4_pack_meta_blob_key_corrupt_open_and_unix_symlinks() {
    struct LocalTmp(PathBuf);
    impl Drop for LocalTmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = std::env::temp_dir().join(format!(
        "nb-refpack-w3c4-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let _tmp = LocalTmp(dir.clone());

    crate::fs_scope::with_test_scope_override(false, None, || {
        // 1) BLOB key in pack_meta is skipped without failing inspect_pack_sync.
        let blob_key_pack = dir.join("blob_key.sqlite");
        {
            let c = Connection::open(&blob_key_pack).unwrap();
            c.execute_batch(
                "CREATE TABLE pack_meta(key BLOB, value TEXT);
                 INSERT INTO pack_meta VALUES (X'FF', 'ignored');
                 CREATE TABLE wiki_pages(id TEXT, collection TEXT, title TEXT, body TEXT, is_draft INTEGER);
                 CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(title, body);",
            )
            .unwrap();
        }
        let inspected = inspect_pack_sync(blob_key_pack.to_str().unwrap()).expect("inspect ok");
        assert_eq!(inspected.pack_id, "unknown");

        // 2) Corrupt non-SQLite bytes fail cleanly in open_readonly_pack / verify_pack_schema.
        let corrupt = dir.join("corrupt.sqlite");
        std::fs::write(&corrupt, b"not a sqlite database file").unwrap();
        let err = open_readonly_pack(&corrupt).unwrap_err();
        assert!(
            err.contains("REFERENCE_PACK_OPEN_FAILED")
                || err.contains("REFERENCE_PACK_PRAGMA_FAILED")
                || err.contains("REFERENCE_PACK_SCHEMA_CHECK_FAILED"),
            "got: {err}"
        );

        // 3) Unix symlink file and symlink ancestor directory are rejected.
        #[cfg(unix)]
        {
            let link_file = dir.join("link.sqlite");
            std::os::unix::fs::symlink(&blob_key_pack, &link_file).expect("symlink file");
            let e_file = match validate_pack_file(link_file.to_str().unwrap()) {
                Err(e) => e,
                Ok(_) => panic!("symlink file must be rejected"),
            };
            assert!(
                e_file.contains("REFERENCE_PACK_SYMLINK_DENIED")
                    || e_file.to_ascii_lowercase().contains("symlink")
                    || e_file.contains("符号链接"),
                "got: {e_file}"
            );

            let real_dir = dir.join("real_dir");
            std::fs::create_dir_all(&real_dir).unwrap();
            let inside = real_dir.join("p.sqlite");
            std::fs::copy(&blob_key_pack, &inside).unwrap();
            let sym_dir = dir.join("sym_dir");
            std::os::unix::fs::symlink(&real_dir, &sym_dir).expect("symlink dir");
            let e_dir = match validate_pack_file(sym_dir.join("p.sqlite").to_str().unwrap()) {
                Err(e) => e,
                Ok(_) => panic!("symlink ancestor dir must be rejected"),
            };
            assert!(
                e_dir.to_ascii_lowercase().contains("symlink")
                    || e_dir.contains("符号链接")
                    || e_dir.contains("REFERENCE_PACK_"),
                "got: {e_dir}"
            );
        }
    });
}

#[test]
fn w3c5_reference_pack_count_query_and_schema_error_paths() {
    let tmp = TempDirGuard::new("w3c5-err");
    let bad_view_pack = tmp.path.join("bad_view.sqlite");
    {
        let c = Connection::open(&bad_view_pack).unwrap();
        c.execute_batch(
            "CREATE TABLE pack_meta(key TEXT, value TEXT);
             CREATE TABLE wiki_pages(id TEXT, collection TEXT, kb_id TEXT, kb_name TEXT, slug TEXT, title TEXT, page_type TEXT, status TEXT, wiki_path TEXT, category_path TEXT, summary TEXT, content TEXT, aliases TEXT, updated_at TEXT);
             CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(title, body);",
        )
        .unwrap();
        // Drop wiki_pages and replace with a view calling a nonexistent function to fail query_map (L470-471).
        c.execute_batch(
            "DROP TABLE wiki_pages;
             CREATE VIEW wiki_pages AS SELECT nonexistent_fn(1) AS collection, 1 AS id;",
        )
        .unwrap();
    }

    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = inspect_pack_sync(bad_view_pack.to_str().unwrap());
        assert!(err.is_err());

        let missing = tmp.path.join("does_not_exist.sqlite");
        assert!(validate_pack_file(missing.to_str().unwrap()).is_err());
    });
}
