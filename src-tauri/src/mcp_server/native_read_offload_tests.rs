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
    assert!(should_fallback_on_bridge_error(&format!(
        "{} 状态桥不可用：应用句柄未就绪",
        crate::mcp_server::state_bridge::STATE_BRIDGE_UNAVAILABLE_PREFIX
    )));
    assert!(should_fallback_on_bridge_error(&format!(
        "{} 状态桥超时（15s，op=chapter-list）",
        crate::mcp_server::state_bridge::STATE_BRIDGE_TIMEOUT_PREFIX
    )));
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

#[tokio::test]
async fn native_read_offload_covers_all_validation_chinese_frontmatter_and_model_error_branches() {
    use super::{
        chapter_order_key, compare_natural_ci, execute_native_read_blocking, fallback_ctx,
        includes_chapter_marker, number_to_chinese_chapter, parse_outline_read_params,
        read_frontmatter_chapter_number, validate_outline_filename_native, OutlineFileEntry,
    };
    use crate::mcp_server::native_outline_diagnostics::classify_outline_files;
    use crate::mcp_server::registry::ToolError;

    let proj = TempProjectGuard::new("full-branches");

    // 1. Direct helper predicates & natural sort / Chinese chapter markers / frontmatter
    assert_eq!(chapter_order_key("no-digits.md"), u128::MAX);
    assert_eq!(
        compare_natural_ci("ch01.md", "ch001.md"),
        std::cmp::Ordering::Greater
    );
    assert_eq!(
        compare_natural_ci("ch01.md", "ch01.md"),
        std::cmp::Ordering::Equal
    );
    assert_eq!(
        compare_natural_ci("ch2.md", "ch10.md"),
        std::cmp::Ordering::Less
    );
    assert_eq!(
        compare_natural_ci("Alpha.md", "alpha.md"),
        std::cmp::Ordering::Less
    );
    assert_eq!(compare_natural_ci("a1", "a1b"), std::cmp::Ordering::Less);

    assert_eq!(number_to_chinese_chapter(0), "零");
    assert_eq!(number_to_chinese_chapter(10), "十");
    assert_eq!(number_to_chinese_chapter(15), "十五");
    assert_eq!(number_to_chinese_chapter(20), "二十");
    assert_eq!(number_to_chinese_chapter(37), "三十七");
    assert_eq!(number_to_chinese_chapter(200), "二百");
    assert_eq!(number_to_chinese_chapter(105), "一百零五");
    assert_eq!(number_to_chinese_chapter(123), "一百二十三");
    assert_eq!(number_to_chinese_chapter(1200), "1200");

    assert_eq!(
        read_frontmatter_chapter_number(
            "\u{FEFF}---\ntitle: test\nchapter_number: \"12\"\n---\nbody"
        ),
        Some(12)
    );
    assert_eq!(
        read_frontmatter_chapter_number("---\nchapter_number: 0\n---\n"),
        None
    );
    assert_eq!(read_frontmatter_chapter_number("no frontmatter"), None);

    assert!(includes_chapter_marker("第十二章 破局", 12));
    assert!(includes_chapter_marker("See Chapter 12: Finale", 12));
    assert!(!includes_chapter_marker("Chapter 120", 12));

    // Backup-only outline selection fallback
    let only_backups = classify_outline_files(
        vec![OutlineFileEntry {
            name: "outline.backup.md".to_string(),
            display_path: "p/outline.backup.md".to_string(),
            disk_path: proj.path().join("outline.backup.md"),
        }],
        |e: &OutlineFileEntry| (e.name.as_str(), e.display_path.as_str()),
    );
    assert_eq!(only_backups.selected().len(), 1);
    assert!(only_backups.used_archived_fallback);

    // 2. validate_outline_filename_native & parse_outline_read_params errors
    for bad_name in [
        "",
        " a.md",
        &format!("{}.md", "a".repeat(130)),
        "a:b.md",
        "a.txt",
        ".hidden.md",
        ".md",
        "trailing..md",
        "NUL.md",
    ] {
        assert!(
            validate_outline_filename_native(bad_name).is_err(),
            "{bad_name}"
        );
    }
    assert!(parse_outline_read_params(Some(&json!(123))).is_err());
    assert!(parse_outline_read_params(Some(&json!({ "unknown": 1 }))).is_err());
    assert!(parse_outline_read_params(Some(&json!({ "filename": 123 }))).is_err());
    assert!(parse_outline_read_params(Some(&json!({ "chapterNumber": 0 }))).is_err());
    assert!(parse_outline_read_params(Some(&json!({ "includeSummaryOnly": "yes" }))).is_err());
    assert!(parse_outline_read_params(Some(&json!({ "window": 1 }))).is_err());

    // 3. Unsupported op in execute_native_read_blocking & fallback_ctx short-circuits
    assert!(
        execute_native_read_blocking(&proj.path_str(), &StateQuery::new("bogus"), None).is_err()
    );
    let unbound_ctx = ToolContext::for_test();
    assert!(fallback_ctx(
        &unbound_ctx,
        &StateQuery::new("chapter-list"),
        ToolError::invalid_params("bad"),
        true
    )
    .await
    .is_err());
    assert!(fallback_ctx(
        &unbound_ctx,
        &StateQuery::new("chapter-list"),
        ToolError::internal(format!(
            "{} unavailable",
            crate::mcp_server::state_bridge::STATE_BRIDGE_UNAVAILABLE_PREFIX
        )),
        true
    )
    .await
    .is_err());

    // 4. chapter-read error paths: empty dir, empty/control selector, huge numeric index, missing file, non-UTF8, dir-as-file
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "   "),
        None
    )
    .await
    .is_err());
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "ch\n1.md"),
        None
    )
    .await
    .is_err());
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "1"),
        None
    )
    .await
    .is_err());
    proj.write_rel("wiki/chapters/ch-1.md", "valid");
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "9999999999999999999999999999999"),
        None
    )
    .await
    .is_err());
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "missing.md"),
        None
    )
    .await
    .is_err());
    fs::write(proj.path().join("wiki/chapters/ch-2.md"), [0xffu8, 0xfe]).unwrap();
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "ch-2.md"),
        None
    )
    .await
    .is_err());

    // 5. project-state error paths: empty file, bad JSON, non-object JSON, dir-as-status.json
    proj.write_rel(".novel/status.json", "   \n");
    let empty_st = execute_native_read(&proj.path_str(), &StateQuery::new("project-state"), None)
        .await
        .expect("empty status.json -> null");
    assert!(empty_st["status"].is_null());
    proj.write_rel(".novel/status.json", "{broken");
    assert!(
        execute_native_read(&proj.path_str(), &StateQuery::new("project-state"), None)
            .await
            .is_err()
    );
    proj.write_rel(".novel/status.json", "[1,2,3]");
    assert!(
        execute_native_read(&proj.path_str(), &StateQuery::new("project-state"), None)
            .await
            .is_err()
    );

    // 6. outline-read file_mode missing dir & missing file, nested subdirs, frontmatter match, empty primary md, model validation errors
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({ "filename": "missing.md" })),
        None
    )
    .await
    .is_err());

    proj.write_rel("wiki/outlines/.hidden.md", "hidden");
    proj.write_rel("wiki/outlines/nested/sub-blank.md", "   ");
    proj.write_rel(
        "wiki/outlines/nested/fm-ch5.md",
        "---\nchapter_number: 5\n---\n第五章大纲正文",
    );
    proj.write_rel("wiki/outlines/nested/chapter-7.md", "普通内容");
    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({ "filename": "nope.md" })),
        None
    )
    .await
    .is_err());

    // Frontmatter match & filename marker match & includeSummaryOnly + volume filter
    let ch5 = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({
            "chapterNumber": 5,
            "volume": 1
        })),
        None,
    )
    .await
    .expect("ch5 frontmatter match");
    assert!(ch5["directMarkdown"]
        .as_str()
        .unwrap_or_default()
        .contains("第五章大纲正文"));

    let ch7 = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({
            "chapterNumber": 7,
            "includeSummaryOnly": true
        })),
        None,
    )
    .await
    .expect("ch7 summary only");
    assert!(ch7["directMarkdown"].is_null());

    // Every outline-model.json validation error path
    let invalid_models = [
        "   ",
        "{not-json",
        "[]",
        r#"{}"#,
        r#"{"schemaVersion":99,"volumes":[]}"#,
        r#"{"schemaVersion":"bad","volumes":[]}"#,
        r#"{"schemaVersion":2,"volumes":"nope"}"#,
        r#"{"schemaVersion":2,"volumes":[123]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":0,"title":"t","arc":"a","chapters":[]}]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":1,"arc":"a","chapters":[]}]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":1,"title":"t","chapters":[]}]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":1,"title":"t","arc":"a","chapters":"bad"}]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":1,"title":"t","arc":"a","chapters":[123]}]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":1,"title":"t","arc":"a","chapters":[{"chapter":0,"title":"t"}]}]}"#,
        r#"{"schemaVersion":2,"volumes":[{"number":1,"title":"t","arc":"a","chapters":[{"chapter":1}]}]}"#,
    ];
    for (idx, payload) in invalid_models.iter().enumerate() {
        proj.write_rel(".novel/outline-model.json", payload);
        let res = execute_native_read(&proj.path_str(), &StateQuery::new("outline-read"), None)
            .await
            .expect("invalid model returns modelLoaded=false");
        assert_eq!(res["modelLoaded"], json!(false), "case {idx}");
        if !payload.trim().is_empty() {
            assert!(res["modelError"].is_string(), "case {idx} needs modelError");
        }
    }

    // verify_existing_contained_dir rejects file-where-dir-expected & read_safe_contained_file rejects dir-where-file-expected
    let bad_dir_proj = TempProjectGuard::new("bad-dir-file");
    bad_dir_proj.write_rel("wiki/chapters", "file-not-dir");
    assert!(execute_native_read(
        &bad_dir_proj.path_str(),
        &StateQuery::new("chapter-list"),
        None
    )
    .await
    .is_err());
    fs::create_dir_all(bad_dir_proj.path().join(".novel/status.json")).unwrap();
    assert!(execute_native_read(
        &bad_dir_proj.path_str(),
        &StateQuery::new("project-state"),
        None
    )
    .await
    .is_err());
}

#[tokio::test]
async fn native_read_offload_covers_tiebreakers_walker_limits_volume_window_and_oversize() {
    use super::{
        compare_natural_ci, slice_utf16_window, validate_and_resolve_project_root, OutlineWalker,
        MAX_NATIVE_READ_FILE_BYTES, MAX_OUTLINE_TREE_DEPTH,
    };

    let proj = TempProjectGuard::new("tiebreak-limits");
    // 1. Same chapter_order_key triggers `.then_with(|| compare_natural_ci(&a.name, &b.name))`
    proj.write_rel("wiki/chapters/ch-1-b.md", "b");
    proj.write_rel("wiki/chapters/ch-1-a.md", "a");
    proj.write_rel("wiki/chapters/prologue.md", "p");
    proj.write_rel("wiki/chapters/epilogue.md", "e");
    let listed = execute_native_read(&proj.path_str(), &StateQuery::new("chapter-list"), None)
        .await
        .expect("chapter-list tiebreak");
    let names: Vec<&str> = listed["chapters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        vec!["ch-1-a.md", "ch-1-b.md", "epilogue.md", "prologue.md"]
    );
    assert_eq!(
        compare_natural_ci("ch001a", "ch01b"),
        std::cmp::Ordering::Less
    );

    // 2. chapter_window_mode with valid outline-model.json AND volume filter (covers closure L1068)
    let model = json!({
        "schemaVersion": 2,
        "volumes": [
            {
                "number": 1,
                "title": "卷一",
                "arc": "起",
                "chapters": [
                    { "chapter": 5, "volume": 1, "title": "五", "pov": "甲" },
                    { "chapter": 6, "volume": 1, "title": "六", "pov": "甲" }
                ]
            },
            {
                "number": 2,
                "title": "卷二",
                "arc": "承",
                "chapters": [
                    { "chapter": 7, "volume": 2, "title": "七", "pov": "乙" }
                ]
            }
        ]
    });
    proj.write_rel(".novel/outline-model.json", &model.to_string());
    // Outline file matching chapter 7 ONLY via display_path filename marker (without includeSummaryOnly)
    proj.write_rel("wiki/outlines/chapter 7 notes.md", "普通内容不含章号");
    // Case-distinct outline names on case-sensitive FS (Linux) hit `.then_with(|| a.1.cmp(&b.1))`
    proj.write_rel("wiki/outlines/Alpha.md", "A");
    #[cfg(unix)]
    proj.write_rel("wiki/outlines/alpha.md", "a");

    let ch_vol_ok = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({
            "chapterNumber": 6,
            "window": 2,
            "volume": 1
        })),
        None,
    )
    .await
    .expect("chapter_window + volume match");
    assert_eq!(ch_vol_ok["filteredTotal"], json!(2));
    assert_eq!(ch_vol_ok["volume"], json!(1));

    let ch7_marker = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({
            "chapterNumber": 7,
            "window": 0,
            "volume": 2,
            "includeSummaryOnly": false
        })),
        None,
    )
    .await
    .expect("chapter 7 filename marker fallback");
    assert_eq!(ch7_marker["directMarkdown"], json!("普通内容不含章号"));

    // Paging hasMore=true in volume mode
    let paged = execute_native_read(
        &proj.path_str(),
        &StateQuery::new("outline-read").with_params(json!({
            "volume": 1,
            "offset": 0,
            "limit": 1
        })),
        None,
    )
    .await
    .expect("paged volume mode");
    assert_eq!(paged["hasMore"], json!(true));

    // 3. Overview mode without model: empty primary markdown + includeSummaryOnly=true
    let empty_ov = TempProjectGuard::new("empty-ov");
    empty_ov.write_rel("wiki/outlines/story-outline.md", "");
    let ov1 = execute_native_read(&empty_ov.path_str(), &StateQuery::new("outline-read"), None)
        .await
        .expect("empty primary markdown ok");
    assert!(ov1["primaryMarkdown"].is_null());
    let ov2 = execute_native_read(
        &empty_ov.path_str(),
        &StateQuery::new("outline-read").with_params(json!({ "includeSummaryOnly": true })),
        None,
    )
    .await
    .expect("summary-only overview ok");
    assert!(ov2["primaryMarkdown"].is_null());

    // 4. OutlineWalker depth & remaining limits + UTF-16 surrogate slicing
    let verified = validate_and_resolve_project_root(&proj.path_str(), None).expect("verified");
    let outlines_dir = verified.canon_root.join("wiki").join("outlines");
    let mut depth_walker = OutlineWalker {
        root: &verified,
        remaining: 10,
        out: Vec::new(),
    };
    depth_walker
        .walk(&outlines_dir, "wiki/outlines", MAX_OUTLINE_TREE_DEPTH)
        .expect("depth limit returns ok");
    assert!(depth_walker.out.is_empty());

    let mut cap_walker = OutlineWalker {
        root: &verified,
        remaining: 1,
        out: Vec::new(),
    };
    cap_walker
        .walk(&outlines_dir, "wiki/outlines", 0)
        .expect("remaining limit stops cleanly");
    assert_eq!(cap_walker.out.len(), 1);

    let (slice, total, start, more) = slice_utf16_window("😀a", 0, 2);
    assert_eq!((slice.as_str(), total, start, more), ("😀", 3, 0, true));
    let (empty_s, total2, start2, more2) = slice_utf16_window("abc", 99, 5);
    assert_eq!((empty_s.as_str(), total2, start2, more2), ("", 3, 3, false));

    // 5. Oversize file check (>16 MiB sparse file)
    let huge_path = verified
        .canon_root
        .join("wiki")
        .join("outlines")
        .join("huge.md");
    let f = fs::File::create(&huge_path).expect("create huge sparse file");
    f.set_len(MAX_NATIVE_READ_FILE_BYTES + 1)
        .expect("set_len sparse");
    drop(f);
    let err_huge = read_safe_contained_file(&verified.canon_root, &huge_path)
        .expect_err("oversize file must fail");
    assert!(err_huge.contains("上限"), "{err_huge}");

    // 6. Empty chapters dir with symlink selector triggers reject_if_selector_is_symlink
    #[cfg(unix)]
    {
        let sym_proj = TempProjectGuard::new("empty-ch-sym");
        fs::create_dir_all(sym_proj.path().join("wiki/chapters")).unwrap();
        let outside = TempProjectGuard::new("empty-ch-out");
        outside.write_rel("x.md", "secret");
        let link = sym_proj.path().join("wiki/chapters/evil.md");
        std::os::unix::fs::symlink(outside.path().join("x.md"), &link).unwrap();
        let err = execute_native_read(
            &sym_proj.path_str(),
            &StateQuery::with_path("chapter-read", "evil.md"),
            None,
        )
        .await
        .expect_err("symlink in empty chapters dir must fail");
        assert!(err.contains("符号链接"), "{err}");
    }
}

#[tokio::test]
async fn native_read_offload_batch5_remaining_region_and_permission_branches() {
    use super::{
        chapter_order_key, fallback_ctx, includes_chapter_marker, parse_outline_chapter,
        parse_outline_read_params, read_chapter_outline_direct_native,
        read_frontmatter_chapter_number, to_outline_chapter_summary,
        validate_and_resolve_project_root, validate_outline_filename_native, LoadedOutlineModel,
        OutlineEnvelopeCtx, OutlineFileEntry, OutlineReadParams, OutlineWalker, MAX_CHAPTER_LIMIT,
    };
    use crate::mcp_server::native_outline_diagnostics::classify_outline_files;
    use crate::mcp_server::registry::ToolError;

    // 1. Additional structured bridge fallback codes & PassToBridge with check_bridge_error=true
    assert!(should_fallback_on_bridge_error(&format!(
        "{} emit failed",
        crate::mcp_server::state_bridge::STATE_BRIDGE_EMIT_FAILED_PREFIX
    )));
    assert!(should_fallback_on_bridge_error(&format!(
        "{} dropped",
        crate::mcp_server::state_bridge::STATE_BRIDGE_DROPPED_PREFIX
    )));

    let proj = TempProjectGuard::new("batch5-offload");
    let bound_ctx = bound_headless_ctx(&proj.path_str(), None);
    let pass_err = fallback_ctx(
        &bound_ctx,
        &StateQuery::new("draft-write"),
        ToolError::internal(format!(
            "{} emit failed",
            crate::mcp_server::state_bridge::STATE_BRIDGE_EMIT_FAILED_PREFIX
        )),
        true,
    )
    .await
    .expect_err("PassToBridge must return original error");
    assert!(pass_err.message.contains("STATE_BRIDGE_EMIT_FAILED:"));

    // 2. chapter_order_key u128 overflow + chapter-read empty path & clamping + dir named sub.md
    assert_eq!(
        chapter_order_key(&format!("ch{}.md", "9".repeat(45))),
        u128::MAX
    );
    proj.write_rel("wiki/chapters/ch-1.md", "l1\nl2\nl3");
    fs::create_dir_all(proj.path().join("wiki/chapters/sub.md")).expect("mkdir sub.md");
    let listed = execute_native_read(&proj.path_str(), &StateQuery::new("chapter-list"), None)
        .await
        .expect("chapter-list skips directory named sub.md");
    assert_eq!(listed["total"], json!(1));

    assert!(execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", ""),
        None
    )
    .await
    .is_err());

    let clamped_low = execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "1").with_window(Some(0), Some(0)),
        None,
    )
    .await
    .expect("limit 0 clamped to 1");
    assert_eq!(clamped_low["limit"], json!(1));
    assert_eq!(clamped_low["content"], json!("l1"));

    let clamped_high = execute_native_read(
        &proj.path_str(),
        &StateQuery::with_path("chapter-read", "1").with_window(Some(999), Some(99_999)),
        None,
    )
    .await
    .expect("limit clamped to MAX and offset beyond EOF");
    assert_eq!(clamped_high["limit"], json!(MAX_CHAPTER_LIMIT));
    assert_eq!(clamped_high["content"], json!(""));
    assert_eq!(clamped_high["truncated"], json!(false));

    // 3. validate_outline_filename_native control chars & parse_outline_read_params edges
    assert!(validate_outline_filename_native("a\x07.md").is_err());
    assert!(validate_outline_filename_native("a/b.md").is_err());
    assert!(validate_outline_filename_native("a\\b.md").is_err());

    let from_null = parse_outline_read_params(Some(&Value::Null)).expect("null params ok");
    assert!(from_null.filename.is_none());
    let explicit_nulls = parse_outline_read_params(Some(&json!({
        "filename": null,
        "chapterNumber": null,
        "window": null,
        "volume": null,
        "includeSummaryOnly": null,
        "offset": null,
        "limit": null
    })))
    .expect("explicit null fields ok");
    assert!(!explicit_nulls.include_summary_only);

    for bad_params in [
        json!({ "filename": "a.md", "volume": 1 }),
        json!({ "filename": "a.md", "window": 1 }),
        json!({ "offset": 20_000_000 }),
        json!({ "limit": 0 }),
        json!({ "limit": 999_999 }),
        json!({ "chapterNumber": 1, "window": 11 }),
        json!({ "volume": 0 }),
        json!({ "volume": 99_999 }),
        json!({ "chapterNumber": "1" }),
    ] {
        assert!(
            parse_outline_read_params(Some(&bad_params)).is_err(),
            "expected err for {bad_params}"
        );
    }

    // 4. classify_outline_files canonical-only and regular-only
    let mk_entry = |name: &str| OutlineFileEntry {
        name: name.to_string(),
        display_path: format!("p/{name}"),
        disk_path: proj.path().join(name),
    };
    assert_eq!(
        classify_outline_files(
            vec![mk_entry("story-outline.md")],
            |e: &OutlineFileEntry| { (e.name.as_str(), e.display_path.as_str()) }
        )
        .selected()
        .len(),
        1
    );
    assert_eq!(
        classify_outline_files(vec![mk_entry("arc-1.md")], |e: &OutlineFileEntry| {
            (e.name.as_str(), e.display_path.as_str())
        })
        .selected()
        .len(),
        1
    );

    // 5. parse_outline_chapter v1 existing string pov vs non-string pov + minimal summary defaults
    let mut ch_with_pov = json!({ "chapter": 1, "title": "t", "pov": "林舟" });
    let (_, parsed_keep) = parse_outline_chapter(&mut ch_with_pov, 1, true).expect("v1 keep pov");
    assert_eq!(parsed_keep["pov"], json!("林舟"));
    let mut ch_num_pov = json!({ "chapter": 2, "title": "t", "pov": 123 });
    let (_, parsed_fix) = parse_outline_chapter(&mut ch_num_pov, 1, true).expect("v1 fix pov");
    assert_eq!(parsed_fix["pov"], json!(""));

    let min_summary = to_outline_chapter_summary(&json!({ "chapter": 1, "title": "t" }));
    assert_eq!(min_summary["id"], json!(""));
    assert_eq!(min_summary["volume"], json!(0));
    assert_eq!(min_summary["goal"], json!(""));
    assert_eq!(min_summary["entityCount"], json!(0));
    assert_eq!(min_summary["foreshadowPlantCount"], json!(0));

    // 6. Frontmatter & chapter marker edge cases
    assert_eq!(
        read_frontmatter_chapter_number("---\nno-colon-line\nchapter_number: '12'\n---\n"),
        Some(12)
    );
    assert_eq!(
        read_frontmatter_chapter_number("---\nchapter_number: abc\n---\n"),
        None
    );
    assert_eq!(
        read_frontmatter_chapter_number("---\nchapter_number: 9"),
        Some(9)
    );
    assert!(includes_chapter_marker("第 12 章", 12));
    assert!(includes_chapter_marker("subchapter 12 and chapter\t12", 12));
    assert!(!includes_chapter_marker("chapter 99", 12));

    // 7. OutlineWalker remaining==0, non-.md file skipped, missing direct outline entry, empty overview
    proj.write_rel("wiki/outlines/notes.txt", "ignored");
    proj.write_rel("wiki/outlines/a.md", "alpha");
    proj.write_rel("wiki/outlines/b.md", "beta");
    let verified = validate_and_resolve_project_root(&proj.path_str(), None).expect("verified");
    let outlines_dir = verified.canon_root.join("wiki").join("outlines");
    let mut zero_walker = OutlineWalker {
        root: &verified,
        remaining: 0,
        out: Vec::new(),
    };
    zero_walker
        .walk(&outlines_dir, "wiki/outlines", 0)
        .expect("remaining=0 returns ok");
    assert!(zero_walker.out.is_empty());

    let mut all_walker = OutlineWalker {
        root: &verified,
        remaining: 10,
        out: Vec::new(),
    };
    all_walker
        .walk(&outlines_dir, "wiki/outlines", 0)
        .expect("walk skips notes.txt");
    assert_eq!(all_walker.out.len(), 2);

    let missing_entry = OutlineFileEntry {
        name: "vanished.md".to_string(),
        display_path: "p/vanished.md".to_string(),
        disk_path: verified.canon_root.join("wiki/outlines/vanished.md"),
    };
    assert_eq!(
        read_chapter_outline_direct_native(&verified, std::slice::from_ref(&missing_entry), 1)
            .expect("missing entry skipped"),
        None
    );

    let empty_model = LoadedOutlineModel::default();
    let env_ctx = OutlineEnvelopeCtx {
        root: &verified,
        model: &empty_model,
        outline_files_json: Vec::new(),
        primary_files_json: Vec::new(),
        archived_files_json: Vec::new(),
        used_archived_fallback: false,
        parse_diagnostics: json!({}),
    };
    let default_opts = OutlineReadParams {
        chapter_number: None,
        window: 0,
        volume: None,
        filename: None,
        include_summary_only: false,
        offset: 0,
        limit: 50,
    };
    let ov_none = env_ctx
        .overview_mode(&[], &default_opts)
        .expect("overview without files");
    assert!(ov_none["primaryMarkdown"].is_null());
    let ov_missing = env_ctx
        .overview_mode(&[missing_entry], &default_opts)
        .expect("overview with vanished primary file");
    assert!(ov_missing["primaryMarkdown"].is_null());

    // 8. Unix-specific ENOTDIR, symlink-in-outlines, and chmod 0o000 read_dir/File::open errors
    #[cfg(unix)]
    {
        use super::{inspect_contained_entry, list_chapters_native};
        use std::os::unix::fs::{symlink, PermissionsExt};

        struct ModeRestore(PathBuf, u32);
        impl Drop for ModeRestore {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
            }
        }

        // ENOTDIR on file/child hits inspect_contained_entry non-NotFound Err
        let not_dir_target = verified
            .canon_root
            .join("wiki/outlines/a.md")
            .join("child.md");
        assert!(
            inspect_contained_entry(&verified.canon_root, &not_dir_target, false, false).is_err()
        );

        // Symlink inside wiki/outlines is skipped cleanly by OutlineWalker (reject_symlink=false)
        let outside = TempProjectGuard::new("batch5-out-sym");
        outside.write_rel("ext.md", "external");
        symlink(
            outside.path().join("ext.md"),
            verified.canon_root.join("wiki/outlines/sym-skip.md"),
        )
        .expect("symlink in outlines");
        let mut sym_walker = OutlineWalker {
            root: &verified,
            remaining: 10,
            out: Vec::new(),
        };
        sym_walker
            .walk(&outlines_dir, "wiki/outlines", 0)
            .expect("walker skips symlink");
        assert_eq!(sym_walker.out.len(), 2);

        // chmod 0o000 file -> read_safe_contained_file File::open Err (non-root probe)
        let locked_file = verified.canon_root.join("wiki/outlines/locked.md");
        fs::write(&locked_file, "secret").expect("write locked.md");
        fs::set_permissions(&locked_file, fs::Permissions::from_mode(0o000)).expect("chmod file");
        let _f_restore = ModeRestore(locked_file.clone(), 0o644);
        if fs::File::open(&locked_file).is_err() {
            assert!(read_safe_contained_file(&verified.canon_root, &locked_file).is_err());
        }

        // chmod 0o000 chapters dir -> list_chapters_native read_dir Err (non-root probe)
        let ch_dir = verified.canon_root.join("wiki/chapters");
        fs::set_permissions(&ch_dir, fs::Permissions::from_mode(0o000)).expect("chmod chapters");
        let _ch_restore = ModeRestore(ch_dir.clone(), 0o755);
        if fs::read_dir(&ch_dir).is_err() {
            assert!(list_chapters_native(&verified).is_err());
        }

        // chmod 0o000 outlines dir -> OutlineWalker::walk read_dir Err (non-root probe)
        fs::set_permissions(&outlines_dir, fs::Permissions::from_mode(0o000))
            .expect("chmod outlines");
        let _ol_restore = ModeRestore(outlines_dir.clone(), 0o755);
        if fs::read_dir(&outlines_dir).is_err() {
            let mut err_walker = OutlineWalker {
                root: &verified,
                remaining: 10,
                out: Vec::new(),
            };
            assert!(err_walker.walk(&outlines_dir, "wiki/outlines", 0).is_err());
        }
    }
}
