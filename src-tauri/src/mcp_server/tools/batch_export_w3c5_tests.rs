// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use super::*;
use crate::canon::export_types::CanonExportResult;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-batch-export-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn ctx_with_project(project_path: String) -> ToolContext {
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().expect("id").to_string();
        let outcome = match payload["op"].as_str() {
            Some("project") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": project_path })),
                error: None,
            },
            other => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("unexpected op: {other:?}")),
            },
        };
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));
    ctx
}

#[tokio::test]
async fn w3c5_execute_export_run_with_happy_path_and_error_branches() {
    let tmp = TempDirGuard::new("run");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let exports_dir = root.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");
    let ctx = ctx_with_project(root.to_string_lossy().into_owned());

    // Happy path with explicit relative output path and passphrase
    let out = execute_export_run_with(
        &ctx,
        &json!({ "outputZipPath": "snap/backup.zip", "passphrase": "secret" }),
        Box::new(|req| {
            Box::pin(async move {
                assert!(req.output_zip_path.ends_with("backup.zip"));
                assert_eq!(req.passphrase.as_deref(), Some("secret"));
                Ok(CanonExportResult {
                    success: true,
                    warnings: Vec::new(),
                    file_count: 3,
                    total_size: 1024,
                    checksum_sha256: Some("abc".to_string()),
                    sidecar_path: Some("backup.zip.sha256".to_string()),
                    error: None,
                })
            })
        }),
    )
    .await
    .expect("execute_export_run_with ok");
    assert_eq!(out["success"], true);
    assert_eq!(out["fileCount"], 3);

    // Invalid args
    let bad_args = execute_export_run_with(
        &ctx,
        &json!({ "outputZipPath": 42 }),
        Box::new(|_| Box::pin(async { Err("must not run".to_string()) })),
    )
    .await
    .expect_err("invalid args must fail");
    assert_eq!(bad_args.code, INVALID_PARAMS);

    // Project path bridge failure
    let err_ctx = ToolContext::for_test();
    let no_app = execute_export_run_with(
        &err_ctx,
        &json!({}),
        Box::new(|_| Box::pin(async { Err("must not run".to_string()) })),
    )
    .await
    .expect_err("missing app must fail");
    assert_eq!(no_app.code, INTERNAL_ERROR);

    // Path sandbox rejection inside spawn_blocking
    let bad_path = execute_export_run_with(
        &ctx,
        &json!({ "outputZipPath": "../escape.zip" }),
        Box::new(|_| Box::pin(async { Err("must not run".to_string()) })),
    )
    .await
    .expect_err("escape path must fail");
    assert_eq!(bad_path.code, INVALID_PARAMS);

    // Exporter returns Err
    let run_err = execute_export_run_with(
        &ctx,
        &json!({}),
        Box::new(|_| Box::pin(async { Err("zip boom".to_string()) })),
    )
    .await
    .expect_err("exporter error must propagate");
    assert_eq!(run_err.code, INTERNAL_ERROR);
    assert!(run_err.message.contains("zip boom"));

    // Exporter returns success=false
    let cancelled = execute_export_run_with(
        &ctx,
        &json!({}),
        Box::new(|_| {
            Box::pin(async {
                Ok(CanonExportResult {
                    success: false,
                    warnings: Vec::new(),
                    file_count: 0,
                    total_size: 0,
                    checksum_sha256: None,
                    sidecar_path: None,
                    error: Some("user cancelled".to_string()),
                })
            })
        }),
    )
    .await
    .expect_err("success=false must map to ToolError");
    assert_eq!(cancelled.code, INTERNAL_ERROR);
    assert!(cancelled.message.contains("user cancelled"));
}

#[cfg(unix)]
#[test]
fn w3c6_unix_batch_export_permission_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c6-perm");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let backups = root.join("backups");
    let exports_dir = backups.join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");

    // L417-418: chmod 0o600 on exports_dir blocks symlink_metadata of target zip (non-root).
    let exports_mode = std::fs::metadata(&exports_dir)
        .expect("meta")
        .permissions()
        .mode();
    let exports_guard = RestoreMode(exports_dir.clone(), exports_mode);
    std::fs::set_permissions(&exports_dir, std::fs::Permissions::from_mode(0o600))
        .expect("chmod 600");
    let candidate = exports_dir.join("out.zip");
    if std::fs::symlink_metadata(&candidate).is_err() {
        assert_eq!(
            verify_export_target_filename_and_freshness(&candidate)
                .expect_err("eacces must fail")
                .code,
            INTERNAL_ERROR
        );
    }
    drop(exports_guard);

    // L199 & L293: chmod 0o600 on backups blocks symlink_metadata of child dirs (non-root).
    let backups_mode = std::fs::metadata(&backups)
        .expect("meta")
        .permissions()
        .mode();
    let _backups_guard = RestoreMode(backups.clone(), backups_mode);
    std::fs::set_permissions(&backups, std::fs::Permissions::from_mode(0o600)).expect("chmod 600");
    if std::fs::symlink_metadata(&exports_dir).is_err() {
        assert_eq!(
            verify_controlled_subdir_chain(
                &root,
                &[
                    std::ffi::OsStr::new("backups"),
                    std::ffi::OsStr::new("exports"),
                ],
            )
            .expect_err("chain eacces must fail")
            .code,
            INTERNAL_ERROR
        );
        let deep = exports_dir.join("sub").join("out.zip");
        let deep_str = deep.to_string_lossy().to_string();
        assert_eq!(
            resolve_absolute_export_path(&root, &exports_dir, &deep_str, &deep)
                .expect_err("abs eacces must fail")
                .code,
            INTERNAL_ERROR
        );
    }
}
