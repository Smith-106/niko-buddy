// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial_async;
use std::fs;

struct DirGuard(PathBuf);

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn build_mock_app() -> (tauri::App<tauri::test::MockRuntime>, DirGuard, PathBuf) {
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.sbw3c5.{}",
        uuid::Uuid::new_v4().simple()
    );
    let app = tauri::test::mock_builder()
        .build(ctx)
        .expect("build mock app");
    let data_dir = app.path().app_data_dir().expect("app_data_dir");
    let install_root = data_dir.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&install_root).expect("create install_root");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&install_root).expect("grant install_root");
    (app, DirGuard(data_dir), install_root)
}

#[tokio::test]
async fn w3c5_list_installed_rejects_dest_root_traversal() {
    let _serial = global_test_serial_async().await;
    let (app, _data_guard, install_root) = build_mock_app();
    let bad_dest = format!("{}/../escape", install_root.display());
    let err = skill_bundle_list_installed(app.handle().clone(), bad_dest)
        .await
        .map(|_| ())
        .expect_err("parent traversal dest_root must be rejected");
    assert!(
        err.contains("parent traversal") || err.contains("must stay inside"),
        "{err}"
    );
}
