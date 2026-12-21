// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::registry::McpTool;
use std::sync::atomic::{AtomicU64, Ordering};

struct TempProj(PathBuf);

impl TempProj {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("nb-mcp-dw-{tag}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".novel").join("chapters")).expect("mkdir proj");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempProj {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn direct_write_audit_io_hash_and_parser_cover_edge_branches() {
    let proj = TempProj::new("io");
    // 1) 未写审计前 read_direct_writes 报审计文件不存在
    let err_missing = read_direct_writes(proj.path()).expect_err("missing audit must fail");
    assert!(err_missing.message.contains("审计文件不存在"));

    // 2) file_hash: 缺失返回 None，存在返回 SHA-256，目录返回 Err
    let ch = proj.path().join(".novel").join("chapters").join("c1.md");
    assert_eq!(file_hash(&ch).expect("absent"), None);
    std::fs::write(&ch, "hello chapter").expect("write ch");
    let h1 = file_hash(&ch).expect("present").expect("some hash");
    assert_eq!(h1.len(), 64);
    assert!(file_hash(proj.path()).is_err());

    // 3) normalize_audit_hash
    assert_eq!(normalize_audit_hash("ABSENT"), None);
    assert_eq!(normalize_audit_hash("AbCd"), Some("abcd".to_string()));

    // 4) open_audit_log + append_audit_line 写入多类审计行并由 parse_direct_write_audit_events 解析
    let (mut f, audit_path) = open_audit_log(proj.path()).expect("open audit");
    let rec = DirectWriteAudit {
        ts: "2026-12-17T00:00:00Z".into(),
        source: "external_agent",
        tool: "chapter.write",
        kind: "direct_write",
        path: ".novel/chapters/c1.md",
        before_hash: "absent".into(),
        after_hash: h1.clone(),
        snapshot_ref: Some("snap-1".into()),
    };
    append_audit_line(&mut f, &rec).expect("append audit");
    drop(f);

    let text = format!(
        "\nnot-json\n{{\"kind\":\"settings\"}}\n{}\n{{\"kind\":\"direct_write\",\"snapshot_ref\":\"snap-bad\"}}\n{{\"kind\":\"undo\",\"snapshot_ref\":\"snap-bad-undo\"}}\n",
        std::fs::read_to_string(&audit_path).expect("read audit").trim()
    );
    let (events, committed_dw, committed_undo) = parse_direct_write_audit_events(&text);
    assert_eq!(events.len(), 3);
    assert!(committed_dw.contains("snap-1"));
    assert!(committed_dw.contains("snap-bad"));
    assert!(committed_undo.contains("snap-bad-undo"));

    // 5) UndoLastTool 元数据
    assert_eq!(UndoLastTool.name(), "undo_last");
    assert!(!UndoLastTool.description().is_empty());
    assert_eq!(
        UndoLastTool.required_scope(),
        crate::mcp_server::session::SessionScope::Full
    );
    assert_eq!(UndoLastTool.input_schema()["type"], "object");
}

#[test]
fn read_direct_writes_reconciles_dangling_direct_write_and_undo_intents() {
    let proj = TempProj::new("reconcile");
    let ch_abs = proj.path().join("QM").join("chapters").join("ch-01.md");
    std::fs::create_dir_all(ch_abs.parent().unwrap()).expect("mkdir QM/chapters");
    std::fs::write(&ch_abs, "v1-content").expect("write v1");
    let ch_rel = ch_abs.to_string_lossy().to_string();
    let h_v1 = file_hash(&ch_abs).unwrap().unwrap();
    let h_v2 = crate::mcp_server::writes::sha256_hex(b"v2-content");
    let h_v3 = crate::mcp_server::writes::sha256_hex(b"v3-content");

    // 场景 A：悬挂 direct_write_intent 且磁盘已是 v2（应恢复进可撤销队列），
    // 叠加一条磁盘仍停留在旧值的未落地 intent（应忽略），
    // 叠加一条悬挂 undo_intent 把 v3 退回 v2 且磁盘已为 v2（应从撤销栈摘除 snap-v3）。
    std::fs::write(&ch_abs, "v2-content").expect("write v2");
    let (_, audit_path) = open_audit_log(proj.path()).expect("open audit");
    let lines = [
        json!({
            "ts": "2026-12-17T00:00:01Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write_intent",
            "path": ch_rel,
            "before_hash": h_v1,
            "after_hash": h_v2,
            "snapshot_ref": "snap-v2"
        }),
        json!({
            "ts": "2026-12-17T00:00:02Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write_intent",
            "path": ch_rel,
            "before_hash": h_v2,
            "after_hash": "deadbeef",
            "snapshot_ref": "snap-uncommitted"
        }),
        json!({
            "ts": "2026-12-17T00:00:03Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write",
            "path": ch_rel,
            "before_hash": h_v2,
            "after_hash": h_v3,
            "snapshot_ref": "snap-v3"
        }),
        json!({
            "ts": "2026-12-17T00:00:04Z",
            "source": "external_agent",
            "tool": "undo_last",
            "kind": "undo_intent",
            "path": ch_rel,
            "before_hash": h_v3,
            "after_hash": h_v2,
            "snapshot_ref": "snap-v3"
        }),
    ]
    .iter()
    .map(|v| serde_json::to_string(v).unwrap())
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(&audit_path, format!("{lines}\n")).expect("write audit log");

    let pending = read_direct_writes(proj.path()).expect("reconcile ok");
    let refs: Vec<String> = pending
        .iter()
        .filter_map(|p| p.identity.as_ref().ok().map(|id| id.snapshot_ref.clone()))
        .collect();
    assert_eq!(refs, vec!["snap-v2".to_string()]);
}

#[test]
fn open_audit_log_fails_closed_when_audit_dir_is_blocked_by_file() {
    let proj = TempProj::new("blocked");
    let blocker = proj.path().join(".novel").join("audit");
    std::fs::write(&blocker, b"file-blocks-dir").expect("write blocker");
    let err = open_audit_log(proj.path()).expect_err("blocked audit dir must fail");
    assert!(!err.message.is_empty());

    // 审计目标路径是目录时 read_direct_writes 也必须 fail-closed 报错
    let proj2 = TempProj::new("audit-is-dir");
    let audit_as_dir = proj2
        .path()
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    std::fs::create_dir_all(&audit_as_dir).expect("mkdir audit file as dir");
    assert!(open_audit_log(proj2.path()).is_err());
    assert!(read_direct_writes(proj2.path()).is_err());
}

use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::BridgeOutcome;

fn dw_mock_bridge_ctx<F>(handler: F) -> ToolContext
where
    F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
{
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(std::sync::Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let op = payload["op"].as_str().unwrap_or_default();
        let outcome = match handler(op, &payload) {
            Ok(v) => BridgeOutcome {
                ok: true,
                value: Some(v),
                error: None,
            },
            Err(e) => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(e),
            },
        };
        bridge.resolve(id, outcome);
        Ok(())
    }));
    ctx
}

#[test]
fn coverage_direct_write_and_undo_lifecycle_and_failure_paths() {
    let proj = TempProj::new("cov-dw-undo");
    let ch = proj.path().join("QM").join("chapters").join("ch-dw.md");
    std::fs::create_dir_all(ch.parent().unwrap()).unwrap();
    let ch_str = ch.to_string_lossy().to_string();
    let proj_str = proj.path().to_string_lossy().to_string();

    // 1) Happy path write #1 (new file) and #2 (overwrite)
    let w1 = direct_write(&proj_str, "chapter.write_direct", &ch_str, "first body").unwrap();
    assert!(w1["beforeHash"].is_null());
    assert_eq!(std::fs::read_to_string(&ch).unwrap(), "first body");

    let w2 = direct_write(&proj_str, "chapter.write_direct", &ch_str, "second body").unwrap();
    assert!(w2["beforeHash"].is_string());

    // 2) Intent append failure -> target untouched
    let err_intent = direct_write_with_audit(
        &proj_str,
        "chapter.write_direct",
        &ch_str,
        "never written",
        |_f, _rec| Err("disk full on intent".to_string()),
    )
    .unwrap_err();
    assert!(err_intent.message.contains("写入意图"));
    assert_eq!(std::fs::read_to_string(&ch).unwrap(), "second body");

    // 3) Commit append failure (1st call intent ok, 2nd call commit fails)
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let err_commit = direct_write_with_audit(
        &proj_str,
        "chapter.write_direct",
        &ch_str,
        "third body",
        |f, rec| {
            if calls.fetch_add(1, Ordering::Relaxed) == 0 {
                append_audit_line(f, rec)
            } else {
                Err("commit sync failed".to_string())
            }
        },
    )
    .unwrap_err();
    assert!(err_commit.message.contains("写入已生效"));
    assert_eq!(std::fs::read_to_string(&ch).unwrap(), "third body");

    // 4) Undo newest (third body -> second body) using reconciled intent
    let u1 = undo_direct_writes(&proj_str, 1).unwrap();
    assert_eq!(u1["rolledBack"], 1);
    assert_eq!(std::fs::read_to_string(&ch).unwrap(), "second body");

    // 5) Tamper file so newest rollback fails and blocks older rollback of same file
    std::fs::write(&ch, "external tamper").unwrap();
    let err_partial = undo_direct_writes(&proj_str, 2).unwrap_err();
    assert!(err_partial.message.contains("回滚未全部成功"));
    assert!(err_partial.message.contains("同一目标较新的记录回滚失败"));

    // 6) Restore expected content and roll back remaining 2 writes back to absent
    std::fs::write(&ch, "second body").unwrap();
    let u_rest = undo_direct_writes(&proj_str, 2).unwrap();
    assert_eq!(u_rest["rolledBack"], 2);
    assert!(!ch.exists());

    // 7) No pending writes left
    let err_empty = undo_direct_writes(&proj_str, 1).unwrap_err();
    assert!(err_empty.message.contains("没有可回滚"));

    // 8) Malformed entry with missing path triggers empty target error path
    let (_, audit_path) = open_audit_log(proj.path()).unwrap();
    let bad_entry = json!({
        "ts": "2026-12-17T00:00:00Z",
        "kind": "direct_write",
        "snapshot_ref": "snap_missing_path"
    });
    std::fs::write(&audit_path, format!("{bad_entry}\n")).unwrap();
    let err_missing_target = undo_direct_writes(&proj_str, 1).unwrap_err();
    assert!(err_missing_target.message.contains("缺少目标路径"));

    // 9) Duplicate-key / invalid-type identity still fails safely in undo
    let bad_id_entry = format!(
        r#"{{"ts":"2026-12-17T00:00:00Z","kind":"direct_write","path":"{}","snapshot_ref":123}}"#,
        ch_str.replace('\\', "\\\\")
    );
    std::fs::write(&audit_path, format!("{bad_id_entry}\n")).unwrap();
    let err_bad_id = undo_direct_writes(&proj_str, 1).unwrap_err();
    assert!(err_bad_id.message.contains("歧义的必填字段"));

    // 10) Reconcile with non-existent project returns empty set safely
    assert!(reconcile_dangling_audit_intents(
        &proj.path().join("no-such-proj"),
        &[],
        &HashSet::new(),
        &mut HashSet::new()
    )
    .is_empty());
}

#[tokio::test]
async fn coverage_direct_write_tools_and_project_path_resolution() {
    let proj = TempProj::new("cov-dw-tools");
    let proj_str = proj.path().to_string_lossy().to_string();
    let ch = proj.path().join("QM").join("chapters").join("t1.md");
    let mem = proj.path().join("QM").join("memory").join("m1.md");
    let ch_str = ch.to_string_lossy().to_string();
    let mem_str = mem.to_string_lossy().to_string();

    for tool in [
        &ChapterWriteDirectTool as &dyn McpTool,
        &MemoryWriteTool,
        &UndoLastTool,
    ] {
        assert!(!tool.name().is_empty());
        assert!(!tool.description().is_empty());
        assert_eq!(tool.input_schema()["type"], "object");
        assert_eq!(tool.required_scope(), SessionScope::Full);
    }

    // UndoLastTool parameter validation
    let ctx_empty = ToolContext::for_test();
    for bad in [json!({ "n": 0 }), json!({ "n": 21 }), json!({ "n": "1" })] {
        assert_eq!(
            UndoLastTool.call(&ctx_empty, &bad).await.unwrap_err().code,
            INVALID_PARAMS
        );
    }

    let proj_for_bridge = proj_str.clone();
    let ch_for_bridge = ch_str.clone();
    let mem_for_bridge = mem_str.clone();
    let ctx = dw_mock_bridge_ctx(move |op, payload| match op {
        "project" => Ok(json!({ "projectPath": proj_for_bridge })),
        "formal-path" => {
            let kind = payload["params"]["kind"].as_str().unwrap_or("");
            match kind {
                "chapter" => {
                    if payload["params"]["name"] == "missing-path" {
                        Ok(json!({}))
                    } else {
                        Ok(json!({ "path": ch_for_bridge, "projectPath": proj_for_bridge }))
                    }
                }
                "memory" => Ok(json!({ "path": mem_for_bridge })),
                _ => Err("bad kind".to_string()),
            }
        }
        other => Err(format!("unexpected op: {other}")),
    });

    // resolve_direct_write_project_path: inline, session bound, fallback
    let p_inline = resolve_direct_write_project_path(&ctx, &json!({ "projectPath": proj_str }))
        .await
        .unwrap();
    assert_eq!(p_inline, proj_str);

    let sessions = std::sync::Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Full);
    let _ = sessions.bind_verified_project(&sid, &proj_str);
    let bound_ctx = ctx.for_caller_with_session(
        SessionScope::Full,
        ToolProfile::FullLegacy,
        Some(sid),
        Some(sessions),
    );
    let p_bound = resolve_direct_write_project_path(&bound_ctx, &json!({}))
        .await
        .unwrap();
    assert_eq!(p_bound, proj_str);

    let p_fallback = resolve_direct_write_project_path(&ctx, &json!({}))
        .await
        .unwrap();
    assert_eq!(p_fallback, proj_str);

    // ChapterWriteDirectTool missing path error + happy path
    assert!(ChapterWriteDirectTool
        .call(
            &ctx,
            &json!({ "chapterName": "missing-path", "content": "x" })
        )
        .await
        .is_err());
    let cw = ChapterWriteDirectTool
        .call(
            &ctx,
            &json!({ "chapterName": "t1", "content": "chapter body" }),
        )
        .await
        .unwrap();
    assert_eq!(cw["chars"], 12);

    // MemoryWriteTool happy path
    let mw = MemoryWriteTool
        .call(&ctx, &json!({ "name": "m1", "content": "memory body" }))
        .await
        .unwrap();
    assert_eq!(mw["chars"], 11);

    // UndoLastTool rolls back both
    let undone = UndoLastTool.call(&ctx, &json!({ "n": 2 })).await.unwrap();
    assert_eq!(undone["rolledBack"], 2);
}

#[test]
fn wave3_direct_write_error_and_reconcile_edge_branches() {
    let proj = TempProj::new("w3-edges");
    let proj_str = proj.path().to_string_lossy().to_string();
    let ch = proj.path().join("QM").join("chapters").join("edge.md");
    let ch_str = ch.to_string_lossy().to_string();

    // 1) Invalid virtual path (empty / traversal) fails before opening audit log
    let err_path = direct_write(&proj_str, "chapter.write_direct", "", "x").unwrap_err();
    assert!(err_path.message.contains("目标路径不合法"));

    // 2) Missing project root fails canonical_project in direct_write & undo_direct_writes
    let missing_proj = proj
        .path()
        .join("no-such-proj")
        .to_string_lossy()
        .to_string();
    assert!(direct_write(&missing_proj, "chapter.write_direct", &ch_str, "x").is_err());
    assert!(undo_direct_writes(&missing_proj, 1).is_err());

    // 3) Target path is an existing directory -> write fails cleanly
    let dir_target = proj.path().join("QM").join("chapters").join("dir-target");
    std::fs::create_dir_all(&dir_target).unwrap();
    let err_dir = direct_write(
        &proj_str,
        "chapter.write_direct",
        &dir_target.to_string_lossy(),
        "x",
    )
    .unwrap_err();
    assert!(!err_dir.message.is_empty());

    // 4) Reconcile skips malformed identity and handles invalid path / absent file hash
    let (_, audit_path) = open_audit_log(proj.path()).unwrap();
    let lines = [
        json!({
            "ts": "2026-12-17T00:00:01Z",
            "kind": "undo_intent",
            "path": ch_str,
            "before_hash": "aaa",
            "after_hash": "bbb",
            "snapshot_ref": "snap-missing-disk"
        }),
        json!({
            "ts": "2026-12-17T00:00:02Z",
            "kind": "undo_intent",
            "path": "C:/outside/escape.md",
            "before_hash": "aaa",
            "after_hash": "bbb",
            "snapshot_ref": "snap-bad-target"
        }),
        json!({
            "ts": "2026-12-17T00:00:03Z",
            "kind": "direct_write",
            "path": ch_str,
            "snapshot_ref": 42
        }),
    ]
    .iter()
    .map(|v| serde_json::to_string(v).unwrap())
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(&audit_path, format!("{lines}\n")).unwrap();
    let pending = read_direct_writes(proj.path()).expect("read ok");
    assert_eq!(pending.len(), 1);
}

#[tokio::test]
async fn w3b_direct_write_sync_err_reconcile_commit_and_alias_block() {
    let proj = TempProj::new("w3b-dw");
    let proj_str = proj.path().to_string_lossy().to_string();
    let ch = proj.path().join("QM").join("chapters").join("ch-w3b.md");
    std::fs::create_dir_all(ch.parent().unwrap()).unwrap();
    std::fs::write(&ch, "v2").unwrap();

    // 1) sync_audit_line fails on read-only file handle
    let ro_path = proj.path().join("readonly.jsonl");
    std::fs::write(&ro_path, "").unwrap();
    let mut ro = std::fs::File::open(&ro_path).unwrap();
    assert!(sync_audit_line(&mut ro, &json!({ "ok": true })).is_err());

    // 2) Reconcile dangling intent followed by committed direct_write using same path
    let h_v0 = crate::mcp_server::writes::sha256_hex(b"v0");
    let h_v1 = crate::mcp_server::writes::sha256_hex(b"v1");
    let h_v2 = crate::mcp_server::writes::sha256_hex(b"v2");
    let ch_str = ch.to_string_lossy().to_string();
    let (_, audit_path) = open_audit_log(proj.path()).unwrap();
    let lines = [
        json!({
            "ts": "2026-12-17T00:00:01Z",
            "kind": "direct_write_intent",
            "path": ch_str,
            "before_hash": h_v0,
            "after_hash": h_v1,
            "snapshot_ref": "snap-old-intent"
        }),
        json!({
            "ts": "2026-12-17T00:00:02Z",
            "kind": "direct_write",
            "path": ch_str,
            "before_hash": h_v1,
            "after_hash": h_v2,
            "snapshot_ref": "snap-committed"
        }),
    ]
    .iter()
    .map(|v| serde_json::to_string(v).unwrap())
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(&audit_path, format!("{lines}\n")).unwrap();
    let pending = read_direct_writes(proj.path()).unwrap();
    assert_eq!(pending.len(), 2);

    // 3) undo_direct_writes blocks older entry when same physical path uses different string spelling
    let alias_path = format!(
        "{}/QM/./chapters/ch-w3b.md",
        proj_str.replace('\\', "/").trim_end_matches('/')
    );
    let alias_lines = [
        json!({
            "ts": "2026-12-17T00:00:01Z",
            "kind": "direct_write",
            "path": alias_path,
            "before_hash": h_v0,
            "after_hash": h_v1,
            "snapshot_ref": "snap_alias_1"
        }),
        json!({
            "ts": "2026-12-17T00:00:02Z",
            "kind": "direct_write",
            "path": ch_str,
            "before_hash": h_v1,
            "after_hash": h_v2,
            "snapshot_ref": "snap_alias_2"
        }),
    ]
    .iter()
    .map(|v| serde_json::to_string(v).unwrap())
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(&audit_path, format!("{alias_lines}\n")).unwrap();
    let err = undo_direct_writes(&proj_str, 2).unwrap_err();
    assert!(
        err.message.contains("同一目标较新的记录回滚失败"),
        "{}",
        err.message
    );

    // 4) call_direct_write_tool propagates formal-path & project bridge failures
    let fail_fp = dw_mock_bridge_ctx(|op, _| Err(format!("fail {op}")));
    assert!(ChapterWriteDirectTool
        .call(&fail_fp, &json!({ "chapterName": "c1", "content": "x" }))
        .await
        .is_err());

    let ch_for_fail = ch_str.clone();
    let fail_proj = dw_mock_bridge_ctx(move |op, _| match op {
        "formal-path" => Ok(json!({ "path": ch_for_fail })),
        _ => Err("no project".to_string()),
    });
    assert!(ChapterWriteDirectTool
        .call(&fail_proj, &json!({ "chapterName": "c1", "content": "x" }))
        .await
        .is_err());
}
