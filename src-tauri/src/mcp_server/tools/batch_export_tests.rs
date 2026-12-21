// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::export::CanonExportResult;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};

#[test]
fn def_w2_061_chapter_batch_rejects_non_string_workflow_mode() {
    for bad in [
        json!(123),
        json!(true),
        json!(["strict"]),
        json!({"m": "fast"}),
    ] {
        let top_err = parse_chapter_batch_requests(&json!({
            "requests": [{ "userRequest": "write ch1" }],
            "workflowMode": bad,
        }))
        .expect_err("non-string top-level workflowMode must fail");
        assert_eq!(top_err.code, INVALID_PARAMS);

        let item_err = parse_chapter_batch_requests(&json!({
            "requests": [{ "userRequest": "write ch1", "workflowMode": bad }],
        }))
        .expect_err("non-string item workflowMode must fail");
        assert_eq!(item_err.code, INVALID_PARAMS);
    }

    // Absent or explicit null falls back cleanly to default.
    let ok_null = parse_chapter_batch_requests(&json!({
        "requests": [{ "userRequest": "write ch1", "workflowMode": null }],
        "workflowMode": null,
    }))
    .expect("null workflowMode falls back to default");
    assert_eq!(ok_null.len(), 1);
    assert!(ok_null[0].get("workflowMode").is_none());

    let inherited = parse_chapter_batch_requests(&json!({
        "requests": [{ "userRequest": "write ch1", "workflowMode": null }],
        "workflowMode": "strict",
    }))
    .expect("null item workflowMode inherits top-level default");
    assert_eq!(inherited[0]["workflowMode"], json!("strict"));
}

#[test]
fn def_w2_062_export_run_returns_error_when_export_not_successful() {
    let cancelled = CanonExportResult {
        success: false,
        warnings: vec![],
        file_count: 0,
        total_size: 0,
        checksum_sha256: None,
        sidecar_path: None,
        error: Some("用户取消导出".to_string()),
    };
    let err = format_export_run_result("/proj/backups/exports/missing.zip", cancelled)
        .expect_err("cancelled export must return ToolError (isError=true)");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("用户取消导出"), "{}", err.message);

    let unknown_fail = CanonExportResult {
        success: false,
        warnings: vec![],
        file_count: 0,
        total_size: 0,
        checksum_sha256: None,
        sidecar_path: None,
        error: None,
    };
    let fallback_err = format_export_run_result("/proj/backups/exports/missing.zip", unknown_fail)
        .expect_err("failed export without message must still return ToolError");
    assert_eq!(fallback_err.code, INTERNAL_ERROR);
    assert!(fallback_err.message.contains("导出已取消或未成功完成"));

    let ok_res = CanonExportResult {
        success: true,
        warnings: vec!["w1".to_string()],
        file_count: 4,
        total_size: 1024,
        checksum_sha256: Some("abc".to_string()),
        sidecar_path: Some("/proj/backups/exports/ok.zip.sha256".to_string()),
        error: None,
    };
    let payload = format_export_run_result("/proj/backups/exports/ok.zip", ok_res)
        .expect("successful export returns payload");
    assert_eq!(payload["success"], json!(true));
    assert_eq!(payload["zipPath"], json!("/proj/backups/exports/ok.zip"));
    assert_eq!(payload["fileCount"], json!(4));
}

use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::BridgeOutcome;

struct TempExportProj(PathBuf);

impl TempExportProj {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-batch-exp-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempExportProj {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn be_mock_bridge_ctx<F>(handler: F) -> ToolContext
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

#[tokio::test]
async fn coverage_chapter_batch_validation_metadata_and_call() {
    assert!(!ChapterBatchTool.name().is_empty());
    assert!(!ChapterBatchTool.description().is_empty());
    assert_eq!(ChapterBatchTool.input_schema()["type"], "object");
    assert_eq!(ChapterBatchTool.required_scope(), SessionScope::Project);

    assert!(!ExportRunTool.name().is_empty());
    assert!(!ExportRunTool.description().is_empty());
    assert_eq!(ExportRunTool.input_schema()["type"], "object");
    assert_eq!(ExportRunTool.required_scope(), SessionScope::Project);

    // requests validation errors
    assert!(parse_chapter_batch_requests(&json!({})).is_err());
    assert!(parse_chapter_batch_requests(&json!({ "requests": [] })).is_err());
    let too_many: Vec<Value> = (0..=MAX_BATCH_CHAPTERS)
        .map(|i| json!({ "userRequest": format!("ch {i}") }))
        .collect();
    assert!(parse_chapter_batch_requests(&json!({ "requests": too_many })).is_err());
    assert!(
        parse_chapter_batch_requests(&json!({ "requests": [{ "userRequest": "  " }] })).is_err()
    );
    assert!(parse_chapter_batch_requests(&json!({
        "requests": [{ "userRequest": "ch 1", "chapterNumber": 0 }]
    }))
    .is_err());
    assert!(parse_chapter_batch_requests(&json!({
        "requests": [{ "userRequest": "ch 1", "chapterNumber": "bad" }]
    }))
    .is_err());

    let ctx = be_mock_bridge_ctx(|op, _payload| match op {
        "pipeline-start-batch" => Ok(json!({ "tasks": ["t1"], "started": 1 })),
        other => Err(format!("unexpected op: {other}")),
    });
    let res = ChapterBatchTool
        .call(
            &ctx,
            &json!({
                "requests": [{ "userRequest": "ch 1", "chapterNumber": 1, "workflowMode": "fast" }]
            }),
        )
        .await
        .unwrap();
    assert_eq!(res["started"], 1);

    let err_ctx = be_mock_bridge_ctx(|_op, _payload| Err("bridge down".to_string()));
    assert_eq!(
        ChapterBatchTool
            .call(
                &err_ctx,
                &json!({ "requests": [{ "userRequest": "ch 1" }] })
            )
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // ExportRunTool fails fast when app is None
    assert_eq!(
        ExportRunTool.call(&ctx, &json!({})).await.unwrap_err().code,
        INTERNAL_ERROR
    );
}

#[test]
fn coverage_export_path_validation_and_sandbox_guards() {
    let proj = TempExportProj::new("sandbox");
    let exports_dir = proj.0.join("backups").join("exports");

    // Default generated path
    let default_path = resolve_controlled_export_path(&proj.0, None).unwrap();
    assert!(default_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .ends_with(".zip"));

    // Valid relative & nested path
    let rel = resolve_controlled_export_path(&proj.0, Some("sub/backup.zip")).unwrap();
    assert!(rel.ends_with("backup.zip"));

    // Relative with no valid filename
    assert!(resolve_controlled_export_path(&proj.0, Some(".")).is_err());

    // Valid absolute path inside backups/exports (even before dir exists)
    let abs_ok = exports_dir.join("nested").join("abs.zip");
    let resolved_abs =
        resolve_controlled_export_path(&proj.0, Some(&abs_ok.to_string_lossy())).unwrap();
    assert!(resolved_abs.ends_with("abs.zip"));

    // Invalid raw inputs
    for bad in [
        "bad\nname.zip",
        "dir/",
        "dir\\",
        "../escape.zip",
        "a/../b.zip",
        "CON.zip",
        "notzip.txt",
        ".zip",
    ] {
        assert!(
            resolve_controlled_export_path(&proj.0, Some(bad)).is_err(),
            "expected error for {bad}"
        );
    }
    #[cfg(windows)]
    {
        assert!(resolve_controlled_export_path(&proj.0, Some(r"\half\rel.zip")).is_err());
        assert!(resolve_controlled_export_path(&proj.0, Some("a:stream.zip")).is_err());
    }

    // Outside project and wrong subdir inside project
    let outside = TempExportProj::new("outside");
    assert!(resolve_controlled_export_path(
        &proj.0,
        Some(&outside.0.join("out.zip").to_string_lossy())
    )
    .is_err());
    assert!(resolve_controlled_export_path(
        &proj.0,
        Some(&proj.0.join("other/out.zip").to_string_lossy())
    )
    .is_err());

    // Existing .zip and existing .zip.sha256 sidecar must not be overwritten
    std::fs::create_dir_all(&exports_dir).unwrap();
    let existing_zip = exports_dir.join("taken.zip");
    std::fs::write(&existing_zip, b"zip").unwrap();
    assert!(resolve_controlled_export_path(&proj.0, Some("taken.zip")).is_err());

    let sidecar_only = exports_dir.join("sidecar.zip");
    std::fs::write(crate::canon::export::sidecar_path(&sidecar_only), b"sha").unwrap();
    assert!(resolve_controlled_export_path(&proj.0, Some("sidecar.zip")).is_err());

    // Regular file blocking backups/exports chain
    let file_parent = exports_dir.join("blocker");
    std::fs::write(&file_parent, b"file").unwrap();
    assert!(resolve_controlled_export_path(&proj.0, Some("blocker/out.zip")).is_err());
    assert!(resolve_controlled_export_path(
        &proj.0,
        Some(&file_parent.join("out.zip").to_string_lossy())
    )
    .is_err());
}

#[cfg(unix)]
#[test]
fn coverage_export_path_unix_symlink_rejected() {
    use std::os::unix::fs::symlink;

    let proj = TempExportProj::new("unix-sym");
    let exports_dir = proj.0.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).unwrap();
    let outside = TempExportProj::new("unix-out");
    let sym = exports_dir.join("sym-dir");
    symlink(&outside.0, &sym).unwrap();
    assert!(resolve_controlled_export_path(&proj.0, Some("sym-dir/out.zip")).is_err());
    assert!(
        resolve_controlled_export_path(&proj.0, Some(&sym.join("out.zip").to_string_lossy()))
            .is_err()
    );

    // Self-referential symlink inside project root triggers walk_canon == root && parent starts_with(root)
    let self_link = proj.0.join("self_root");
    symlink(&proj.0, &self_link).unwrap();
    let self_target = self_link.join("backups").join("exports").join("out.zip");
    assert!(resolve_controlled_export_path(&proj.0, Some(&self_target.to_string_lossy())).is_err());

    // Non-UTF8 filename rejected cleanly by verify_export_target_filename_and_freshness
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let non_utf8 = exports_dir.join(OsStr::from_bytes(b"bad-\xff.zip"));
    assert!(verify_export_target_filename_and_freshness(&non_utf8).is_err());

    // ENOTDIR inside resolve_absolute_export_path
    let blocker = exports_dir.join("regular-blocker");
    std::fs::write(&blocker, b"x").unwrap();
    assert!(resolve_controlled_export_path(
        &proj.0,
        Some(&blocker.join("nested").join("out.zip").to_string_lossy())
    )
    .is_err());
}

#[test]
fn w3b_parse_export_run_args_and_extra_validation() {
    assert_eq!(parse_export_run_args(&json!({})).unwrap(), (None, None));
    assert_eq!(
        parse_export_run_args(&json!({ "outputZipPath": null, "passphrase": null })).unwrap(),
        (None, None)
    );
    assert_eq!(
        parse_export_run_args(&json!({ "outputZipPath": "a.zip", "passphrase": "" })).unwrap(),
        (Some("a.zip"), None)
    );
    assert_eq!(
        parse_export_run_args(&json!({ "outputZipPath": "a.zip", "passphrase": "secret" }))
            .unwrap(),
        (Some("a.zip"), Some("secret".to_string()))
    );
    assert_eq!(
        parse_export_run_args(&json!({ "outputZipPath": 123 }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        parse_export_run_args(&json!({ "passphrase": false }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}

#[test]
fn w3c_batch_export_curdir_missing_root_and_tool_missing_app() {
    struct W3cDir(PathBuf);
    impl W3cDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "nb-w3c-bexp-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for W3cDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let proj = W3cDir::new("curdir");
    let exports_dir = proj.0.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).unwrap();

    // Missing / regular-file project root rejected cleanly.
    let missing_proj = proj.0.join("does-not-exist");
    assert!(resolve_controlled_export_path(&missing_proj, None).is_err());
    let file_proj = proj.0.join("not-a-dir.txt");
    std::fs::write(&file_proj, b"x").unwrap();
    assert!(resolve_controlled_export_path(&file_proj, None).is_err());

    // Relative path with CurDir segments normalized cleanly.
    let cur_ok = resolve_controlled_export_path(&proj.0, Some("./nested/ok.zip"))
        .expect("curdir relative zip ok");
    assert!(cur_ok.ends_with("ok.zip"));

    // Empty relative name / traversal / invalid extension rejected.
    for bad in [".", "./", "../escape.zip", "bad.txt", "nested/bad.tar"] {
        assert!(
            resolve_controlled_export_path(&proj.0, Some(bad)).is_err(),
            "{bad}"
        );
    }

    // ExportRunTool::call without AppHandle returns INTERNAL_ERROR cleanly.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let ctx = ToolContext::for_test();
        let err = ExportRunTool
            .call(&ctx, &json!({ "outputZipPath": "out.zip" }))
            .await
            .expect_err("missing app handle");
        assert_eq!(err.code, INTERNAL_ERROR);
    });
}

#[cfg(unix)]
#[test]
fn w3c_batch_export_unix_symlink_chain_and_enotdir() {
    use std::os::unix::fs::symlink;

    struct W3cDir(PathBuf);
    impl W3cDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "nb-w3c-bexp-unix-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for W3cDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let proj = W3cDir::new("proj");
    let outside = W3cDir::new("out");
    let backups = proj.0.join("backups");
    std::fs::create_dir_all(&backups).unwrap();
    let link_exports = backups.join("exports");
    symlink(&outside.0, &link_exports).unwrap();

    // Symlinked exports dir rejected cleanly.
    assert!(resolve_controlled_export_path(&proj.0, Some("a.zip")).is_err());

    // ENOTDIR inside verify_controlled_subdir_chain when parent is a regular file.
    let proj2 = W3cDir::new("enotdir");
    let file_backups = proj2.0.join("backups");
    std::fs::write(&file_backups, b"not-a-dir").unwrap();
    assert!(verify_controlled_subdir_chain(
        &std::fs::canonicalize(&proj2.0).unwrap(),
        &[
            std::ffi::OsStr::new("backups"),
            std::ffi::OsStr::new("exports"),
        ],
    )
    .is_err());
}
