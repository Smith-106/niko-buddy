// SPDX-License-Identifier: GPL-3.0-only

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use super::{
    execute_native_read, read_safe_contained_file, should_fallback_on_bridge_error,
    supports_native_read_offload, try_execute_native_read, NativeReadOutcome,
};
use crate::mcp_server::protocol::PERMISSION_DENIED;
use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::{
    BridgeEmitter, BridgeOutcome, StateBridgeState, StateQuery, PROJECT_DRIFT_ERROR_PREFIX,
    STATE_BRIDGE_RELOAD_ERROR_PREFIX,
};
use crate::mcp_server::tools::ToolContext;
use crate::mcp_server::trusted_workspaces::{clean_display_path, TrustedWorkspacesStore};

struct TempProjectGuard {
    dir: PathBuf,
}

impl TempProjectGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-native-offload-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp project dir");
        Self { dir }
    }

    fn path(&self) -> &Path {
        &self.dir
    }

    fn path_str(&self) -> String {
        self.dir.to_string_lossy().into_owned()
    }

    fn normalized_canon_str(&self) -> String {
        let canon = fs::canonicalize(&self.dir).expect("canonicalize temp dir");
        clean_display_path(&canon)
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string()
    }

    fn write_rel(&self, rel: &str, content: &str) {
        let mut target = self.dir.clone();
        for seg in rel.split('/') {
            target.push(seg);
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(&target, content).expect("write fixture file");
    }
}

impl Drop for TempProjectGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn trusted_store_for(dir: &Path) -> Arc<TrustedWorkspacesStore> {
    let store = TrustedWorkspacesStore::in_memory();
    store
        .add_root(&dir.to_string_lossy())
        .expect("trust temp project dir");
    Arc::new(store)
}

fn bound_headless_ctx(
    project_path: &str,
    trusted: Option<Arc<TrustedWorkspacesStore>>,
) -> ToolContext {
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, project_path);
    ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
        trusted,
    )
}

fn bound_ctx_with_emitter(
    project_path: &str,
    trusted: Option<Arc<TrustedWorkspacesStore>>,
    responder: impl Fn(Value) -> Result<BridgeOutcome, String> + Send + Sync + 'static,
) -> ToolContext {
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let emit_event: BridgeEmitter = Arc::new(move |_event, payload| {
        let id = payload["id"]
            .as_str()
            .expect("bridge payload id")
            .to_string();
        match responder(payload) {
            Ok(outcome) => {
                assert!(bridge_clone.resolve(&id, outcome));
                Ok(())
            }
            Err(err) => Err(err),
        }
    });
    let mut ctx = bound_headless_ctx(project_path, trusted);
    ctx.bridge = bridge;
    ctx.emit_event = Some(emit_event);
    ctx
}

fn create_file_symlink(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(src, dst)
    }
}

#[test]
fn supports_and_fallback_error_predicates_match_contract() {
    for op in [
        "chapter-list",
        "chapter-read",
        "project-state",
        "outline-read",
    ] {
        assert!(supports_native_read_offload(op), "should offload {op}");
    }
    for op in [
        "project",
        "draft-write",
        "outline-write",
        "settings-get",
        "pipeline-start",
    ] {
        assert!(!supports_native_read_offload(op), "must not offload {op}");
    }

    assert!(should_fallback_on_bridge_error(&format!(
        "{STATE_BRIDGE_RELOAD_ERROR_PREFIX} WebView 正在重载"
    )));
    assert!(should_fallback_on_bridge_error(
        "状态桥不可用：应用句柄未就绪"
    ));
    assert!(should_fallback_on_bridge_error(
        "状态桥超时（15s，op=chapter-list）"
    ));
    assert!(should_fallback_on_bridge_error("request timeout"));

    // 项目漂移与正常业务错误绝不回退
    assert!(!should_fallback_on_bridge_error(&format!(
        "{PROJECT_DRIFT_ERROR_PREFIX}/other/timeout"
    )));
    assert!(!should_fallback_on_bridge_error(
        "会话项目绑定漂移（SESSION_PROJECT_MISMATCH）：timeout"
    ));
    assert!(!should_fallback_on_bridge_error("找不到章节文件：ch-99.md"));
    assert!(!should_fallback_on_bridge_error("network reset"));
    assert!(!should_fallback_on_bridge_error("bridge boom"));
}

#[tokio::test]
async fn try_execute_native_read_passes_unsupported_ops_to_bridge() {
    let proj = TempProjectGuard::new("pass-through");
    let outcome =
        try_execute_native_read(&proj.path_str(), &StateQuery::new("draft-write"), None).await;
    assert!(matches!(outcome, NativeReadOutcome::PassToBridge));
}

#[tokio::test]
async fn chapter_list_sorts_naturally_excludes_drafts_and_falls_back_to_qm() {
    let proj = TempProjectGuard::new("ch-list");
    proj.write_rel("wiki/chapters/ch-10.md", "# Chapter 10\nbody");
    proj.write_rel("wiki/chapters/ch-2.md", "# Chapter 2\nbody");
    proj.write_rel("wiki/chapters/ch-1.md", "# Chapter 1\nbody");
    proj.write_rel("wiki/chapters/第1章.draft.md", "draft");
    proj.write_rel("wiki/chapters/ch-1-去AI味稿.md", "de-ai draft");
    proj.write_rel("wiki/chapters/ch-3.tmp", "tmp");
    proj.write_rel("wiki/chapters/notes.txt", "ignored");
    proj.write_rel("wiki/chapters/.hidden.md", "hidden");

    let trusted = trusted_store_for(proj.path());
    let res = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("chapter-list"),
        Some(trusted),
    )
    .await
    .expect("chapter-list ok");

    let expected_root = proj.normalized_canon_str();
    assert_eq!(res["projectPath"], expected_root);
    assert_eq!(res["total"], 3);
    let chapters = res["chapters"].as_array().expect("chapters array");
    assert_eq!(chapters.len(), 3);
    assert_eq!(chapters[0]["index"], 1);
    assert_eq!(chapters[0]["name"], "ch-1.md");
    assert_eq!(
        chapters[0]["path"],
        format!("{expected_root}/wiki/chapters/ch-1.md")
    );
    assert_eq!(chapters[1]["index"], 2);
    assert_eq!(chapters[1]["name"], "ch-2.md");
    assert_eq!(chapters[2]["index"], 3);
    assert_eq!(chapters[2]["name"], "ch-10.md");

    // QM/chapters fallback when wiki/chapters does not exist
    let qm_proj = TempProjectGuard::new("qm-ch-list");
    qm_proj.write_rel("QM/chapters/第10章.md", "十");
    qm_proj.write_rel("QM/chapters/第2章.md", "二");
    let qm_res = execute_native_read(&qm_proj.path_str(), &StateQuery::new("chapter-list"), None)
        .await
        .expect("qm chapter-list ok");
    assert_eq!(qm_res["total"], 2);
    assert_eq!(qm_res["chapters"][0]["name"], "第2章.md");
    assert_eq!(qm_res["chapters"][1]["name"], "第10章.md");
    assert_eq!(
        qm_res["chapters"][0]["path"],
        format!("{}/QM/chapters/第2章.md", qm_proj.normalized_canon_str())
    );

    // Empty project returns total=0 cleanly
    let empty_proj = TempProjectGuard::new("empty-ch-list");
    let empty_res = execute_native_read(
        &empty_proj.path_str(),
        &StateQuery::new("chapter-list"),
        None,
    )
    .await
    .expect("empty chapter-list ok");
    assert_eq!(empty_res["total"], 0);
    assert_eq!(empty_res["chapters"], json!([]));
}

#[tokio::test]
async fn chapter_read_resolves_selectors_and_slices_lines_with_js_parity() {
    let proj = TempProjectGuard::new("ch-read");
    proj.write_rel(
        "wiki/chapters/ch-001.md",
        "line1\r\nline2\nline3\nline4\nline5",
    );
    proj.write_rel("wiki/chapters/ch-002.md", "alpha\nbeta\ngamma\n");

    let trusted = trusted_store_for(proj.path());

    // By 1-based index with offset & limit -> truncated = true
    let q1 = StateQuery::with_path("chapter-read", "1").with_window(Some(1), Some(2));
    let r1 = execute_native_read(&proj.path_str(), &q1, Some(Arc::clone(&trusted)))
        .await
        .expect("chapter-read by index");
    assert_eq!(r1["projectPath"], proj.normalized_canon_str());
    assert_eq!(r1["name"], "ch-001.md");
    assert_eq!(r1["offset"], 1);
    assert_eq!(r1["limit"], 2);
    assert_eq!(r1["totalLines"], 5);
    assert_eq!(r1["truncated"], true);
    assert_eq!(r1["content"], "line2\nline3");

    // By exact filename, full window -> truncated = false (trailing newline counts like JS split)
    let q2 = StateQuery::with_path("chapter-read", "ch-002.md").with_window(Some(0), Some(10));
    let r2 = execute_native_read(&proj.path_str(), &q2, Some(Arc::clone(&trusted)))
        .await
        .expect("chapter-read by filename");
    assert_eq!(r2["name"], "ch-002.md");
    assert_eq!(r2["totalLines"], 4);
    assert_eq!(r2["truncated"], false);
    assert_eq!(r2["content"], "alpha\nbeta\ngamma\n");

    // By stem fallback
    let q3 = StateQuery::with_path("chapter-read", "ch-002");
    let r3 = execute_native_read(&proj.path_str(), &q3, Some(trusted))
        .await
        .expect("chapter-read by stem");
    assert_eq!(r3["name"], "ch-002.md");

    // Missing selector and out-of-bounds index return clean errors
    assert!(
        execute_native_read(&proj.path_str(), &StateQuery::new("chapter-read"), None)
            .await
            .is_err()
    );
    let err = execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "9"),
        None,
    )
    .await
    .expect_err("out of bounds must fail");
    assert!(err.contains("章节序号越界"), "{err}");
}

#[tokio::test]
async fn project_state_reads_status_json_and_handles_missing_file() {
    let proj = TempProjectGuard::new("proj-state");
    let trusted = trusted_store_for(proj.path());

    // Missing .novel/status.json -> status: null
    let missing = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("project-state"),
        Some(Arc::clone(&trusted)),
    )
    .await
    .expect("missing status ok");
    assert_eq!(missing["projectPath"], proj.normalized_canon_str());
    assert!(missing["status"].is_null());

    // Present .novel/status.json with UTF-8 BOM
    let status_json = concat!(
        "\u{FEFF}",
        r#"{"schema_version":"1","session_id":"novel-20261224-01","status":"idle","active_step_index":2}"#
    );
    proj.write_rel(".novel/status.json", status_json);
    let present = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("project-state"),
        Some(trusted),
    )
    .await
    .expect("present status ok");
    assert_eq!(present["projectPath"], proj.normalized_canon_str());
    assert_eq!(present["status"]["schema_version"], "1");
    assert_eq!(present["status"]["session_id"], "novel-20261224-01");
    assert_eq!(present["status"]["status"], "idle");
    assert_eq!(present["status"]["active_step_index"], 2);
}

#[tokio::test]
async fn outline_read_supports_file_overview_volume_and_chapter_window_modes() {
    let proj = TempProjectGuard::new("outline-read");
    proj.write_rel("wiki/outlines/story-outline.md", "零一二三四五六七八九");
    proj.write_rel("wiki/outlines/arc-1.md", "# 第2章\n核心冲突展开");
    proj.write_rel("wiki/outlines/false-hit.md", "subchapter 3 only");
    proj.write_rel("wiki/outlines/story-outline.bak.md", "backup ignored");

    let trusted = trusted_store_for(proj.path());

    // 1. File mode with UTF-16 offset/limit windowing
    let file_q = StateQuery::new("outline-read").with_params(json!({
        "filename": "story-outline.md",
        "offset": 2,
        "limit": 4
    }));
    let file_res = execute_native_read(&proj.path_str(), &file_q, Some(Arc::clone(&trusted)))
        .await
        .expect("outline-read file mode");
    assert_eq!(file_res["mode"], "file");
    assert_eq!(file_res["modelLoaded"], false);
    assert_eq!(file_res["filename"], "story-outline.md");
    assert_eq!(file_res["content"], "二三四五");
    assert_eq!(file_res["totalChars"], 10);
    assert_eq!(file_res["offset"], 2);
    assert_eq!(file_res["limit"], 4);
    assert_eq!(file_res["hasMore"], true);
    assert_eq!(file_res["meta"]["readOnly"], true);
    let outline_files = file_res["outlineFiles"].as_array().expect("outlineFiles");
    assert_eq!(outline_files.len(), 3, "backup should be excluded");
    assert_eq!(outline_files[0]["name"], "story-outline.md");

    // 2. Overview mode without model -> primaryMarkdown populated
    let overview_res = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read"),
        Some(Arc::clone(&trusted)),
    )
    .await
    .expect("outline-read overview");
    assert_eq!(overview_res["mode"], "overview");
    assert_eq!(overview_res["primaryMarkdown"], "零一二三四五六七八九");

    // 3. With v1 outline-model.json (auto-migrates pov) -> chapter_window & volume & summary
    let v1_model = json!({
        "schemaVersion": 1,
        "updatedAt": "2026-12-24T00:00:00Z",
        "volumes": [
            {
                "number": 1,
                "title": "第一卷",
                "arc": "起势",
                "chapters": [
                    {
                        "id": "v01c001",
                        "volume": 1,
                        "chapter": 1,
                        "title": "开篇",
                        "arc": "序幕",
                        "entities": ["林舟"],
                        "constraints": ["不可暴露底牌"],
                        "foreshadow": { "plant": ["f1"], "payoff": [] },
                        "prose": { "goal": "立住主角人设", "scenes": ["s1"], "emotion": "克制" },
                        "updatedAt": "2026-12-24"
                    },
                    {
                        "id": "v01c002",
                        "volume": 1,
                        "chapter": 2,
                        "title": "转折",
                        "arc": "起势",
                        "entities": ["林舟", "沈青"],
                        "constraints": [],
                        "foreshadow": { "plant": [], "payoff": ["f1"] },
                        "prose": { "goal": "引爆第一次冲突", "scenes": ["s2"], "emotion": "紧张" },
                        "updatedAt": "2026-12-24"
                    }
                ]
            }
        ]
    });
    proj.write_rel(".novel/outline-model.json", &v1_model.to_string());

    let ch_win_q = StateQuery::new("outline-read").with_params(json!({
        "chapterNumber": 2,
        "window": 0,
        "includeSummaryOnly": false
    }));
    let ch_win = execute_native_read(&proj.path_str(), &ch_win_q, Some(Arc::clone(&trusted)))
        .await
        .expect("chapter_window ok");
    assert_eq!(ch_win["mode"], "chapter_window");
    assert_eq!(ch_win["modelLoaded"], true);
    assert_eq!(ch_win["filteredTotal"], 1);
    assert_eq!(ch_win["chapters"][0]["pov"], "");
    assert_eq!(ch_win["directMarkdown"], "# 第2章\n核心冲突展开");

    // Word boundary check: "subchapter 3" must not match chapter 3
    let ch3_q = StateQuery::new("outline-read").with_params(json!({ "chapterNumber": 3 }));
    let ch3 = execute_native_read(&proj.path_str(), &ch3_q, Some(Arc::clone(&trusted)))
        .await
        .expect("chapter 3 ok");
    assert!(ch3["directMarkdown"].is_null());

    let vol_q = StateQuery::new("outline-read").with_params(json!({
        "volume": 1,
        "includeSummaryOnly": true
    }));
    let vol_res = execute_native_read(&proj.path_str(), &vol_q, Some(Arc::clone(&trusted)))
        .await
        .expect("volume summary ok");
    assert_eq!(vol_res["mode"], "volume");
    assert_eq!(vol_res["chapters"][0]["goal"], "立住主角人设");
    assert_eq!(vol_res["chapters"][0]["entityCount"], 1);
    assert_eq!(vol_res["chapters"][0]["foreshadowPlantCount"], 1);
    assert_eq!(vol_res["chapters"][1]["foreshadowPayoffCount"], 1);

    // Parameter conflict & Windows reserved filename rejected
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read")
            .with_params(json!({ "filename": "story-outline.md", "chapterNumber": 1 })),
        Some(Arc::clone(&trusted)),
    )
    .await
    .is_err());
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({ "filename": "CON.md" })),
        Some(trusted),
    )
    .await
    .is_err());
}

#[tokio::test]
async fn security_rejects_untrusted_workspace_traversal_and_symlinks() {
    let proj = TempProjectGuard::new("sec-proj");
    let outside = TempProjectGuard::new("sec-outside");
    proj.write_rel("wiki/chapters/ch-1.md", "ok");
    outside.write_rel("secret.md", "TOP_SECRET");

    // 1. Untrusted workspace rejected when TrustedWorkspacesStore is provided
    let empty_store = Arc::new(TrustedWorkspacesStore::in_memory());
    let untrusted_err = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("chapter-list"),
        Some(empty_store),
    )
    .await
    .expect_err("untrusted workspace must fail");
    assert!(untrusted_err.contains("受信任工作区"), "{untrusted_err}");

    // 2. Fail-closed store rejected
    let locked_store = Arc::new(TrustedWorkspacesStore::in_memory_fail_closed(
        "app_data_dir unavailable",
    ));
    let locked_err = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("chapter-list"),
        Some(locked_store),
    )
    .await
    .expect_err("fail-closed store must reject");
    assert!(locked_err.contains("fail-closed"), "{locked_err}");

    // 3. Traversal in project_path, chapter selector, and outline filename rejected
    let bad_root = format!("{}/../escape", proj.path_str());
    assert!(
        execute_native_read(&bad_root, &StateQuery::new("chapter-list"), None)
            .await
            .is_err()
    );
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "../secret.md"),
        None,
    )
    .await
    .is_err());
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({ "filename": "../secret.md" })),
        None,
    )
    .await
    .is_err());

    // 4. Direct containment guard always rejects paths outside canon_root
    let canon_root = fs::canonicalize(proj.path()).expect("canon root");
    let outside_file = outside.path().join("secret.md");
    assert!(read_safe_contained_file(&canon_root, &outside_file).is_err());

    // 5. Real symlink pointing outside project root rejected (where OS permits symlink creation)
    let sym_chapter = proj.path().join("wiki").join("chapters").join("evil.md");
    match create_file_symlink(&outside_file, &sym_chapter) {
        Ok(()) => {
            // chapter-list never lists symlinks
            let listed =
                execute_native_read(&proj.path_str(), &StateQuery::new("chapter-list"), None)
                    .await
                    .expect("chapter-list skips symlinks");
            assert_eq!(listed["total"], 1);
            assert_eq!(listed["chapters"][0]["name"], "ch-1.md");

            // chapter-read explicitly rejects symlink target
            let sym_err = execute_native_read(
                &proj.path_str(),
                &StateQuery::with_path("chapter-read", "evil.md"),
                None,
            )
            .await
            .expect_err("symlink chapter must be rejected");
            assert!(
                sym_err.contains("符号链接") || sym_err.contains("重解析点"),
                "{sym_err}"
            );
        }
        Err(e) if e.kind() == ErrorKind::PermissionDenied || e.raw_os_error() == Some(1314) => {
            // Unprivileged Windows environment without Developer Mode (os error 1314):
            // containment and parent-traversal invariants are already verified above.
        }
        Err(e) => panic!("unexpected symlink error: {e}"),
    }
}

#[tokio::test]
async fn bridge_query_headless_and_reload_fallback_work_without_bypassing_drift() {
    let proj = TempProjectGuard::new("bridge-e2e");
    let other = TempProjectGuard::new("bridge-other");
    proj.write_rel("wiki/chapters/ch-1.md", "第一章第一行\n第一章第二行");
    proj.write_rel("wiki/outlines/story-outline.md", "# 总纲\n主线内容");
    proj.write_rel(
        ".novel/status.json",
        "{\"schema_version\":\"1\",\"status\":\"idle\"}",
    );
    let trusted = trusted_store_for(proj.path());

    // 1. Headless mode (app: None, emit_event: None): all 4 read ops succeed purely in Rust
    let headless_ctx = bound_headless_ctx(&proj.path_str(), Some(Arc::clone(&trusted)));
    let list_res = headless_ctx
        .bridge_query(StateQuery::new("chapter-list"))
        .await
        .expect("headless chapter-list succeeds");
    assert_eq!(list_res["total"], 1);
    assert_eq!(list_res["chapters"][0]["name"], "ch-1.md");

    let read_res = headless_ctx
        .bridge_query(StateQuery::with_path("chapter-read", "1"))
        .await
        .expect("headless chapter-read succeeds");
    assert_eq!(read_res["content"], "第一章第一行\n第一章第二行");

    let state_res = headless_ctx
        .bridge_query(StateQuery::new("project-state"))
        .await
        .expect("headless project-state succeeds");
    assert_eq!(state_res["status"]["status"], "idle");

    let outline_res = headless_ctx
        .bridge_query(
            StateQuery::new("outline-read").with_params(json!({ "filename": "story-outline.md" })),
        )
        .await
        .expect("headless outline-read succeeds");
    assert_eq!(outline_res["content"], "# 总纲\n主线内容");

    // Non-offloaded op in headless mode still returns original unavailable error
    let write_err = headless_ctx
        .bridge_query(StateQuery::new("draft-write"))
        .await
        .expect_err("non-offloaded op must fail headless");
    assert!(write_err.message.contains("应用句柄未就绪"));

    // 2. Failing mock emitter returning STATE_BRIDGE_WEBVIEW_RELOADED -> falls back to native Rust
    let reload_ctx =
        bound_ctx_with_emitter(&proj.path_str(), Some(Arc::clone(&trusted)), |_payload| {
            Ok(BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("{STATE_BRIDGE_RELOAD_ERROR_PREFIX} reloading")),
            })
        });
    let reload_res = reload_ctx
        .bridge_query(StateQuery::new("chapter-list"))
        .await
        .expect("reload error should fall back to native read");
    assert_eq!(reload_res["total"], 1);
    assert_eq!(reload_res["chapters"][0]["name"], "ch-1.md");

    // 3. PROJECT_DRIFT_ERROR_PREFIX MUST NEVER fall back to native read!
    let other_path = other.path_str();
    let drift_ctx = bound_ctx_with_emitter(
        &proj.path_str(),
        Some(Arc::clone(&trusted)),
        move |_payload| {
            Ok(BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("{PROJECT_DRIFT_ERROR_PREFIX}{other_path}")),
            })
        },
    );
    let drift_err = drift_ctx
        .bridge_query(StateQuery::new("chapter-list"))
        .await
        .expect_err("project drift must NOT fall back");
    assert_eq!(drift_err.code, PERMISSION_DENIED);
    assert!(
        drift_err.message.contains("SESSION_PROJECT_MISMATCH"),
        "{}",
        drift_err.message
    );

    // 4. Legitimate business error MUST NOT fall back
    let biz_ctx = bound_ctx_with_emitter(&proj.path_str(), Some(trusted), |_payload| {
        Ok(BridgeOutcome {
            ok: false,
            value: None,
            error: Some("前端业务拒绝：章节已锁定".to_string()),
        })
    });
    let biz_err = biz_ctx
        .bridge_query(StateQuery::new("chapter-list"))
        .await
        .expect_err("business error must NOT fall back");
    assert!(biz_err.message.contains("前端业务拒绝"));
}

#[tokio::test]
async fn outline_read_sorts_volumes_summary_when_outline_json_is_out_of_order() {
    let proj = TempProjectGuard::new("outline-vol-sort");
    let unsorted_model = json!({
        "schemaVersion": 2,
        "updatedAt": "2026-12-24T00:00:00Z",
        "volumes": [
            {
                "number": 3,
                "title": "第三卷 终局",
                "arc": "决战",
                "chapters": [{ "chapter": 30, "title": "终章", "status": "draft", "pov": "主角", "summary": "终" }]
            },
            {
                "number": 1,
                "title": "第一卷 起势",
                "arc": "开篇",
                "chapters": [{ "chapter": 1, "title": "序幕", "status": "draft", "pov": "主角", "summary": "起" }]
            },
            {
                "number": 2,
                "title": "第二卷 承转",
                "arc": "中盘",
                "chapters": [{ "chapter": 15, "title": "暗涌", "status": "draft", "pov": "主角", "summary": "承" }]
            }
        ]
    });
    proj.write_rel(".novel/outline-model.json", &unsorted_model.to_string());
    let trusted = trusted_store_for(proj.path());

    let overview = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read"),
        Some(trusted),
    )
    .await
    .expect("outline-read overview succeeds");
    assert_eq!(
        overview["modelLoaded"],
        json!(true),
        "outline model must load cleanly: {overview}"
    );
    let vols = overview["volumes"]
        .as_array()
        .expect("volumes array present");
    let vol_nums: Vec<u64> = vols.iter().filter_map(|v| v["number"].as_u64()).collect();
    assert_eq!(
        vol_nums,
        vec![1, 2, 3],
        "volumes_summary must be sorted by volume number"
    );
}
