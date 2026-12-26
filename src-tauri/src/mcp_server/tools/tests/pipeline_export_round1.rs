use super::TempProject;
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::tools::batch_export::resolve_controlled_export_path;
use crate::mcp_server::tools::direct_write::{
    append_audit_line, direct_write, direct_write_with_audit, open_audit_log, read_direct_writes,
    undo_direct_writes, DirectWriteAudit,
};
use crate::mcp_server::tools::drafts::{
    build_draft_list_query, build_draft_read_query, build_gate_check_mechanical_query,
    build_rules_get_query,
};
use crate::mcp_server::tools::pipeline_write::project_pipeline_status;
use crate::mcp_server::tools::shared::JS_MAX_SAFE_INTEGER;
use crate::mcp_server::tools::*;
use serde_json::{json, Value};
#[cfg(windows)]
use std::path::Path;

#[test]
fn pipeline_status_projection_keeps_legacy_fields() {
    let snapshot = json!({
        "taskId": "ptask_1",
        "status": "done",
        "stage": "done",
        "startedAt": 1,
        "finishedAt": 2,
        "error": null,
        "gates": { "overall": "pass" },
        "manualReviewRequired": false,
        "partial": false,
        "contentChars": 123
    });
    let out = project_pipeline_status(&snapshot, "ptask_fallback");
    assert_eq!(out["taskId"], json!("ptask_1"));
    assert_eq!(out["status"], json!("done"));
    assert_eq!(out["stage"], json!("done"));
    assert_eq!(out["startedAt"], json!(1));
    assert_eq!(out["finishedAt"], json!(2));
    assert_eq!(out["error"], Value::Null);
    assert_eq!(out["overallVerdict"], json!("pass"));
    assert_eq!(out["manualReviewRequired"], json!(false));
    assert_eq!(out["partial"], json!(false));
    assert_eq!(out["contentChars"], json!(123));
}

#[test]
fn pipeline_status_projection_adds_five_additive_fields() {
    let snapshot = json!({
        "taskId": "ptask_1",
        "status": "done",
        "stage": "done",
        "startedAt": 1,
        "finishedAt": 2,
        "error": null,
        "gates": {
            "overall": "pass",
            "consistency": { "verdict": "pass", "findings": [{"secret": "x"}] },
            "anti_ai": { "verdict": "warning" },
            "quality": { "verdict": "pass" },
        },
        "manualReviewRequired": false,
        "partial": false,
        "partialReason": null,
        "adoptionGate": "passed",
        "contentChars": 123,
        "kind": "chapter",
        "phase": "world",
        "advanced": true,
        "advancedCount": 2,
        "artifactPath": "/proj/.qm-drafts/draft_1.md"
    });
    let out = project_pipeline_status(&snapshot, "ptask_fallback");
    assert_eq!(out["kind"], json!("chapter"));
    assert_eq!(out["phase"], json!("world"));
    assert_eq!(out["advanced"], json!(true));
    assert_eq!(out["advancedCount"], json!(2));
    assert_eq!(out["artifactPath"], json!("/proj/.qm-drafts/draft_1.md"));
    assert_eq!(out["partialReason"], Value::Null);
    assert_eq!(out["adoptionGate"], json!("passed"));
    assert_eq!(
        out["gateVerdicts"],
        json!({"consistency": "pass", "anti_ai": "warning", "quality": "pass"})
    );
    // 门投影只含 verdict 字符串：findings/正文/错误细节不外泄。
    let gv = out["gateVerdicts"].to_string();
    assert!(!gv.contains("findings") && !gv.contains("secret"), "{gv}");
    // 老键不受新增影响（逐键再钉一次，防「补字段时把 taskId 换成 fallback」这类事故）。
    assert_eq!(out["taskId"], json!("ptask_1"));
    assert_eq!(out["status"], json!("done"));
    assert_eq!(out["stage"], json!("done"));
    assert_eq!(out["startedAt"], json!(1));
    assert_eq!(out["finishedAt"], json!(2));
    assert_eq!(out["error"], Value::Null);
    assert_eq!(out["overallVerdict"], json!("pass"));
    assert_eq!(out["manualReviewRequired"], json!(false));
    assert_eq!(out["partial"], json!(false));
    assert_eq!(out["contentChars"], json!(123));
}

#[test]
fn pipeline_status_projection_nulls_missing_fields() {
    let legacy_only = json!({
        "taskId": "ptask_1",
        "status": "running",
        "stage": "queued",
        "startedAt": 7,
        "gates": { "overall": "pending" }
    });
    let out = project_pipeline_status(&legacy_only, "ptask_fallback");
    // key 恒出（不省略），值缺省 null：调用方不必判断键存在性。
    for key in ["kind", "phase", "advanced", "advancedCount", "artifactPath"] {
        assert!(out.get(key).is_some(), "投影缺键 {key}: {out}");
        assert_eq!(out[key], Value::Null, "{key} 缺省应为 null: {out}");
    }
    // 快照里没有 taskId 时回落到入参（老语义：调用方传了 id，桥接没有再兜底）。
    let no_task_id = json!({ "status": "running" });
    let fell_back = project_pipeline_status(&no_task_id, "ptask_fallback");
    assert_eq!(fell_back["taskId"], json!("ptask_fallback"));
}

// ── S3-03：export.run 受控目录沙箱单测 ─────────────────────────────────

#[test]
fn controlled_export_default_path_lands_under_project_backups_exports() {
    let project = TempProject::new("export-default");
    let root = crate::mcp_server::writes::canonical_project(&project.0).unwrap();
    let exports_dir = root.join("backups").join("exports");

    let p_none = resolve_controlled_export_path(&project.0, None).unwrap();
    let p_empty = resolve_controlled_export_path(&project.0, Some("   ")).unwrap();

    for p in [&p_none, &p_empty] {
        assert_eq!(p.parent(), Some(exports_dir.as_path()));
        let name = p.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("niko-buddy-backup-") && name.ends_with(".zip"),
            "默认文件名格式不对：{name}"
        );
        // 必须是项目内受控目录，绝不直接落到 OS temp_dir 顶层。
        assert_ne!(p.parent(), Some(std::env::temp_dir().as_path()));
    }
    assert_ne!(p_none, p_empty, "连续默认导出应带唯一 uuid 后缀，不得撞名");
}

#[test]
fn controlled_export_accepts_legal_relative_and_absolute_paths() {
    let project = TempProject::new("export-legal");
    let root = crate::mcp_server::writes::canonical_project(&project.0).unwrap();
    let exports_dir = root.join("backups").join("exports");

    let rel_flat = resolve_controlled_export_path(&project.0, Some("manual.zip")).unwrap();
    assert_eq!(rel_flat, exports_dir.join("manual.zip"));

    let rel_nested =
        resolve_controlled_export_path(&project.0, Some("2026/nov/snapshot.ZIP")).unwrap();
    assert_eq!(
        rel_nested,
        exports_dir.join("2026").join("nov").join("snapshot.ZIP")
    );

    let abs_input = project
        .0
        .join("backups")
        .join("exports")
        .join("abs-dir")
        .join("release.zip");
    let abs_resolved = resolve_controlled_export_path(&project.0, abs_input.to_str()).unwrap();
    assert_eq!(
        abs_resolved,
        exports_dir.join("abs-dir").join("release.zip")
    );

    // 目录已存在时同样放行（且保留受控目录边界）。
    let existing_sub = project.0.join("backups").join("exports").join("ready");
    std::fs::create_dir_all(&existing_sub).unwrap();
    let abs_existing = existing_sub.join("ok.zip");
    let abs_existing_resolved =
        resolve_controlled_export_path(&project.0, abs_existing.to_str()).unwrap();
    assert_eq!(
        abs_existing_resolved,
        exports_dir.join("ready").join("ok.zip")
    );
}

#[test]
fn controlled_export_rejects_escape_uncontrolled_dirs_traversal_and_bad_names() {
    let project = TempProject::new("export-reject");
    let other = TempProject::new("export-other");

    // 项目外路径
    let outside = other.0.join("backups").join("exports").join("escape.zip");
    assert!(resolve_controlled_export_path(&project.0, outside.to_str()).is_err());
    let in_temp = std::env::temp_dir().join("outside-export.zip");
    assert!(resolve_controlled_export_path(&project.0, in_temp.to_str()).is_err());

    // 项目内但非 backups/exports 受控目录
    for bad_abs in [
        project.0.join("root-level.zip"),
        project.0.join("backups").join("auto").join("auto.zip"),
        project.0.join("QM").join("hijack.zip"),
        project.0.join(".novel").join("status.zip"),
    ] {
        assert!(
            resolve_controlled_export_path(&project.0, bad_abs.to_str()).is_err(),
            "非受控目录必须拒绝：{}",
            bad_abs.display()
        );
    }

    // `..` 穿越、控制字符、ADS `:`、半相对路径、非 `.zip`、空 stem、目录斜杠
    for bad_raw in [
        "../escape.zip",
        "sub/../../escape.zip",
        r"sub\..\escape.zip",
        "bad\0name.zip",
        "bad\nname.zip",
        "out.zip::$DATA",
        "sub:stream/out.zip",
        "C:relative.zip",
        r"\root-rel.zip",
        "not-a-zip.tar",
        "no-ext",
        ".zip",
        "   .zip",
        "sub/   .zip",
        "folder.zip/",
    ] {
        assert!(
            resolve_controlled_export_path(&project.0, Some(bad_raw)).is_err(),
            "非法路径必须拒绝：{bad_raw:?}"
        );
    }

    #[cfg(windows)]
    assert!(
        resolve_controlled_export_path(&project.0, Some("/root-relative.zip")).is_err(),
        "Windows 上以 `/` 开头的半相对路径必须拒绝"
    );
}

#[test]
fn controlled_export_forbids_overwriting_existing_zip_or_sidecar() {
    let project = TempProject::new("export-no-overwrite");
    let exports_dir = project.0.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).unwrap();

    let existing_zip = exports_dir.join("taken.zip");
    std::fs::write(&existing_zip, b"existing zip").unwrap();
    let err_zip = resolve_controlled_export_path(&project.0, Some("taken.zip")).unwrap_err();
    assert!(
        err_zip.message.contains("禁止覆写"),
        "已存在 .zip 必须禁止覆写：{}",
        err_zip.message
    );

    // 即使 .zip 不存在，只要 .zip.sha256 sidecar 已存在，也必须禁止覆写。
    let only_sidecar = exports_dir.join("sidecar-only.zip.sha256");
    std::fs::write(&only_sidecar, b"deadbeef  sidecar-only.zip\n").unwrap();
    let err_sidecar =
        resolve_controlled_export_path(&project.0, Some("sidecar-only.zip")).unwrap_err();
    assert!(
        err_sidecar.message.contains("禁止覆写"),
        "已存在 .sha256 sidecar 必须禁止覆写：{}",
        err_sidecar.message
    );
}

#[test]
fn controlled_export_rejects_symlink_or_reparse_in_chain_and_target() {
    let project = TempProject::new("export-symlink");
    let outside = TempProject::new("export-symlink-outside");

    #[cfg(unix)]
    {
        // 1. exports 目录本身是符号链接 -> 拒绝
        let backups = project.0.join("backups");
        std::fs::create_dir_all(&backups).unwrap();
        let exports_link = backups.join("exports");
        std::os::unix::fs::symlink(&outside.0, &exports_link).unwrap();
        assert!(resolve_controlled_export_path(&project.0, None).is_err());
        assert!(resolve_controlled_export_path(&project.0, Some("a.zip")).is_err());
        std::fs::remove_file(&exports_link).unwrap();

        // 2. exports 下子目录是符号链接（即使指向项目内）-> 拒绝
        std::fs::create_dir_all(&exports_link).unwrap();
        let real_sub = exports_link.join("real");
        std::fs::create_dir_all(&real_sub).unwrap();
        let link_sub = exports_link.join("alias");
        std::os::unix::fs::symlink(&real_sub, &link_sub).unwrap();
        assert!(resolve_controlled_export_path(&project.0, Some("alias/a.zip")).is_err());
        let abs_via_link = link_sub.join("a.zip");
        assert!(resolve_controlled_export_path(&project.0, abs_via_link.to_str()).is_err());

        // 3. 目标 .zip 或 .sha256 是悬空符号链接 -> symlink_metadata 捕获并拒绝
        let dangling_zip = exports_link.join("dangling.zip");
        std::os::unix::fs::symlink(outside.0.join("nonexistent.zip"), &dangling_zip).unwrap();
        assert!(resolve_controlled_export_path(&project.0, Some("dangling.zip")).is_err());
        let dangling_sha = exports_link.join("dangling2.zip.sha256");
        std::os::unix::fs::symlink(outside.0.join("nonexistent.sha256"), &dangling_sha).unwrap();
        assert!(resolve_controlled_export_path(&project.0, Some("dangling2.zip")).is_err());
    }

    #[cfg(windows)]
    {
        let make_dir_link = |target: &Path, link: &Path| -> bool {
            std::os::windows::fs::symlink_dir(target, link).is_ok()
                || std::process::Command::new("cmd")
                    .args([
                        "/c",
                        "mklink",
                        "/J",
                        &link.to_string_lossy(),
                        &target.to_string_lossy(),
                    ])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        };

        // 1. exports 目录本身是目录联接/符号链接 -> 拒绝
        let backups = project.0.join("backups");
        std::fs::create_dir_all(&backups).unwrap();
        let exports_link = backups.join("exports");
        assert!(
            make_dir_link(&outside.0, &exports_link),
            "Windows 测试应能建立目录联接或符号链接"
        );
        assert!(resolve_controlled_export_path(&project.0, None).is_err());
        assert!(resolve_controlled_export_path(&project.0, Some("a.zip")).is_err());
        let abs_via_junction = exports_link.join("a.zip");
        assert!(resolve_controlled_export_path(&project.0, abs_via_junction.to_str()).is_err());
        let _ = std::fs::remove_dir(&exports_link);

        // 2. exports 下子目录是目录联接（即使指向项目内）-> 拒绝
        std::fs::create_dir_all(&exports_link).unwrap();
        let real_sub = exports_link.join("real");
        std::fs::create_dir_all(&real_sub).unwrap();
        let link_sub = exports_link.join("alias");
        assert!(make_dir_link(&real_sub, &link_sub));
        assert!(resolve_controlled_export_path(&project.0, Some("alias/a.zip")).is_err());
        let abs_via_sub_link = link_sub.join("a.zip");
        assert!(resolve_controlled_export_path(&project.0, abs_via_sub_link.to_str()).is_err());
        let _ = std::fs::remove_dir(&link_sub);
    }
}

#[test]
fn controlled_export_rejects_windows_reserved_device_names() {
    let project = TempProject::new("export-reserved");
    for bad_raw in [
        "CON.zip",
        "prn.zip",
        "aux.tar.zip",
        "NUL.zip",
        "COM1.zip",
        "lpt9.zip",
        "CON/backup.zip",
        "sub/aux/out.zip",
    ] {
        let err = resolve_controlled_export_path(&project.0, Some(bad_raw))
            .expect_err("Windows reserved device names must be rejected");
        assert!(
            err.message.contains("保留设备名"),
            "unexpected error for {bad_raw}: {}",
            err.message
        );
    }
    let abs_reserved = project.0.join("backups").join("exports").join("NUL.zip");
    assert!(resolve_controlled_export_path(&project.0, abs_reserved.to_str()).is_err());
}

#[test]
fn read_direct_writes_reconciles_dangling_direct_write_and_undo_intents() {
    let project = TempProject::new("wal-reconcile");
    let project_path = project.path_str();
    let dir = project.0.join("QM").join("chapters");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("wal.md");
    std::fs::write(&target, b"v0").unwrap();

    // 1) 模拟 direct_write_intent 落盘且磁盘写入已生效，但在写入 direct_write 提交行前崩溃。
    let err = direct_write_with_audit(
        &project_path,
        "chapter.write_direct",
        target.to_str().unwrap(),
        "v1",
        |file, record| {
            if record.kind == "direct_write" {
                Err("simulated crash before commit audit".into())
            } else {
                append_audit_line(file, record)
            }
        },
    )
    .unwrap_err();
    assert!(err.message.contains("simulated crash"), "{}", err.message);
    assert_eq!(std::fs::read(&target).unwrap(), b"v1");

    // 对账应基于磁盘 file_hash 恢复这条悬挂 direct_write_intent，使 undo_last 可正常回滚。
    let recovered = read_direct_writes(&project.0).unwrap();
    assert_eq!(
        recovered.len(),
        1,
        "已落盘的悬挂 direct_write_intent 必须恢复"
    );
    let snap1 = recovered[0].identity.as_ref().unwrap().snapshot_ref.clone();

    // 未落盘的悬挂 direct_write_intent（磁盘仍停留在 v1，而非 fake_v2）绝不得被恢复。
    let canon_target = target.canonicalize().unwrap();
    let (mut audit_file, _) = open_audit_log(&project.0).unwrap();
    let uncommitted_intent = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        source: "external_agent",
        tool: "chapter.write_direct",
        kind: "direct_write_intent",
        path: &canon_target.to_string_lossy(),
        before_hash: crate::mcp_server::writes::sha256_hex(b"v1"),
        after_hash: crate::mcp_server::writes::sha256_hex(b"never-written-v2"),
        snapshot_ref: Some("snap_uncommitted".to_string()),
    };
    append_audit_line(&mut audit_file, &uncommitted_intent).unwrap();
    let after_uncommitted = read_direct_writes(&project.0).unwrap();
    assert_eq!(after_uncommitted.len(), 1);
    assert_eq!(
        after_uncommitted[0].identity.as_ref().unwrap().snapshot_ref,
        snap1
    );

    // 通过 undo_last 成功回滚恢复出来的写入 → 回到 v0。
    undo_direct_writes(&project_path, 1).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"v0");
    assert!(read_direct_writes(&project.0).unwrap().is_empty());

    // 2) 模拟正常提交后，undo_intent 落盘且磁盘已恢复，但在写入 undo 提交行前崩溃。
    let w2 = direct_write(
        &project_path,
        "chapter.write_direct",
        target.to_str().unwrap(),
        "v2",
    )
    .unwrap();
    let snap2 = w2["snapshotRef"].as_str().unwrap().to_string();
    assert_eq!(read_direct_writes(&project.0).unwrap().len(), 1);

    let (mut audit_file, _) = open_audit_log(&project.0).unwrap();
    let dangling_undo_intent = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        source: "external_agent",
        tool: "undo_last",
        kind: "undo_intent",
        path: &canon_target.to_string_lossy(),
        before_hash: crate::mcp_server::writes::sha256_hex(b"v2"),
        after_hash: crate::mcp_server::writes::sha256_hex(b"v0"),
        snapshot_ref: Some(snap2.clone()),
    };
    append_audit_line(&mut audit_file, &dangling_undo_intent).unwrap();

    // 磁盘仍在 v2（回滚尚未生效）→ 仍应保留在可回滚栈中。
    assert_eq!(read_direct_writes(&project.0).unwrap().len(), 1);

    // 模拟磁盘已恢复回 v0（回滚已生效但 undo 提交行缺失）→ 对账后视为已撤销。
    std::fs::write(&target, b"v0").unwrap();
    assert!(
        read_direct_writes(&project.0).unwrap().is_empty(),
        "磁盘已到达 undo_intent.after_hash 时必须识别为已撤销"
    );
}

// ── Zero-LLM 只读工具（draft.list / draft.read / rules.get / gate.check_mechanical）──

#[test]
fn four_zero_llm_tools_are_registered_read_only_and_not_privileged() {
    let r = build_registry();
    assert_eq!(r.names()[0], "app.ping", "app.ping 必须保持在索引 0");
    let privileged = r.privileged_tools();
    let list = r.list();
    let listed_names: Vec<&str> = list["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();

    for name in [
        "draft.list",
        "draft.read",
        "rules.get",
        "gate.check_mechanical",
    ] {
        assert_eq!(
            r.required_scope(name),
            Some(crate::mcp_server::session::SessionScope::Read),
            "{name} 必须只需 Read scope"
        );
        assert!(
            !privileged.contains(&name),
            "{name} 不得进入 privileged 列表"
        );
        assert!(listed_names.contains(&name), "{name} 必须出现在 tools/list");
    }
}

#[tokio::test]
async fn draft_list_accepts_only_empty_object_and_uses_no_params_envelope() {
    let query = build_draft_list_query(&json!({})).expect("empty object ok");
    assert_eq!(query.op, "draft-list");
    assert!(query.params.is_none());
    assert!(query.key.is_none());
    assert!(query.path.is_none());
    assert!(query.offset.is_none());
    assert!(query.limit.is_none());

    let ctx = ToolContext::for_test();
    let err_missing_app = DraftListTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("无 AppHandle 应报内部错");
    assert_eq!(
        err_missing_app.code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    for bad in [
        json!(null),
        json!([]),
        json!("x"),
        json!({ "extra": 1 }),
        json!({ "extra": null }),
    ] {
        let err = DraftListTool
            .call(&ctx, &bad)
            .await
            .expect_err("非法参数必须在桥前拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn draft_read_validates_strictly_and_builds_locked_params_envelope() {
    let q_default =
        build_draft_read_query(&json!({ "draftId": "draft_01-abc" })).expect("valid default");
    assert_eq!(q_default.op, "draft-read");
    assert!(q_default.path.is_none());
    assert!(q_default.offset.is_none());
    assert!(q_default.limit.is_none());
    assert_eq!(
        q_default.params,
        Some(json!({ "draftId": "draft_01-abc", "offset": 0, "limit": 200 }))
    );

    let q_custom = build_draft_read_query(&json!({
        "draftId": "A".repeat(128),
        "offset": 15,
        "limit": 2000
    }))
    .expect("valid custom");
    assert_eq!(
        q_custom.params,
        Some(json!({ "draftId": "A".repeat(128), "offset": 15, "limit": 2000 }))
    );

    // 可选字段传 null 会归一化为默认值，必填 draftId 传 null 仍严格拒绝。
    let q_opt_null = build_draft_read_query(&json!({
        "draftId": "ok_1",
        "offset": null,
        "limit": null,
    }))
    .expect("optional nulls normalized");
    assert_eq!(
        q_opt_null.params,
        Some(json!({ "draftId": "ok_1", "offset": 0, "limit": 200 }))
    );

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "draftId": "" }),
        json!({ "draftId": " " }),
        json!({ "draftId": "draft 1" }),
        json!({ "draftId": "../secret" }),
        json!({ "draftId": "草稿1" }),
        json!({ "draftId": "a".repeat(129) }),
        json!({ "draftId": 123 }),
        json!({ "draftId": null }),
        json!({ "draftId": "ok_1", "offset": -1 }),
        json!({ "draftId": "ok_1", "offset": "0" }),
        json!({ "draftId": "ok_1", "offset": 1.5 }),
        json!({ "draftId": "ok_1", "limit": 0 }),
        json!({ "draftId": "ok_1", "limit": 2001 }),
        json!({ "draftId": "ok_1", "limit": "200" }),
        json!({ "draftId": "ok_1", "unknown": true }),
        json!({ "draftId": "ok_1", "unknown": null }),
    ] {
        let err = DraftReadTool
            .call(&ctx, &bad)
            .await
            .expect_err("draft.read 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn rules_get_defaults_dedups_and_enforces_whitelist() {
    let q_default = build_rules_get_query(&json!({})).expect("default sections");
    assert_eq!(q_default.op, "rules-get");
    assert_eq!(
        q_default.params,
        Some(json!({ "sections": ["writingStyle", "antiAi", "bookRules", "planning"] }))
    );

    // 可选字段 sections / compact 传 null 会归一化为缺省，不转发 compact 键。
    let q_opt_null =
        build_rules_get_query(&json!({ "sections": null, "compact": null })).expect("ok");
    assert_eq!(
        q_opt_null.params,
        Some(json!({ "sections": ["writingStyle", "antiAi", "bookRules", "planning"] }))
    );

    // 显式传入 compact 才转发给 StateQuery。
    let q_compact = build_rules_get_query(&json!({
        "sections": ["antiAi"],
        "compact": true,
    }))
    .expect("compact true ok");
    assert_eq!(
        q_compact.params,
        Some(json!({ "sections": ["antiAi"], "compact": true }))
    );

    let q_dedup = build_rules_get_query(&json!({
        "sections": ["planning", "antiAi", "planning", "writingStyle", "antiAi"]
    }))
    .expect("dedup preserving order");
    assert_eq!(
        q_dedup.params,
        Some(json!({ "sections": ["planning", "antiAi", "writingStyle"] }))
    );

    // 16 项重复项也合法（未超过 max len 16），去重后只留 1 项。
    let max_valid = vec!["bookRules"; 16];
    let q_max = build_rules_get_query(&json!({ "sections": max_valid })).expect("len 16 ok");
    assert_eq!(q_max.params, Some(json!({ "sections": ["bookRules"] })));

    let ctx = ToolContext::for_test();
    let too_many = vec!["bookRules"; 17];
    for bad in [
        json!(null),
        json!([]),
        json!({ "sections": "antiAi" }),
        json!({ "sections": [] }),
        json!({ "sections": ["unknownSection"] }),
        json!({ "sections": ["antiAi", 42] }),
        json!({ "sections": ["antiAi", null] }),
        json!({ "sections": too_many }),
        json!({ "compact": "true" }),
        json!({ "compact": 1 }),
        json!({ "extra": 1 }),
        json!({ "extra": null }),
    ] {
        let err = RulesGetTool
            .call(&ctx, &bad)
            .await
            .expect_err("rules.get 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn gate_check_mechanical_enforces_1_of_3_exclusivity_and_bounds() {
    let q_draft = build_gate_check_mechanical_query(&json!({
        "draftId": "draft-1",
        "chapterNumber": 12
    }))
    .expect("draftId valid");
    assert_eq!(q_draft.op, "gate-check-mechanical");
    assert_eq!(
        q_draft.params,
        Some(json!({ "draftId": "draft-1", "chapterNumber": 12 }))
    );

    let q_chapter = build_gate_check_mechanical_query(&json!({
        "chapter": "chapter-003.md"
    }))
    .expect("chapter valid");
    assert_eq!(
        q_chapter.params,
        Some(json!({ "chapter": "chapter-003.md" }))
    );

    let q_text = build_gate_check_mechanical_query(&json!({
        "text": "正文段落，用于零 LLM 机械检查。"
    }))
    .expect("text valid");
    assert_eq!(
        q_text.params,
        Some(json!({ "text": "正文段落，用于零 LLM 机械检查。" }))
    );

    // 显式 detailLevel 才转发给 StateQuery；可选字段 null 会被剥离。
    let q_compact = build_gate_check_mechanical_query(&json!({
        "draftId": null,
        "text": "hello",
        "chapterNumber": null,
        "detailLevel": "compact"
    }))
    .expect("optional nulls normalized and detailLevel forwarded");
    assert_eq!(
        q_compact.params,
        Some(json!({ "text": "hello", "detailLevel": "compact" }))
    );

    let q_full = build_gate_check_mechanical_query(&json!({
        "text": "hello",
        "detailLevel": "full"
    }))
    .expect("detailLevel full ok");
    assert_eq!(
        q_full.params,
        Some(json!({ "text": "hello", "detailLevel": "full" }))
    );

    let q_detail_null = build_gate_check_mechanical_query(&json!({
        "text": "hello",
        "detailLevel": null
    }))
    .expect("detailLevel null normalized");
    assert_eq!(q_detail_null.params, Some(json!({ "text": "hello" })));

    let desc = GateCheckMechanicalTool.description();
    assert!(desc.contains("P0 Continuity") && desc.contains("chapterNumber"));

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        // 0-of-3（含全部显式 null 归一化后归零）
        json!({}),
        json!({ "chapterNumber": 1 }),
        json!({ "draftId": null, "chapter": null, "text": null }),
        // >1-of-3
        json!({ "draftId": "d1", "chapter": "1" }),
        json!({ "draftId": "d1", "text": "hello" }),
        json!({ "chapter": "1", "text": "hello" }),
        json!({ "draftId": "d1", "chapter": "1", "text": "hello" }),
        // unknown keys (even if null)
        json!({ "text": "hello", "extra": 1 }),
        json!({ "text": "hello", "extra": null }),
        // invalid detailLevel
        json!({ "text": "hello", "detailLevel": "verbose" }),
        json!({ "text": "hello", "detailLevel": "" }),
        json!({ "text": "hello", "detailLevel": true }),
        // invalid draftId
        json!({ "draftId": "" }),
        json!({ "draftId": "bad/id" }),
        json!({ "draftId": "a".repeat(129) }),
        // invalid chapter
        json!({ "chapter": "" }),
        json!({ "chapter": "   " }),
        json!({ "chapter": "a".repeat(257) }),
        json!({ "chapter": "ch\n1.md" }),
        json!({ "chapter": "ch\0.md" }),
        json!({ "chapter": "../secret.md" }),
        json!({ "chapter": "a/b.md" }),
        json!({ "chapter": r"a\b.md" }),
        // invalid text
        json!({ "text": "" }),
        json!({ "text": "   " }),
        json!({ "text": "字".repeat(100_001) }),
        json!({ "text": 42 }),
        // invalid chapterNumber
        json!({ "text": "ok", "chapterNumber": 0 }),
        json!({ "text": "ok", "chapterNumber": -1 }),
        json!({ "text": "ok", "chapterNumber": "1" }),
        json!({ "text": "ok", "chapterNumber": 1.5 }),
    ] {
        let err = GateCheckMechanicalTool
            .call(&ctx, &bad)
            .await
            .expect_err("gate.check_mechanical 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

// ── Round 2 新增工具（context.prepare_write / director.check / outline.write）──

#[test]
fn round2_zero_llm_tools_have_expected_scopes_and_listing() {
    let r = build_registry();
    let privileged = r.privileged_tools();
    let write_like = crate::mcp_server::contains_write_like_tool(&r);
    let list = r.list();
    let listed_names: Vec<&str> = list["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();

    for read_tool in ["context.prepare_write", "director.check"] {
        assert_eq!(
            r.required_scope(read_tool),
            Some(crate::mcp_server::session::SessionScope::Read),
            "{read_tool} 必须只需 Read scope"
        );
        assert!(
            !privileged.contains(&read_tool),
            "{read_tool} 不得进入 privileged 列表"
        );
        assert!(listed_names.contains(&read_tool));
    }

    assert_eq!(
        r.required_scope("outline.write"),
        Some(crate::mcp_server::session::SessionScope::Project),
        "outline.write 必须要求 Project scope"
    );
    assert!(privileged.contains(&"outline.write"));
    assert!(write_like.contains(&"outline.write"));
    assert!(listed_names.contains(&"outline.write"));
    // 安全红线：draft.accept 必须严格要求 SessionScope::Full，绝不对默认/Project 放开
    assert_eq!(
        r.required_scope("draft.accept"),
        Some(crate::mcp_server::session::SessionScope::Full)
    );
    assert!(listed_names.contains(&"draft.accept"));

    // context.prepare_write 的 dimension 不得在 Rust 侧锁死 enum（TS 侧按 SIX_REVIEW_DIMENSION_ORDER 校验），
    // 但 description 与 dimension.description 必须明确列出全部六个键。
    let schema = ContextPrepareWriteTool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));
    assert_eq!(schema["properties"]["dimension"]["type"], json!("string"));
    assert!(schema["properties"]["dimension"].get("enum").is_none());
    let prep_desc = ContextPrepareWriteTool.description();
    let dim_desc = schema["properties"]["dimension"]["description"]
        .as_str()
        .expect("dimension description");
    for key in [
        "thrill",
        "consistency",
        "pacing",
        "character",
        "continuity",
        "pull",
    ] {
        assert!(
            prep_desc.contains(key),
            "description 应含 {key}: {prep_desc}"
        );
        assert!(
            dim_desc.contains(key),
            "dimension.description 应含 {key}: {dim_desc}"
        );
    }
    assert_eq!(
        schema["properties"]["targetChapter"]["maximum"],
        json!(JS_MAX_SAFE_INTEGER)
    );
    assert_eq!(
        schema["properties"]["offset"]["maximum"],
        json!(JS_MAX_SAFE_INTEGER)
    );
    assert!(schema["properties"]["includePlanningView"]["description"]
        .as_str()
        .unwrap()
        .contains("default true"));
}
