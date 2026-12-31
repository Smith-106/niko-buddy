// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::{
    request_with_emitter, BridgeEmitter, StateBridgeState, STATE_BRIDGE_DROPPED_PREFIX,
    STATE_BRIDGE_EMIT_FAILED_PREFIX, STATE_BRIDGE_TIMEOUT_PREFIX, STATE_BRIDGE_UNAVAILABLE_PREFIX,
};
use crate::mcp_server::tools::ToolContext;

struct TempBook(PathBuf);

impl TempBook {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb_direct_read_{tag}_{}_{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(dir.join("QM").join("chapters")).unwrap();
        fs::create_dir_all(dir.join("QM").join("entities")).unwrap();
        fs::create_dir_all(dir.join(".novel").join("snapshots")).unwrap();
        fs::create_dir_all(dir.join(".novel").join("staging").join("snapshots")).unwrap();
        fs::create_dir_all(dir.join(".qm-drafts")).unwrap();
        fs::write(
            dir.join("QM").join("chapters").join("chapter-001.md"),
            "# 第一章\n青铜算盘落子。\n风起云涌。",
        )
        .unwrap();
        fs::write(
            dir.join("QM").join("chapters").join("chapter-002.md"),
            "# 第二章\n白玉律尺。\n暗潮涌动。",
        )
        .unwrap();
        fs::write(
            dir.join("QM").join("entities").join("tea-pot.md"),
            "# 裂纹老陶茶壶\n藏于后院青石之下，内含Ancient Seal。",
        )
        .unwrap();
        fs::write(
            dir.join(".novel").join("status.json"),
            r#"{"schema_version":"1","status":"completed"}"#,
        )
        .unwrap();
        fs::write(dir.join(".novel").join("snapshots").join("ch-1.json"), "{}").unwrap();
        fs::write(
            dir.join(".novel")
                .join("staging")
                .join("snapshots")
                .join("ch-2.json"),
            "{}",
        )
        .unwrap();
        fs::write(dir.join(".qm-drafts").join("draft-ch3.json"), "{}").unwrap();
        Self(dir)
    }

    fn empty(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb_direct_read_empty_{tag}_{}_{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().replace('\\', "/")
    }
}

impl Drop for TempBook {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn direct_read_handles_chapter_read_knowledge_search_and_status_dashboard_without_webview() {
    let book = TempBook::new("basic");
    let root = book.path_str();

    // 1. chapter_read by chapterNumber
    let ch_q = StateQuery::new("chapter_read").with_params(json!({ "chapterNumber": 2 }));
    let ch_val = try_native_direct_read(Some(&root), &ch_q)
        .expect("supported")
        .expect("ok");
    assert_eq!(ch_val["fallback"], "rust_native_direct_read");
    assert_eq!(ch_val["name"], "chapter-002.md");
    assert!(ch_val["content"].as_str().unwrap().contains("白玉律尺"));

    // 2. knowledge_search case-insensitive
    let kb_q = StateQuery::new("knowledge_search")
        .with_params(json!({ "query": "ancient seal", "topK": 5 }));
    let kb_val = try_native_direct_read(Some(&root), &kb_q)
        .expect("supported")
        .expect("ok");
    assert_eq!(kb_val["fallback"], "rust_native_direct_read");
    assert_eq!(kb_val["totalMatches"], 1);
    assert_eq!(kb_val["results"][0]["path"], "QM/entities/tea-pot.md");

    // 3. project_state & steward-ops-read(inspect_status_dashboard); deleted ops_status_dashboard returns None
    for removed in ["ops_status_dashboard", "ops-status-dashboard"] {
        assert!(
            try_native_direct_read(Some(&root), &StateQuery::new(removed)).is_none(),
            "已删除的 {removed} 不得再命中原生直读分支"
        );
    }
    for q in [
        StateQuery::new("project_state"),
        StateQuery::new("steward-ops-read")
            .with_params(json!({ "action": "inspect_status_dashboard" })),
    ] {
        let st_val = try_native_direct_read(Some(&root), &q)
            .expect("supported")
            .expect("ok");
        assert_eq!(st_val["fallback"], "rust_native_direct_read");
        assert_eq!(st_val["degraded"], true);
        assert_eq!(st_val["formalChapterCount"], 2);
        assert_eq!(st_val["snapshotCount"], 1);
        assert_eq!(st_val["stagedSnapshotCount"], 1);
        assert_eq!(st_val["draftCount"], 1);
        assert_eq!(st_val["status"]["status"], "completed");
    }

    // 4. Rejects path traversal
    let bad_q = StateQuery::with_path("chapter_read", "../secret.md");
    assert!(try_native_direct_read(Some(&root), &bad_q)
        .expect("handled")
        .is_err());

    // 5. Unsupported write op returns None
    let write_q = StateQuery::new("draft-write");
    assert!(try_native_direct_read(Some(&root), &write_q).is_none());
}

#[tokio::test]
async fn state_bridge_timeout_automatically_falls_back_to_native_direct_read() {
    let book = TempBook::new("timeout_fallback");
    let root = book.path_str();
    let bridge = StateBridgeState::with_timeout(Duration::from_millis(30));
    // 永不回复的 emitter 模拟 WebView2 休眠/节流超时
    let silent_emitter: BridgeEmitter = Arc::new(|_ev, _payload| Ok(()));

    let q = StateQuery::new("knowledge-search")
        .with_params(json!({ "query": "青铜算盘" }))
        .with_expected_project_path(root.clone());
    let val = request_with_emitter(Arc::clone(&silent_emitter), &bridge, q)
        .await
        .expect("timeout should fall back to native direct read");
    assert_eq!(val["fallback"], "rust_native_direct_read");
    assert_eq!(val["totalMatches"], 1);
    assert_eq!(val["results"][0]["path"], "QM/chapters/chapter-001.md");

    let dash_q = StateQuery::new("steward-ops-read")
        .with_params(json!({ "action": "inspect_status_dashboard" }))
        .with_expected_project_path(root);
    let dash = request_with_emitter(silent_emitter, &bridge, dash_q)
        .await
        .expect("dashboard timeout should fall back to native direct read");
    assert_eq!(dash["fallback"], "rust_native_direct_read");
    assert_eq!(dash["formalChapterCount"], 2);
}

#[test]
fn direct_read_supports_draft_outline_and_knowledge_list_read() {
    let book = TempBook::new("ext_ops");
    let root = book.path_str();
    fs::create_dir_all(book.0.join("QM").join("outlines")).unwrap();
    fs::write(
        book.0.join("QM").join("index.md"),
        "# 知识库总索引\n包含角色与地点。",
    )
    .unwrap();
    fs::write(
        book.0.join("QM").join("outlines").join("vol-2.md"),
        "# 第2卷\n第10章：青铜算盘现世。",
    )
    .unwrap();
    fs::write(
        book.0.join(".qm-drafts").join("draft_ch3_1.md"),
        "---\ndraft_id: draft_ch3_1\nchapter_name: \"第3章 风雨\"\nstatus: draft\ncreated_at: 1700000100000\nrevision_round: 2\n---\n\n第一行正文\n第二行正文\n第三行正文",
    )
    .unwrap();

    // 1. draft-list
    let dl = try_native_direct_read(Some(&root), &StateQuery::new("draft-list"))
        .expect("handled")
        .expect("ok");
    assert_eq!(dl["fallback"], "rust_native_direct_read");
    assert_eq!(dl["total"], 1);
    assert_eq!(dl["drafts"][0]["draftId"], "draft_ch3_1");
    assert_eq!(dl["drafts"][0]["revisionRound"], 2);
    assert!(dl["drafts"][0].get("content").is_none());

    // 2. draft-read with offset/limit + bodySha256
    let dr = try_native_direct_read(
        Some(&root),
        &StateQuery::new("draft-read")
            .with_params(json!({ "draftId": "draft_ch3_1", "offset": 1, "limit": 1 })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(dr["fallback"], "rust_native_direct_read");
    assert_eq!(dr["content"], "第二行正文");
    assert_eq!(dr["totalLines"], 3);
    assert_eq!(dr["truncated"], true);
    assert_eq!(dr["bodySha256"].as_str().unwrap().len(), 64);

    // 3. outline-read with volumeNumber alias + filename mode
    let ol_vol = try_native_direct_read(
        Some(&root),
        &StateQuery::new("outline-read").with_params(json!({ "volumeNumber": 2 })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(ol_vol["total"], 1);
    assert_eq!(ol_vol["outlines"][0]["filename"], "vol-2.md");

    let ol_file = try_native_direct_read(
        Some(&root),
        &StateQuery::new("outline-read").with_params(json!({ "filename": "vol-2.md" })),
    )
    .expect("handled")
    .expect("ok");
    assert!(ol_file["content"]
        .as_str()
        .unwrap()
        .contains("青铜算盘现世"));

    // 4. knowledge-list
    let kl = try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge-list").with_params(json!({})),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(kl["fallback"], "rust_native_direct_read");
    assert!(kl["indexSummary"]
        .as_str()
        .unwrap()
        .contains("知识库总索引"));
    assert!(kl["totalFiles"].as_u64().unwrap() >= 3);

    // 5. knowledge-read with transparent wiki/ -> QM/ fallback
    let kr = try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge-read")
            .with_params(json!({ "relativePath": "wiki/entities/tea-pot.md" })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(kr["relativePath"], "QM/entities/tea-pot.md");
    assert!(kr["content"].as_str().unwrap().contains("裂纹老陶茶壶"));

    // 6. Traversal rejection on new direct-read ops
    assert!(try_native_direct_read(
        Some(&root),
        &StateQuery::new("draft-read").with_params(json!({ "draftId": "../evil" })),
    )
    .expect("handled")
    .is_err());
    assert!(try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge-read")
            .with_params(json!({ "relativePath": "QM/../.novel/status.json" })),
    )
    .expect("handled")
    .is_err());
}

#[test]
fn w2d_chapter_sort_key_handles_chinese_numerals_and_volume_prefixes() {
    assert_eq!(chapter_sort_key("第一章.md").0, 1);
    assert_eq!(chapter_sort_key("第二章.md").0, 2);
    assert_eq!(chapter_sort_key("第三章.md").0, 3);
    assert_eq!(chapter_sort_key("第十章.md").0, 10);
    assert_eq!(chapter_sort_key("第十一章.md").0, 11);
    assert_eq!(chapter_sort_key("第100章.md").0, 100);
    assert_eq!(chapter_sort_key("第一百二十三章.md").0, 123);
    assert_eq!(chapter_sort_key("第一卷 第三章 风起.md").0, 3);
    assert_eq!(chapter_sort_key("卷一_ch001.md").0, 1);
    assert_eq!(chapter_sort_key("序章.md").0, u128::MAX);
    assert_eq!(chapter_sort_key("vol2-ch001.md").0, 1);
    assert_eq!(chapter_sort_key("vol1-ch001.md").0, 1);
    assert_eq!(chapter_sort_key("vol1-chapter_012.md").0, 12);
    assert_eq!(chapter_sort_key("prologue.md").0, u128::MAX);
    assert_eq!(
        chapter_sort_key(&format!("ch{}.md", "9".repeat(45))).0,
        u128::MAX
    );

    let mut names = vec![
        "第100章.md",
        "第十章.md",
        "第三章.md",
        "第一章.md",
        "第二章.md",
        "第一百二十三章.md",
        "第十一章.md",
    ];
    names.sort_by(|a, b| {
        chapter_sort_key(a)
            .0
            .cmp(&chapter_sort_key(b).0)
            .then_with(|| compare_natural_ci(a, b))
    });
    assert_eq!(
        names,
        vec![
            "第一章.md",
            "第二章.md",
            "第三章.md",
            "第十章.md",
            "第十一章.md",
            "第100章.md",
            "第一百二十三章.md",
        ]
    );
}

#[test]
fn w2d_direct_read_scans_volume_subdirs_bounded_and_enforces_trusted_workspaces() {
    let book = TempBook::new("vol_trusted");
    let root = book.path_str();
    // 清空默认平坦章节，改为分卷子目录与纯中文命名
    let chapters_dir = book.0.join("QM").join("chapters");
    fs::remove_dir_all(&chapters_dir).unwrap();
    fs::create_dir_all(chapters_dir.join("vol1")).unwrap();
    fs::create_dir_all(chapters_dir.join("vol2")).unwrap();
    fs::create_dir_all(chapters_dir.join(".hidden")).unwrap();
    fs::create_dir_all(chapters_dir.join("d1/d2/d3/d4")).unwrap();
    fs::write(chapters_dir.join("vol1/第三章.md"), "卷一第三章正文").unwrap();
    fs::write(chapters_dir.join("vol1/第一章.md"), "卷一第一章正文").unwrap();
    fs::write(chapters_dir.join("vol2/vol2-ch002.md"), "卷二第二章正文").unwrap();
    fs::write(chapters_dir.join(".hidden/第九章.md"), "隐藏目录应跳过").unwrap();
    fs::write(
        chapters_dir.join("d1/d2/d3/d4/ch-999.md"),
        "超过深度3应跳过",
    )
    .unwrap();

    // 1) 状态摘要统计分卷目录内的 3 个正式章（排除隐藏目录与深度 > 3）
    let st = try_native_direct_read(Some(&root), &StateQuery::new("project-state"))
        .expect("handled")
        .expect("ok");
    assert_eq!(st["formalChapterCount"], 3);

    // 2) 按章节号直读纯中文与分卷章节（序号 1 -> 第一章，2 -> vol2-ch002，3 -> 第三章）
    let ch1 = try_native_direct_read(
        Some(&root),
        &StateQuery::new("chapter-read").with_params(json!({ "chapterNumber": 1 })),
    )
    .expect("handled")
    .expect("ch1 ok");
    assert_eq!(ch1["name"], "第一章.md");
    assert!(ch1["content"].as_str().unwrap().contains("卷一第一章正文"));

    let ch2 = try_native_direct_read(
        Some(&root),
        &StateQuery::new("chapter-read").with_params(json!({ "chapterNumber": 2 })),
    )
    .expect("handled")
    .expect("ch2 ok");
    assert_eq!(ch2["name"], "vol2-ch002.md");
    assert!(ch2["path"]
        .as_str()
        .unwrap()
        .ends_with("QM/chapters/vol2/vol2-ch002.md"));

    // 3) TrustedWorkspacesStore 白名单强制校验：未登记拒绝、登记后放行
    let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(Vec::new());
    let rejected = try_native_direct_read_with_trusted(
        Some(&root),
        &StateQuery::new("project-state"),
        Some(&store),
    )
    .expect("handled")
    .expect_err("untrusted workspace must be rejected");
    assert!(
        rejected.contains("受信任工作区"),
        "unexpected err: {rejected}"
    );

    store.add_root(&root).expect("trust temp workspace");
    let allowed = try_native_direct_read_with_trusted(
        Some(&root),
        &StateQuery::new("project-state"),
        Some(&store),
    )
    .expect("handled")
    .expect("trusted workspace must succeed");
    assert_eq!(allowed["formalChapterCount"], 3);
}

// ── 新增覆盖率补测 ────────────────────────────────────────────────────────────

#[test]
fn classify_and_supports_native_direct_read_covers_all_supported_and_rejected_ops() {
    for op in [
        "chapter_read",
        "chapter-read",
        "knowledge_search",
        "knowledge-search",
        "draft_list",
        "draft-list",
        "draft_read",
        "draft-read",
        "outline_read",
        "outline-read",
        "knowledge_list",
        "knowledge-list",
        "knowledge_read",
        "knowledge-read",
        "project_state",
        "project-state",
    ] {
        assert!(
            supports_native_direct_read(&StateQuery::new(op)),
            "expected {op} to be supported"
        );
    }

    assert!(supports_native_direct_read(
        &StateQuery::new("steward-ops-read")
            .with_params(json!({ "action": "inspect_status_dashboard" }))
    ));
    assert!(!supports_native_direct_read(&StateQuery::new(
        "steward-ops-read"
    )));
    assert!(!supports_native_direct_read(
        &StateQuery::new("steward-ops-read").with_params(json!({ "action": "other_action" }))
    ));
    assert!(!supports_native_direct_read(&StateQuery::new(
        "chapter-save"
    )));
}

#[test]
fn is_bridge_fallback_error_distinguishes_drift_business_errors_and_transient_faults() {
    // 绝不可降级的漂移与业务错误
    assert!(!is_bridge_fallback_error(&format!(
        "{PROJECT_DRIFT_ERROR_PREFIX}/other"
    )));
    assert!(!is_bridge_fallback_error(
        "SESSION_PROJECT_MISMATCH: bound to A"
    ));
    assert!(!is_bridge_fallback_error("找不到指定章节"));

    // 结构化 BridgeErrorCode 可降级错误
    for prefix in [
        STATE_BRIDGE_RELOAD_ERROR_PREFIX,
        STATE_BRIDGE_UNAVAILABLE_PREFIX,
        STATE_BRIDGE_EMIT_FAILED_PREFIX,
        STATE_BRIDGE_DROPPED_PREFIX,
        STATE_BRIDGE_TIMEOUT_PREFIX,
    ] {
        assert!(
            is_bridge_fallback_error(&format!("{prefix} detail")),
            "expected fallback eligible for {prefix}"
        );
    }
    assert!(is_bridge_fallback_error("Bridge Timeout after 15s"));

    // 遗留中文子串兜底
    for msg in [
        "状态桥不可用：webview 未挂载",
        "状态桥事件发送失败",
        "状态桥请求被丢弃",
        "状态桥超时",
        "操作超时退出",
        "应用句柄未就绪",
    ] {
        assert!(is_bridge_fallback_error(msg), "expected fallback for {msg}");
    }
}

#[test]
fn resolve_candidate_root_prefers_explicit_then_expected_project_path() {
    let q_with_expected = StateQuery::new("project-state")
        .with_expected_project_path("  /expected/book  ".to_string());
    assert_eq!(
        resolve_candidate_root(Some("  /explicit/book  "), &q_with_expected).as_deref(),
        Some("/explicit/book")
    );
    assert_eq!(
        resolve_candidate_root(Some("   "), &q_with_expected).as_deref(),
        Some("/expected/book")
    );
    assert_eq!(
        resolve_candidate_root(None, &q_with_expected).as_deref(),
        Some("/expected/book")
    );
}

#[tokio::test]
async fn fallback_ctx_routes_offload_direct_read_trust_rejection_and_non_fallback_errors() {
    let book = TempBook::new("fallback_ctx");
    let root = book.path_str();
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, &root);

    let trusted_empty = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(
        Vec::new(),
    ));
    let trusted_ok = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(
        Vec::new(),
    ));
    trusted_ok.add_root(&root).unwrap();

    let ctx_ok = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        Some(trusted_ok),
    );
    let ctx_untrusted = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
        Some(trusted_empty),
    );

    // 1. check_bridge_error=true 且非 INTERNAL_ERROR -> 直接透传原错
    let invalid_err = ToolError::invalid_params("bad param");
    let res_invalid = fallback_ctx(
        &ctx_ok,
        &StateQuery::new("knowledge-search").with_params(json!({ "query": "白玉" })),
        invalid_err,
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(res_invalid.code, INVALID_PARAMS);

    // 2. check_bridge_error=true 且为项目漂移错误 -> 拒绝降级透传原错
    let drift_err = ToolError::internal(format!("{PROJECT_DRIFT_ERROR_PREFIX}/other"));
    let res_drift = fallback_ctx(
        &ctx_ok,
        &StateQuery::new("knowledge-search").with_params(json!({ "query": "白玉" })),
        drift_err,
        true,
    )
    .await
    .unwrap_err();
    assert!(res_drift.message.starts_with(PROJECT_DRIFT_ERROR_PREFIX));

    // 3. 不支持的 op -> 透传原错
    let unsup_err = fallback_ctx(
        &ctx_ok,
        &StateQuery::new("draft-write"),
        ToolError::internal("状态桥超时"),
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(unsup_err.code, INTERNAL_ERROR);
    assert!(unsup_err.message.contains("状态桥超时"));

    // 4. native_read_offload 优先命中（project-state）
    let offload_ok = fallback_ctx(
        &ctx_ok,
        &StateQuery::new("project-state"),
        ToolError::internal("状态桥超时"),
        true,
    )
    .await
    .expect("offload should succeed");
    assert!(offload_ok.is_object());

    // 5. offload 未覆盖的 knowledge-search 回落到本模块直读成功
    let direct_ok = fallback_ctx(
        &ctx_ok,
        &StateQuery::new("knowledge-search").with_params(json!({ "query": "青铜算盘" })),
        ToolError::internal("状态桥超时"),
        true,
    )
    .await
    .expect("direct read fallback should succeed");
    assert_eq!(direct_ok["fallback"], "rust_native_direct_read");
    assert_eq!(direct_ok["totalMatches"], 1);

    // 6. 受信任工作区白名单拒绝时，向上返回包含“受信任工作区”的 INTERNAL_ERROR
    let untrusted_err = fallback_ctx(
        &ctx_untrusted,
        &StateQuery::new("knowledge-search").with_params(json!({ "query": "青铜算盘" })),
        ToolError::internal("状态桥超时"),
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(untrusted_err.code, INTERNAL_ERROR);
    assert!(untrusted_err.message.contains("受信任工作区"));

    // 7. 直读返回普通业务错（如缺少 params）时保留原始 bridge 错误
    let orig = fallback_ctx(
        &ctx_ok,
        &StateQuery::new("knowledge-search"),
        ToolError::internal("original-bridge-timeout"),
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(orig.message, "original-bridge-timeout");
}

#[test]
fn inspect_contained_and_read_contained_utf8_enforce_regular_file_size_utf8_and_symlink_guards() {
    let book = TempBook::empty("contained");
    let root = verify_project_root(&book.path_str(), None).expect("verify root");

    // 1. 不存在的文件 -> Ok(None)
    assert!(
        read_contained_utf8(&root, &root.canon_root.join("missing.md"), 1024)
            .unwrap()
            .is_none()
    );

    // 2. 传入目录 -> Err("不是常规文件")
    let sub = root.canon_root.join("subdir");
    fs::create_dir_all(&sub).unwrap();
    assert!(read_contained_utf8(&root, &sub, 1024)
        .unwrap_err()
        .contains("不是常规文件"));

    // 3. 超过 max_bytes 上限 -> Err("超过原生直读上限")
    let big = root.canon_root.join("big.md");
    fs::write(&big, "0123456789abcdef").unwrap();
    assert!(read_contained_utf8(&root, &big, 8)
        .unwrap_err()
        .contains("超过原生直读上限"));

    // 4. 非法 UTF-8 字节 -> Err("不是合法 UTF-8 文本")
    let bin = root.canon_root.join("bad.md");
    fs::write(&bin, [0xFFu8, 0xFE, 0x80]).unwrap();
    assert!(read_contained_utf8(&root, &bin, 1024)
        .unwrap_err()
        .contains("合法 UTF-8"));

    // 5. Unix 下符号链接按 reject_symlink 区分报错或静默跳过
    #[cfg(unix)]
    {
        let target = root.canon_root.join("real.md");
        let link = root.canon_root.join("sym.md");
        fs::write(&target, "ok").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(inspect_contained(&root, &link, true, true)
            .unwrap_err()
            .contains("拒绝符号链接"));
        assert!(inspect_contained(&root, &link, false, false)
            .unwrap()
            .is_none());
    }
}

#[test]
fn numeral_parsing_chapter_markers_and_natural_sort_cover_all_chinese_and_english_variants() {
    // parse_chinese_or_ascii_numeral 全分支
    assert_eq!(parse_chinese_or_ascii_numeral(""), None);
    assert_eq!(parse_chinese_or_ascii_numeral("   "), None);
    assert_eq!(parse_chinese_or_ascii_numeral("abc"), None);
    assert_eq!(parse_chinese_or_ascii_numeral("0042"), Some(42));
    assert_eq!(parse_chinese_or_ascii_numeral("零"), Some(0));
    assert_eq!(parse_chinese_or_ascii_numeral("〇"), Some(0));
    assert_eq!(parse_chinese_or_ascii_numeral("一零八"), Some(108));
    assert_eq!(parse_chinese_or_ascii_numeral("两三"), Some(23));
    assert_eq!(parse_chinese_or_ascii_numeral("兩四"), Some(24));
    assert_eq!(parse_chinese_or_ascii_numeral("十"), Some(10));
    assert_eq!(parse_chinese_or_ascii_numeral("二十"), Some(20));
    assert_eq!(parse_chinese_or_ascii_numeral("一百零五"), Some(105));
    assert_eq!(parse_chinese_or_ascii_numeral("一千零一"), Some(1001));
    assert_eq!(parse_chinese_or_ascii_numeral("万"), Some(10_000));
    assert_eq!(parse_chinese_or_ascii_numeral("两万三千零五"), Some(23_005));
    assert_eq!(parse_chinese_or_ascii_numeral("一萬二"), Some(10_002));
    assert_eq!(parse_chinese_or_ascii_numeral("一二零十"), Some(22));
    assert_eq!(parse_chinese_or_ascii_numeral("十零五"), Some(15));

    // 中文后缀：章/回/节/節/话/話/幕 与无效“第”跳过
    assert_eq!(extract_chapter_number("第.md"), None);
    assert_eq!(extract_chapter_number("第一回 破晓.md"), Some(1));
    assert_eq!(extract_chapter_number("第 二 节.md"), Some(2));
    assert_eq!(extract_chapter_number("第三節.md"), Some(3));
    assert_eq!(extract_chapter_number("第四话.md"), Some(4));
    assert_eq!(extract_chapter_number("第五話.md"), Some(5));
    assert_eq!(extract_chapter_number("第六幕.md"), Some(6));

    // 英文标记与前置字母避让（batch01 不把 ch 当前缀，回退至首个数字段）
    assert_eq!(extract_chapter_number("Chapter-015.md"), Some(15));
    assert_eq!(extract_chapter_number("ch.9.md"), Some(9));
    assert_eq!(extract_chapter_number("ch 7.md"), Some(7));
    assert_eq!(extract_chapter_number("batch01.md"), Some(1));
    assert_eq!(extract_chapter_number("chapter-nodigits.md"), None);
    assert_eq!(extract_chapter_number("007-序幕.md"), Some(7));

    // compare_natural_ci 前导零、大小写、长度与非 ASCII
    assert_eq!(compare_natural_ci("ch01", "ch002"), Ordering::Less);
    assert_eq!(compare_natural_ci("ch10", "ch2"), Ordering::Greater);
    assert_eq!(compare_natural_ci("Alpha", "alpha"), Ordering::Less);
    assert_eq!(compare_natural_ci("ch1", "ch1a"), Ordering::Less);
    assert_eq!(compare_natural_ci("甲2", "甲10"), Ordering::Less);

    // is_non_formal_chapter_name 全分支
    for non_formal in [
        ".hidden.md",
        "readme.txt",
        "draft.md",
        "DRAFT.MD",
        "ch01-draft.md",
        "ch01-去ai味稿.md",
        "ch01.draft.md",
        "ch01.md.tmp",
    ] {
        assert!(
            is_non_formal_chapter_name(non_formal),
            "expected non-formal: {non_formal}"
        );
    }
    assert!(!is_non_formal_chapter_name("chapter-001.md"));
}

#[test]
fn direct_chapter_read_covers_layouts_selectors_non_formal_filters_pagination_and_errors() {
    // 1. 无章节目录时返回明确错误
    let empty_book = TempBook::empty("no_chapters");
    let empty_root = empty_book.path_str();
    let err_empty = try_native_direct_read(
        Some(&empty_root),
        &StateQuery::new("chapter_read").with_params(json!({ "chapterNumber": 1 })),
    )
    .expect("handled")
    .unwrap_err();
    assert!(err_empty.contains("没有正式章节文件"));

    // 2. wiki/chapters 布局 + 过滤非正式章 + 各种选择器与分页
    let wiki_book = TempBook::empty("wiki_layout");
    let wiki_ch = wiki_book.0.join("wiki").join("chapters");
    fs::create_dir_all(&wiki_ch).unwrap();
    fs::write(wiki_ch.join("draft.md"), "ignore").unwrap();
    fs::write(wiki_ch.join("ch01-draft.md"), "ignore").unwrap();
    fs::write(wiki_ch.join("ch01-去ai味稿.md"), "ignore").unwrap();
    fs::write(wiki_ch.join("ch01.draft.md"), "ignore").unwrap();
    fs::write(wiki_ch.join("prologue.md"), "序章一\r\n序章二\r\n序章三").unwrap();
    fs::write(wiki_ch.join("epilogue.md"), "尾声一\n尾声二").unwrap();
    let wiki_root = wiki_book.path_str();

    // 缺少选择器
    assert!(
        try_native_direct_read(Some(&wiki_root), &StateQuery::new("chapter_read"))
            .expect("handled")
            .unwrap_err()
            .contains("缺少章节序号或文件名")
    );
    // 非法选择器（斜杠、反斜杠、控制字符）
    for bad in ["a/b.md", "a\\b.md", "a\nb.md", ".."] {
        assert!(try_native_direct_read(
            Some(&wiki_root),
            &StateQuery::with_path("chapter_read", bad),
        )
        .expect("handled")
        .unwrap_err()
        .contains("非法章节选择器"));
    }

    // 通过 params.path（无 .md 后缀）读取并验证 CRLF 分页
    let mut paged_q = StateQuery::new("chapter_read").with_params(json!({ "path": "prologue" }));
    paged_q.offset = Some(1);
    paged_q.limit = Some(1);
    let paged = try_native_direct_read(Some(&wiki_root), &paged_q)
        .expect("handled")
        .expect("ok");
    assert_eq!(paged["name"], "prologue.md");
    assert_eq!(paged["content"], "序章二");
    assert_eq!(paged["totalLines"], 3);
    assert_eq!(paged["truncated"], true);

    // offset 超过总行数返回空正文且 truncated=false
    let mut past_q =
        StateQuery::new("chapter_read").with_params(json!({ "chapter": "prologue.md" }));
    past_q.offset = Some(99);
    let past = try_native_direct_read(Some(&wiki_root), &past_q)
        .expect("handled")
        .expect("ok");
    assert_eq!(past["content"], "");
    assert_eq!(past["truncated"], false);

    // 无编号章节按序号位置兜底（2 -> epilogue.md，1 -> prologue.md，按字母序 epilogue < prologue）
    let ord1 = try_native_direct_read(
        Some(&wiki_root),
        &StateQuery::new("chapter_read").with_params(json!({ "chapter": 1 })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(ord1["name"], "epilogue.md");

    // 序号越界 & 不存在的文件名
    assert!(try_native_direct_read(
        Some(&wiki_root),
        &StateQuery::new("chapter_read").with_params(json!({ "chapterNumber": 99 })),
    )
    .expect("handled")
    .unwrap_err()
    .contains("章节序号越界"));
    assert!(try_native_direct_read(
        Some(&wiki_root),
        &StateQuery::new("chapter_read").with_params(json!({ "chapterNumber": "nope.md" })),
    )
    .expect("handled")
    .unwrap_err()
    .contains("找不到章节文件"));

    // 3. 根目录 chapters/ 布局
    let flat_book = TempBook::empty("flat_chapters");
    fs::create_dir_all(flat_book.0.join("chapters")).unwrap();
    fs::write(
        flat_book.0.join("chapters").join("ch01.md"),
        "平坦目录第一章",
    )
    .unwrap();
    let flat_res = try_native_direct_read(
        Some(&flat_book.path_str()),
        &StateQuery::new("chapter_read").with_params(json!({ "chapterNumber": 1 })),
    )
    .expect("handled")
    .expect("flat ok");
    assert!(flat_res["path"]
        .as_str()
        .unwrap()
        .ends_with("/chapters/ch01.md"));

    // 4. Unix 下章节目录内的符号链接直接拒绝
    #[cfg(unix)]
    {
        let link = flat_book.0.join("chapters").join("sym.md");
        std::os::unix::fs::symlink(flat_book.0.join("chapters").join("ch01.md"), &link).unwrap();
        assert!(try_native_direct_read(
            Some(&flat_book.path_str()),
            &StateQuery::with_path("chapter_read", "sym.md"),
        )
        .expect("handled")
        .unwrap_err()
        .contains("拒绝符号链接"));
    }
}

#[test]
fn direct_knowledge_search_covers_prefix_top_k_sorting_sources_snippets_and_errors() {
    let book = TempBook::new("kb_search_full");
    let root = book.path_str();
    fs::create_dir_all(book.0.join("sources")).unwrap();
    fs::write(
        book.0.join("sources").join("lore.md"),
        "玄铁剑法 玄铁剑法 玄铁剑法\r\n换行测试",
    )
    .unwrap();
    fs::write(
        book.0.join("QM").join("entities").join("a-sword.md"),
        "前导占位符".repeat(12) + "玄铁剑法",
    )
    .unwrap();
    fs::write(
        book.0.join("QM").join("entities").join("b-sword.md"),
        "玄铁剑法",
    )
    .unwrap();
    // 非法 UTF-8 文件应被安全跳过，不影响其它结果
    fs::write(
        book.0.join("QM").join("entities").join("broken.md"),
        [0xFFu8, 0xFE],
    )
    .unwrap();

    // 缺少 params / 空 query / 非法 pathPrefix
    assert!(
        try_native_direct_read(Some(&root), &StateQuery::new("knowledge_search"))
            .expect("handled")
            .unwrap_err()
            .contains("缺少 params")
    );
    assert!(try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge_search").with_params(json!({ "query": "   " })),
    )
    .expect("handled")
    .unwrap_err()
    .contains("缺少非空"));
    assert!(try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge_search")
            .with_params(json!({ "query": "玄铁", "pathPrefix": "../evil" })),
    )
    .expect("handled")
    .unwrap_err()
    .contains("pathPrefix"));

    // 排序：命中次数降序，同次数按路径升序；limit 别名生效
    let res = try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge_search")
            .with_params(json!({ "query": "玄铁剑法", "limit": 2 })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(res["totalMatches"], 3);
    assert_eq!(res["results"].as_array().unwrap().len(), 2);
    assert_eq!(res["results"][0]["path"], "sources/lore.md");
    assert_eq!(res["results"][0]["matches"], 3);
    assert_eq!(res["results"][1]["path"], "QM/entities/a-sword.md");
    assert_eq!(res["results"][1]["matches"], 1);

    // pathPrefix 精确过滤到目录与单文件
    let filtered = try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge_search")
            .with_params(json!({ "query": "玄铁剑法", "pathPrefix": "QM/entities" })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(filtered["totalMatches"], 2);

    let exact_file = try_native_direct_read(
        Some(&root),
        &StateQuery::new("knowledge_search")
            .with_params(json!({ "query": "玄铁剑法", "pathPrefix": "sources/lore.md" })),
    )
    .expect("handled")
    .expect("ok");
    assert_eq!(exact_file["totalMatches"], 1);

    // extract_snippet 未命中兜底分支
    let fallback_snip = extract_snippet("这是一段示例正文", "不存在的词");
    assert_eq!(fallback_snip, "这是一段示例正文");
}

#[test]
fn direct_status_summary_covers_missing_empty_bom_non_object_corrupt_and_file_counts() {
    let book = TempBook::empty("status_edges");
    let root = book.path_str();

    // 1. 缺失 status.json 且无目录 -> 全 0、status=null、无 statusError
    let s1 = try_native_direct_read(Some(&root), &StateQuery::new("project_state"))
        .expect("handled")
        .expect("ok");
    assert!(s1["status"].is_null());
    assert!(s1.get("statusError").is_none());
    assert_eq!(s1["formalChapterCount"], 0);
    assert_eq!(s1["snapshotCount"], 0);
    assert_eq!(s1["draftCount"], 0);

    // 2. 空白 / 仅 BOM 的 status.json -> status=null、无 statusError
    fs::create_dir_all(book.0.join(".novel")).unwrap();
    fs::write(book.0.join(".novel").join("status.json"), "\u{FEFF}   \n").unwrap();
    let s2 = try_native_direct_read(Some(&root), &StateQuery::new("project_state"))
        .expect("handled")
        .expect("ok");
    assert!(s2["status"].is_null());
    assert!(s2.get("statusError").is_none());

    // 3. BOM + 合法对象 JSON
    fs::write(
        book.0.join(".novel").join("status.json"),
        "\u{FEFF}{\"phase\":\"drafting\"}",
    )
    .unwrap();
    let s3 = try_native_direct_read(Some(&root), &StateQuery::new("project_state"))
        .expect("handled")
        .expect("ok");
    assert_eq!(s3["status"]["phase"], "drafting");
    assert!(s3.get("statusError").is_none());

    // 4. 非对象 JSON（数组） -> statusError
    fs::write(book.0.join(".novel").join("status.json"), "[1,2,3]").unwrap();
    let s4 = try_native_direct_read(Some(&root), &StateQuery::new("project_state"))
        .expect("handled")
        .expect("ok");
    assert!(s4["status"].is_null());
    assert!(s4["statusError"]
        .as_str()
        .unwrap()
        .contains("不是 JSON 对象"));

    // 5. 损坏 JSON -> statusError
    fs::write(book.0.join(".novel").join("status.json"), "{broken").unwrap();
    let s5 = try_native_direct_read(Some(&root), &StateQuery::new("project_state"))
        .expect("handled")
        .expect("ok");
    assert!(s5["status"].is_null());
    assert!(s5["statusError"]
        .as_str()
        .unwrap()
        .contains("解析 status.json 失败"));

    // 6. .novel/snapshots 为普通文件时计数为 0；.qm-drafts 仅统计非隐藏的 .md/.json 文件
    fs::write(book.0.join(".novel").join("snapshots"), "not-a-dir").unwrap();
    fs::create_dir_all(book.0.join(".qm-drafts").join("nested")).unwrap();
    fs::write(book.0.join(".qm-drafts").join(".hidden.md"), "x").unwrap();
    fs::write(book.0.join(".qm-drafts").join("ignore.txt"), "x").unwrap();
    fs::write(book.0.join(".qm-drafts").join("d1.md"), "x").unwrap();
    fs::write(book.0.join(".qm-drafts").join("d2.json"), "{}").unwrap();
    let s6 = try_native_direct_read(Some(&root), &StateQuery::new("project_state"))
        .expect("handled")
        .expect("ok");
    assert_eq!(s6["snapshotCount"], 0);
    assert_eq!(s6["draftCount"], 2);
}

#[test]
fn verify_project_root_rejects_nonexistent_and_file_paths() {
    let book = TempBook::empty("verify_root");
    let missing = book.0.join("missing-dir");
    assert!(verify_project_root(&missing.to_string_lossy(), None).is_err());

    let plain_file = book.0.join("not-a-dir.txt");
    fs::write(&plain_file, "hello").unwrap();
    assert!(verify_project_root(&plain_file.to_string_lossy(), None).is_err());
}
