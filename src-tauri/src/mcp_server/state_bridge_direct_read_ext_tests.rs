// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::state_bridge_direct_read::VerifiedRoot;

fn make_root(dir: &Path) -> VerifiedRoot {
    let canon = fs::canonicalize(dir).expect("canonicalize tempdir");
    VerifiedRoot {
        normalized_path: canon.to_string_lossy().replace('\\', "/"),
        canon_root: canon,
        enforce_fs_scope: false,
    }
}

#[test]
fn validate_kb_relative_path_rejects_traversal_and_unsafe_paths() {
    for bad in [
        "",
        "QM/a\0b.md",
        "/etc/passwd",
        "\\windows\\system32",
        "C:/secret.md",
        "QM/../.novel/status.json",
        "QM/.git/config",
        "notes/outside.md",
    ] {
        assert!(
            validate_kb_relative_path(bad, false).is_err(),
            "expected reject for {bad:?}"
        );
    }
    assert_eq!(
        validate_kb_relative_path("QM\\characters\\lin.md", false).unwrap(),
        "QM/characters/lin.md"
    );
    assert_eq!(validate_kb_relative_path("wiki/", true).unwrap(), "wiki");
    assert!(validate_kb_relative_path("wiki", false).is_err());
    assert_eq!(
        validate_kb_relative_path("purpose.md", false).unwrap(),
        "purpose.md"
    );
}

#[test]
fn direct_draft_outline_and_knowledge_reads_work_on_tempdir() {
    let tmp = tempfile::tempdir().expect("tempdir");
    fs::create_dir_all(tmp.path().join(".qm-drafts")).unwrap();
    fs::write(
        tmp.path().join(".qm-drafts/draft_01.md"),
        "---\ndraft_id: draft_01\nchapter_name: 第1章 雨夜\nstatus: ready\nadoption_gate: passed\ncreated_at: 1000\n---\n\n雨落在屋檐上。",
    )
    .unwrap();
    fs::create_dir_all(tmp.path().join("QM/outlines")).unwrap();
    fs::write(
        tmp.path().join("QM/outlines/vol1.md"),
        "# 第1卷\n第1章：初见与伏笔。",
    )
    .unwrap();
    fs::create_dir_all(tmp.path().join("QM/characters")).unwrap();
    fs::write(tmp.path().join("QM/index.md"), "# 索引\n林舟").unwrap();
    fs::write(tmp.path().join("QM/characters/lin.md"), "林舟是调查员。").unwrap();

    let root = make_root(tmp.path());

    let drafts = direct_draft_list(&root, &StateQuery::new("draft-list")).expect("draft list");
    assert_eq!(drafts["total"], 1);
    assert_eq!(drafts["includeBody"], false);
    assert_eq!(drafts["drafts"][0]["draftId"], "draft_01");
    assert_eq!(drafts["drafts"][0]["needsGateReview"], false);
    assert!(drafts["drafts"][0].get("content").is_none());

    let mut dr_q = StateQuery::new("draft-read");
    dr_q.params = Some(json!({ "draftId": "draft_01" }));
    let draft_doc = direct_draft_read(&root, &dr_q).expect("draft read");
    assert!(draft_doc["content"]
        .as_str()
        .unwrap()
        .contains("雨落在屋檐上"));

    let mut bad_dr_q = StateQuery::new("draft-read");
    bad_dr_q.params = Some(json!({ "draftId": "../evil" }));
    assert!(direct_draft_read(&root, &bad_dr_q).is_err());

    let mut ol_q = StateQuery::new("outline-read");
    ol_q.params = Some(json!({ "chapterNumber": 1 }));
    let outlines = direct_outline_read(&root, &ol_q).expect("outline read");
    assert_eq!(outlines["total"], 1);

    let mut kb_list_q = StateQuery::new("knowledge-list");
    kb_list_q.params = Some(json!({ "pathPrefix": "wiki/characters" }));
    let kb_list = direct_knowledge_list(&root, &kb_list_q).expect("kb list");
    assert_eq!(kb_list["totalFiles"], 1);
    assert!(kb_list["indexSummary"].as_str().unwrap().contains("林舟"));

    // QM/ <-> wiki/ 透明回退验证。
    let mut kb_read_q = StateQuery::new("knowledge-read");
    kb_read_q.params = Some(json!({ "relativePath": "wiki/characters/lin.md" }));
    let kb_doc = direct_knowledge_read(&root, &kb_read_q).expect("kb read fallback");
    assert_eq!(kb_doc["relativePath"], "QM/characters/lin.md");
    assert!(kb_doc["content"].as_str().unwrap().contains("调查员"));
}

#[test]
fn split_frontmatter_handles_bom_crlf_and_ignores_indented_dashes_in_body() {
    let raw = "\u{FEFF}---\r\ndraft_id: d_bom\r\nchapter_name: 第12章\r\nstatus: draft\r\n---\r\n正文第一行\r\n  ---\r\n---not-delimiter\r\n正文尾行";
    let (pairs, body) = split_frontmatter(raw);
    assert_eq!(
        pairs
            .iter()
            .find(|(k, _)| k == "draft_id")
            .map(|(_, v)| v.as_str()),
        Some("d_bom")
    );
    assert_eq!(
        pairs
            .iter()
            .find(|(k, _)| k == "chapter_name")
            .map(|(_, v)| v.as_str()),
        Some("第12章")
    );
    assert!(body.contains("正文第一行"));
    assert!(body.contains("  ---"));
    assert!(body.contains("---not-delimiter"));

    // 未闭合 frontmatter（正文仅含缩进 `  ---`）不误切，整体视作正文
    let unclosed = "---\ndraft_id: d_open\n  ---\n仍不是结束分隔符";
    let (pairs2, body2) = split_frontmatter(unclosed);
    assert!(pairs2.is_empty());
    assert!(body2.contains("仍不是结束分隔符"));
}

#[test]
fn direct_draft_list_supports_filters_pagination_and_include_body_parity() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let drafts_dir = tmp.path().join(".qm-drafts");
    fs::create_dir_all(&drafts_dir).unwrap();
    fs::write(
        drafts_dir.join("d1.md"),
        "\u{FEFF}---\r\ndraft_id: d1\r\nchapter_name: 第十二章 风起\r\nstatus: draft\r\ncreated_at: 3000\r\n---\r\n正文一",
    )
    .unwrap();
    fs::write(
        drafts_dir.join("d2.md"),
        "---\ndraft_id: d2\nchapter_name: 第12章 续写\nstatus: saved\ncreated_at: 2000\n---\n正文二",
    )
    .unwrap();
    fs::write(
        drafts_dir.join("d3.md"),
        "---\ndraft_id: d3\nchapter_name: 第13章 尾声\nstatus: draft\ncreated_at: 1000\n---\n正文三",
    )
    .unwrap();

    let root = make_root(tmp.path());

    // 默认 includeBody=false：不附 content 且 chars=0，无分页字段
    let all = direct_draft_list(&root, &StateQuery::new("draft-list")).expect("default list");
    assert_eq!(all["total"], 3);
    assert_eq!(all["includeBody"], false);
    assert!(all.get("offset").is_none());
    assert!(all.get("hasMore").is_none());
    assert_eq!(all["drafts"][0]["draftId"], "d1");
    assert_eq!(all["drafts"][0]["chars"], 0);
    assert!(all["drafts"][0].get("content").is_none());

    // status + chapterNumber（兼容中文数字“第十二章”）过滤
    let mut filtered_q = StateQuery::new("draft-list");
    filtered_q.params = Some(json!({ "status": "draft", "chapterNumber": 12 }));
    let filtered = direct_draft_list(&root, &filtered_q).expect("filtered list");
    assert_eq!(filtered["total"], 1);
    assert_eq!(filtered["drafts"][0]["draftId"], "d1");

    // 分页 + includeBody=true：仅返回当前页并附真实正文与 chars
    let mut paged_q = StateQuery::new("draft-list");
    paged_q.params = Some(json!({ "offset": 1, "limit": 1, "includeBody": true }));
    let paged = direct_draft_list(&root, &paged_q).expect("paged list");
    assert_eq!(paged["total"], 3);
    assert_eq!(paged["offset"], 1);
    assert_eq!(paged["limit"], 1);
    assert_eq!(paged["hasMore"], true);
    assert_eq!(paged["includeBody"], true);
    assert_eq!(paged["drafts"].as_array().unwrap().len(), 1);
    assert_eq!(paged["drafts"][0]["draftId"], "d2");
    assert_eq!(paged["drafts"][0]["content"], "正文二");
    assert_eq!(paged["drafts"][0]["chars"], 3);

    // 非法参数 fail-closed
    for bad in [
        json!({ "status": "invalid" }),
        json!({ "chapterNumber": 0 }),
        json!({ "limit": 201 }),
        json!({ "offset": -1 }),
        json!({ "includeBody": "yes" }),
    ] {
        let mut q = StateQuery::new("draft-list");
        q.params = Some(bad);
        assert!(direct_draft_list(&root, &q).is_err());
    }
}

// ── 新增覆盖率补测 ────────────────────────────────────────────────────────────

#[test]
fn draft_id_and_yaml_scalar_and_frontmatter_edge_cases() {
    // is_valid_draft_id
    assert!(!is_valid_draft_id(""));
    assert!(is_valid_draft_id(&"a".repeat(MAX_DRAFT_ID_LEN)));
    assert!(!is_valid_draft_id(&"a".repeat(MAX_DRAFT_ID_LEN + 1)));
    assert!(is_valid_draft_id("draft_AZ-09"));
    assert!(!is_valid_draft_id("draft.1"));
    assert!(!is_valid_draft_id("draft/1"));
    assert!(!is_valid_draft_id("草稿1"));

    // unquote_yaml_scalar
    assert_eq!(
        unquote_yaml_scalar(r#" "hello \"world\"" "#),
        "hello \"world\""
    );
    // 非法 JSON 转义回退到切片去引号
    assert_eq!(unquote_yaml_scalar(r#""a\qb""#), r"a\qb");
    assert_eq!(unquote_yaml_scalar(" 'single quoted' "), "single quoted");
    assert_eq!(unquote_yaml_scalar("  plain_val  "), "plain_val");
    assert_eq!(unquote_yaml_scalar("\""), "\"");

    // is_frontmatter_delimiter_line
    assert!(is_frontmatter_delimiter_line("---"));
    assert!(is_frontmatter_delimiter_line("---  \t\r"));
    assert!(!is_frontmatter_delimiter_line("  ---"));
    assert!(!is_frontmatter_delimiter_line("----"));

    // split_frontmatter 单行 / 非 frontmatter / 末尾闭合无换行 / 空键与无冒号行忽略
    let (p_single, b_single) = split_frontmatter("just one line");
    assert!(p_single.is_empty());
    assert_eq!(b_single, "just one line");

    let (p_plain, b_plain) = split_frontmatter("not-delim\nline2");
    assert!(p_plain.is_empty());
    assert_eq!(b_plain, "not-delim\nline2");

    let (p_eof, b_eof) =
        split_frontmatter("---\n: skip_empty_key\nno_colon_line\ndraft_id: x1\n---");
    assert_eq!(p_eof, vec![("draft_id".to_string(), "x1".to_string())]);
    assert_eq!(b_eof, "");
}

#[test]
fn read_frontmatter_pairs_only_handles_empty_no_delim_unclosed_oversize_and_missing() {
    let tmp = tempfile::tempdir().expect("tempdir");

    // 不存在的文件 -> Err
    assert!(read_frontmatter_pairs_only(&tmp.path().join("missing.md")).is_err());

    // 空文件 -> Ok(empty)
    let empty = tmp.path().join("empty.md");
    fs::write(&empty, "").unwrap();
    assert!(read_frontmatter_pairs_only(&empty).unwrap().is_empty());

    // 非 --- 开头 -> Ok(empty)
    let plain = tmp.path().join("plain.md");
    fs::write(&plain, "# 标题\n正文").unwrap();
    assert!(read_frontmatter_pairs_only(&plain).unwrap().is_empty());

    // 未闭合 frontmatter -> Ok(empty)
    let unclosed = tmp.path().join("unclosed.md");
    fs::write(&unclosed, "---\ndraft_id: d1\nno end").unwrap();
    assert!(read_frontmatter_pairs_only(&unclosed).unwrap().is_empty());

    // 超过 MAX_FRONTMATTER_BYTES (64KB) -> Ok(empty)
    let huge = tmp.path().join("huge.md");
    let huge_body = format!(
        "---\npad: {}\n---\nbody",
        "x".repeat(MAX_FRONTMATTER_BYTES + 64)
    );
    fs::write(&huge, huge_body).unwrap();
    assert!(read_frontmatter_pairs_only(&huge).unwrap().is_empty());

    // BOM + CRLF 合法 frontmatter -> Ok(pairs)
    let ok_file = tmp.path().join("ok.md");
    fs::write(
        &ok_file,
        "\u{FEFF}---\r\ndraft_id: ok_1\r\nstatus: saved\r\n---\r\n正文",
    )
    .unwrap();
    let pairs = read_frontmatter_pairs_only(&ok_file).unwrap();
    assert_eq!(pairs.len(), 2);
    assert_eq!(pairs[0], ("draft_id".to_string(), "ok_1".to_string()));
}

#[test]
fn draft_meta_defaults_partial_gate_statuses_and_load_draft_metas_filtering() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = make_root(tmp.path());

    // 1. .qm-drafts 不存在 -> 空列表
    assert!(load_draft_metas(&root).unwrap().is_empty());

    // 2. .qm-drafts 是普通文件而非目录 -> 空列表
    fs::write(tmp.path().join(".qm-drafts"), "not-a-dir").unwrap();
    assert!(load_draft_metas(&root).unwrap().is_empty());
    fs::remove_file(tmp.path().join(".qm-drafts")).unwrap();

    // 3. 混合合法与非法条目 + 排序平局按 id 降序
    let dir = tmp.path().join(".qm-drafts");
    fs::create_dir_all(dir.join("subdir.md")).unwrap();
    fs::write(dir.join(".hidden.md"), "skip").unwrap();
    fs::write(dir.join("notes.txt"), "skip").unwrap();
    fs::write(dir.join("bad name!.md"), "skip").unwrap();
    fs::write(
        dir.join("a_partial.md"),
        "---\ndraft_id: a_partial\nchapter_name: 第5章\npartial: TRUE\nadoption_gate: passed\ncreated_at: 5000\nsource_conversation_id: conv-1\nsource_message_id: msg-2\nparent_draft_id: parent-0\nrevision_round: 3\n---\nbody",
    )
    .unwrap();
    fs::write(
        dir.join("b_default.md"),
        "---\ncreated_at: 5000\n---\nno fields",
    )
    .unwrap();
    fs::write(
        dir.join("c_failed.md"),
        "---\ndraft_id: c_failed\nadoption_gate: failed\ncreated_at: 4000\n---\nfail",
    )
    .unwrap();

    let metas = load_draft_metas(&root).unwrap();
    assert_eq!(metas.len(), 3);
    // created_at=5000 并列，按 id 降序：b_default > a_partial > c_failed
    assert_eq!(metas[0].id, "b_default");
    assert_eq!(metas[1].id, "a_partial");
    assert_eq!(metas[2].id, "c_failed");

    // 验证 summarize_draft_meta 门控状态三分支（unassessed / partial / failed）
    let s_default = summarize_draft_meta(&root, &metas[0]);
    assert_eq!(s_default["gateStatus"], "unassessed");
    assert_eq!(s_default["needsGateReview"], true);
    assert_eq!(s_default["status"], "draft");
    assert_eq!(s_default["chapterName"], "b_default");

    let s_partial = summarize_draft_meta(&root, &metas[1]);
    assert_eq!(s_partial["gateStatus"], "partial");
    assert_eq!(s_partial["needsGateReview"], true);
    assert_eq!(s_partial["sourceConversationId"], "conv-1");
    assert_eq!(s_partial["sourceMessageId"], "msg-2");
    assert_eq!(s_partial["parentDraftId"], "parent-0");
    assert_eq!(s_partial["revisionRound"], 3);

    let s_failed = summarize_draft_meta(&root, &metas[2]);
    assert_eq!(s_failed["gateStatus"], "failed");
    assert_eq!(s_failed["needsGateReview"], true);
}

#[test]
fn draft_list_query_params_and_fallback_pagination_cover_all_statuses_and_errors() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let dir = tmp.path().join(".qm-drafts");
    fs::create_dir_all(&dir).unwrap();
    for (idx, st) in DRAFT_LIST_ALLOWED_STATUSES.iter().enumerate() {
        fs::write(
            dir.join(format!("st_{idx}.md")),
            format!(
                "---\ndraft_id: st_{idx}\nchapter_name: 第{}章\nstatus: {st}\ncreated_at: {}\n---\n正文{idx}",
                idx + 1,
                1000 + idx
            ),
        )
        .unwrap();
    }
    let root = make_root(tmp.path());

    // 全部 5 种合法状态均可过滤命中
    for st in DRAFT_LIST_ALLOWED_STATUSES {
        let mut q = StateQuery::new("draft-list");
        q.params = Some(json!({ "status": st }));
        let res = direct_draft_list(&root, &q).expect("valid status filter");
        assert_eq!(res["total"], 1);
        assert_eq!(res["drafts"][0]["status"], *st);
    }

    // 使用 query.offset / query.limit 回退分支（params 中未提供 offset/limit）
    let mut q_fallback = StateQuery::new("draft-list");
    q_fallback.offset = Some(2);
    q_fallback.limit = Some(2);
    let res = direct_draft_list(&root, &q_fallback).expect("fallback pagination");
    assert_eq!(res["total"], 5);
    assert_eq!(res["offset"], 2);
    assert_eq!(res["limit"], 2);
    assert_eq!(res["hasMore"], true);
    assert_eq!(res["drafts"].as_array().unwrap().len(), 2);

    // offset 超过总数 -> 空列表且 hasMore=false
    let mut q_past = StateQuery::new("draft-list");
    q_past.params = Some(json!({ "offset": 99 }));
    let past = direct_draft_list(&root, &q_past).expect("past offset");
    assert_eq!(past["total"], 5);
    assert_eq!(past["hasMore"], false);
    assert!(past["drafts"].as_array().unwrap().is_empty());

    // 更多非法参数类型校验
    for bad in [
        json!({ "status": 123 }),
        json!({ "chapterNumber": "1" }),
        json!({ "limit": 0 }),
        json!({ "limit": "10" }),
        json!({ "offset": "0" }),
    ] {
        let mut q = StateQuery::new("draft-list");
        q.params = Some(bad);
        assert!(parse_draft_list_query_params(&q).is_err());
    }
}

#[test]
fn direct_draft_read_supports_path_fallback_mismatched_stem_pagination_and_errors() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let dir = tmp.path().join(".qm-drafts");
    fs::create_dir_all(&dir).unwrap();
    // 文件名 stem 为 alias_file，而 frontmatter draft_id 为 real_draft_42（命中回退扫描分支）
    fs::write(
        dir.join("alias_file.md"),
        "---\ndraft_id: real_draft_42\nchapter_name: 第42章\nstatus: draft\ncreated_at: 2000\n---\r\n行1\r\n行2\r\n行3",
    )
    .unwrap();
    // 另一文件直接按 stem 匹配
    fs::write(
        dir.join("direct_id.md"),
        "---\ndraft_id: direct_id\n---\nA\nB",
    )
    .unwrap();

    let root = make_root(tmp.path());

    // 1. 缺少 draftId 与 path -> Err
    assert!(direct_draft_read(&root, &StateQuery::new("draft-read"))
        .unwrap_err()
        .contains("需要 params.draftId"));

    // 2. 通过 query.path 回退定位文件名与 frontmatter draft_id 不一致的草稿
    let mut q_alias = StateQuery::with_path("draft-read", "real_draft_42");
    q_alias.offset = Some(1);
    q_alias.limit = Some(1);
    let alias_res = direct_draft_read(&root, &q_alias).expect("fallback stem scan read");
    assert_eq!(alias_res["draftId"], "real_draft_42");
    assert_eq!(alias_res["content"], "行2");
    assert_eq!(alias_res["totalLines"], 3);
    assert_eq!(alias_res["truncated"], true);

    // 3. offset 超出总行数返回空正文且 truncated=false
    let mut q_direct = StateQuery::new("draft-read");
    q_direct.params = Some(json!({ "draftId": "direct_id", "offset": 50, "limit": 10 }));
    let direct_res = direct_draft_read(&root, &q_direct).expect("direct read past eof");
    assert_eq!(direct_res["content"], "");
    assert_eq!(direct_res["truncated"], false);

    // 4. 不存在的草稿 -> Err("找不到草稿")
    let mut q_missing = StateQuery::new("draft-read");
    q_missing.params = Some(json!({ "draftId": "nonexistent_99" }));
    assert!(direct_draft_read(&root, &q_missing)
        .unwrap_err()
        .contains("找不到草稿"));
}

#[test]
fn direct_outline_read_covers_missing_dir_wiki_fallback_file_mode_errors_and_slicing() {
    // 1. 无大纲目录 -> 返回 total=0，区分 overview 与 file 模式
    let empty_tmp = tempfile::tempdir().expect("tempdir");
    let empty_root = make_root(empty_tmp.path());
    let empty_overview =
        direct_outline_read(&empty_root, &StateQuery::new("outline-read")).expect("empty overview");
    assert_eq!(empty_overview["mode"], "overview");
    assert_eq!(empty_overview["total"], 0);

    let mut empty_file_q = StateQuery::new("outline-read");
    empty_file_q.params = Some(json!({ "filename": "vol-1.md" }));
    let empty_file = direct_outline_read(&empty_root, &empty_file_q).expect("empty file mode");
    assert_eq!(empty_file["mode"], "file");
    assert_eq!(empty_file["total"], 0);

    // 2. wiki/outlines 回退目录 + 文件名校验 + 字符切片限幅
    let tmp = tempfile::tempdir().expect("tempdir");
    let outlines_dir = tmp.path().join("wiki").join("outlines");
    fs::create_dir_all(&outlines_dir).unwrap();
    let long_outline = "甲".repeat(300) + "尾段";
    fs::write(outlines_dir.join("master.md"), &long_outline).unwrap();
    let root = make_root(tmp.path());

    // 非法 filename（路径分隔符、冒号、..、非 .md、控制字符）
    for bad in [
        "sub/a.md",
        "sub\\a.md",
        "C:a.md",
        "../a.md",
        "master.txt",
        "a\nb.md",
    ] {
        let mut q = StateQuery::new("outline-read");
        q.params = Some(json!({ "filename": bad }));
        assert!(
            direct_outline_read(&root, &q)
                .unwrap_err()
                .contains("filename 非法"),
            "expected invalid filename for {bad:?}"
        );
    }

    // 缺失文件报错
    let mut missing_q = StateQuery::new("outline-read");
    missing_q.params = Some(json!({ "filename": "absent.md" }));
    assert!(direct_outline_read(&root, &missing_q)
        .unwrap_err()
        .contains("找不到大纲文件"));

    // limit=50 自动钳制到 MIN_KB_READ_CHARS (200)，offset=10 正常多字节切片
    let mut slice_q = StateQuery::new("outline-read");
    slice_q.params = Some(json!({ "filename": "master.md", "offset": 10, "limit": 50 }));
    let sliced = direct_outline_read(&root, &slice_q).expect("sliced outline");
    assert_eq!(sliced["mode"], "file");
    assert_eq!(sliced["limit"], MIN_KB_READ_CHARS);
    assert_eq!(sliced["totalChars"], 302);
    assert_eq!(sliced["truncated"], true);
    assert_eq!(
        sliced["content"].as_str().unwrap().chars().count(),
        MIN_KB_READ_CHARS
    );
}

#[test]
fn outline_matches_filters_and_collect_matching_outlines_cover_volume_window_bak_and_summary() {
    // 单元测试 outline_matches_filters 各分支
    assert!(outline_matches_filters(
        "第2卷大纲.md",
        "正文",
        Some(2),
        None,
        0
    ));
    assert!(outline_matches_filters(
        "vol-2.md",
        "正文",
        Some(2),
        None,
        0
    ));
    assert!(outline_matches_filters(
        "Volume-2.md",
        "正文",
        Some(2),
        None,
        0
    ));
    assert!(outline_matches_filters(
        "overview.md",
        "包含第2卷内容",
        Some(2),
        None,
        0
    ));
    assert!(!outline_matches_filters(
        "vol-1.md",
        "第1卷",
        Some(2),
        None,
        0
    ));

    assert!(outline_matches_filters(
        "outline.md",
        "涉及chapter-8伏笔",
        None,
        Some(10),
        2
    ));
    assert!(outline_matches_filters(
        "ch09.md",
        "无标题",
        None,
        Some(10),
        1
    ));
    assert!(!outline_matches_filters(
        "ch01.md",
        "第1章",
        None,
        Some(10),
        2
    ));

    // 端到端 direct_outline_read：跳过 .bak.md、includeSummaryOnly、chapter+window、overview 分页
    let tmp = tempfile::tempdir().expect("tempdir");
    let outlines_dir = tmp.path().join("QM").join("outlines");
    fs::create_dir_all(&outlines_dir).unwrap();
    fs::write(outlines_dir.join("old.bak.md"), "第1卷 第5章 备份应忽略").unwrap();
    fs::write(
        outlines_dir.join("v1.md"),
        "第1卷 第4章 ".to_string() + &"叙".repeat(300),
    )
    .unwrap();
    fs::write(outlines_dir.join("v2.md"), "第2卷 第10章 决战").unwrap();
    fs::write(outlines_dir.join("v3.md"), "第3卷 第20章 尾声").unwrap();
    let root = make_root(tmp.path());

    // chapter + window + includeSummaryOnly=true -> content 为 null，summary 截断到 240 字符
    let mut win_q = StateQuery::new("outline-read");
    win_q.params = Some(json!({
        "chapter": 5,
        "window": 1,
        "includeSummaryOnly": true
    }));
    let win_res = direct_outline_read(&root, &win_q).expect("window read");
    assert_eq!(win_res["mode"], "chapter_window");
    assert_eq!(win_res["total"], 1);
    assert!(win_res["outlines"][0]["content"].is_null());
    assert_eq!(
        win_res["outlines"][0]["summary"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        240
    );

    // volume 模式
    let mut vol_q = StateQuery::new("outline-read");
    vol_q.params = Some(json!({ "volume": 2 }));
    let vol_res = direct_outline_read(&root, &vol_q).expect("volume read");
    assert_eq!(vol_res["mode"], "volume");
    assert_eq!(vol_res["total"], 1);
    assert_eq!(vol_res["outlines"][0]["filename"], "v2.md");

    // overview 分页（3 条非 bak 文件，offset=1 limit=1 -> truncated=true）
    let mut page_q = StateQuery::new("outline-read");
    page_q.params = Some(json!({ "offset": 1, "limit": 1 }));
    let page_res = direct_outline_read(&root, &page_q).expect("overview paged");
    assert_eq!(page_res["mode"], "overview");
    assert_eq!(page_res["total"], 3);
    assert_eq!(page_res["truncated"], true);
    assert_eq!(page_res["outlines"].as_array().unwrap().len(), 1);
}

#[test]
fn kb_path_validation_section_inference_and_wiki_primary_knowledge_list_branches() {
    // validate_kb_relative_path 补充边界
    assert!(validate_kb_relative_path("QM//dup.md", false).is_err());
    assert!(validate_kb_relative_path("QM/./a.md", false).is_err());
    assert!(validate_kb_relative_path("QM/.git /x.md", false).is_err());
    assert_eq!(validate_kb_relative_path("QM/", true).unwrap(), "QM");
    assert_eq!(
        validate_kb_relative_path("sources", true).unwrap(),
        "sources"
    );
    assert_eq!(
        validate_kb_relative_path("purpose.md", true).unwrap(),
        "purpose.md"
    );

    // infer_kb_section 全分支
    assert_eq!(infer_kb_section("purpose.md"), "purpose");
    assert_eq!(infer_kb_section("QM/characters/lin.md"), "characters");
    assert_eq!(infer_kb_section("wiki/world/map.md"), "world");
    assert_eq!(infer_kb_section("QM/index.md"), "QM");
    assert_eq!(infer_kb_section("sources/ref.md"), "sources");

    // wiki/ 为主目录（无 QM/）+ sources/ + purpose.md + QM/ 前缀透明映射 + includeIndexSummary=false + limit 截断
    let tmp = tempfile::tempdir().expect("tempdir");
    fs::create_dir_all(tmp.path().join("wiki").join("world")).unwrap();
    fs::create_dir_all(tmp.path().join("sources")).unwrap();
    fs::write(tmp.path().join("wiki").join("index.md"), "# Wiki 总索引").unwrap();
    fs::write(
        tmp.path().join("wiki").join("world").join("city.md"),
        "京城",
    )
    .unwrap();
    fs::write(tmp.path().join("sources").join("history.md"), "史料").unwrap();
    fs::write(tmp.path().join("purpose.md"), "本书宗旨").unwrap();
    let root = make_root(tmp.path());

    // pathPrefix="QM/world" 自动映射到 wiki/world
    let mut mapped_q = StateQuery::new("knowledge-list");
    mapped_q.params = Some(json!({ "pathPrefix": "QM/world" }));
    let mapped = direct_knowledge_list(&root, &mapped_q).expect("mapped QM -> wiki");
    assert_eq!(mapped["totalFiles"], 1);
    assert_eq!(mapped["items"][0]["relativePath"], "wiki/world/city.md");
    assert_eq!(mapped["items"][0]["section"], "world");
    assert!(mapped["indexSummary"]
        .as_str()
        .unwrap()
        .contains("Wiki 总索引"));

    // pathPrefix="QM" 映射到 wiki 根目录
    let mut mapped_root_q = StateQuery::new("knowledge-list");
    mapped_root_q.params = Some(json!({ "pathPrefix": "QM", "includeIndexSummary": false }));
    let mapped_root = direct_knowledge_list(&root, &mapped_root_q).expect("mapped QM root");
    assert_eq!(mapped_root["totalFiles"], 2);
    assert!(mapped_root.get("indexSummary").is_none());

    // 无前缀 + limit=2 触发 truncated=true，涵盖 wiki + sources + purpose.md
    let mut lim_q = StateQuery::new("knowledge-list");
    lim_q.params = Some(json!({ "limit": 2, "includeIndexSummary": false }));
    let lim = direct_knowledge_list(&root, &lim_q).expect("limited list");
    assert_eq!(lim["totalFiles"], 4);
    assert_eq!(lim["returned"], 2);
    assert_eq!(lim["truncated"], true);

    // 非法 pathPrefix 报错
    let mut bad_q = StateQuery::new("knowledge-list");
    bad_q.params = Some(json!({ "pathPrefix": "../secret" }));
    assert!(direct_knowledge_list(&root, &bad_q).is_err());
}

#[test]
fn direct_knowledge_read_covers_path_fallback_reverse_qm_to_wiki_sources_purpose_and_slicing() {
    let tmp = tempfile::tempdir().expect("tempdir");
    fs::create_dir_all(tmp.path().join("wiki").join("world")).unwrap();
    fs::create_dir_all(tmp.path().join("sources")).unwrap();
    fs::write(
        tmp.path().join("wiki").join("world").join("realm.md"),
        "界".repeat(260),
    )
    .unwrap();
    fs::write(tmp.path().join("sources").join("doc.md"), "参考资料正文").unwrap();
    fs::write(tmp.path().join("purpose.md"), "核心立意").unwrap();
    let root = make_root(tmp.path());

    // 1. 缺少 relativePath 与 query.path -> Err
    assert!(
        direct_knowledge_read(&root, &StateQuery::new("knowledge-read"))
            .unwrap_err()
            .contains("缺少 relativePath")
    );

    // 2. QM/ -> wiki/ 反向回退 + query.path 回退 + maxChars 钳制与分页
    let mut rev_q = StateQuery::with_path("knowledge-read", "QM/world/realm.md");
    rev_q.params = Some(json!({ "maxChars": 50 }));
    rev_q.offset = Some(20);
    let rev = direct_knowledge_read(&root, &rev_q).expect("QM -> wiki fallback");
    assert_eq!(rev["relativePath"], "wiki/world/realm.md");
    assert_eq!(rev["totalChars"], 260);
    assert_eq!(rev["offset"], 20);
    assert_eq!(rev["returnedChars"], MIN_KB_READ_CHARS);
    assert_eq!(rev["truncated"], true);
    assert_eq!(rev["hasMore"], true);

    // 3. sources/ 与 purpose.md 直读
    let src = direct_knowledge_read(
        &root,
        &StateQuery::with_path("knowledge-read", "sources/doc.md"),
    )
    .expect("sources read");
    assert_eq!(src["content"], "参考资料正文");
    assert_eq!(src["hasMore"], false);

    let purp = direct_knowledge_read(
        &root,
        &StateQuery::with_path("knowledge-read", "purpose.md"),
    )
    .expect("purpose read");
    assert_eq!(purp["content"], "核心立意");

    // 4. 缺失文件 -> Err("找不到知识库文件")
    assert!(direct_knowledge_read(
        &root,
        &StateQuery::with_path("knowledge-read", "QM/world/missing.md"),
    )
    .unwrap_err()
    .contains("找不到知识库文件"));
}
