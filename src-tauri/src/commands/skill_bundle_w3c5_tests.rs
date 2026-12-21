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

#[test]
fn w3c7_confirm_helper_and_untrusted_label() {
    assert_eq!(
        format_untrusted_bundle_label(None, "/tmp/b.zip"),
        "/tmp/b.zip"
    );
    assert!(confirm_trust_store_mutation_with("t", "m", &mut |_, _| Ok(true)).is_ok());
    let cancelled = match confirm_trust_store_mutation_with("t", "m", &mut |_, _| Ok(false)) {
        Ok(()) => panic!("false confirmation must cancel"),
        Err(e) => e,
    };
    assert!(cancelled.contains("cancelled"), "{cancelled}");
    let propagated =
        match confirm_trust_store_mutation_with("t", "m", &mut |_, _| Err("dialog err".into())) {
            Ok(()) => panic!("prompt error must propagate"),
            Err(e) => e,
        };
    assert_eq!(propagated, "dialog err");
}

#[tokio::test]
async fn w3c7_non_dialog_confirm_and_guard_branches() {
    let _serial = global_test_serial_async().await;
    let (app, _data_guard, install_root) = build_mock_app();
    let ok_confirm = || -> ConfirmFn<'static> { Box::new(|_, _| Box::pin(async { Ok(()) })) };
    let cancel_confirm = || -> ConfirmFn<'static> {
        Box::new(|_, _| Box::pin(async { Err("[skill_bundle] cancelled by test".to_string()) }))
    };

    // add_trusted_publisher: confirmed=false, cancelled confirm, invalid key after approved confirm
    let err_add_unconf = skill_bundle_add_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub1".into(),
        "k1".into(),
        "bad".into(),
        false,
        ok_confirm(),
    )
    .await
    .map(|_| ())
    .expect_err("confirmed=false must fail");
    assert!(
        err_add_unconf.contains("confirmed=true"),
        "{err_add_unconf}"
    );

    let err_add_cancel = skill_bundle_add_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub1".into(),
        "k1".into(),
        "bad".into(),
        true,
        cancel_confirm(),
    )
    .await
    .map(|_| ())
    .expect_err("cancelled confirm must fail");
    assert!(err_add_cancel.contains("cancelled"), "{err_add_cancel}");

    assert!(skill_bundle_add_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub1".into(),
        "k1".into(),
        "not-valid-base64-key".into(),
        true,
        ok_confirm(),
    )
    .await
    .is_err());

    // revoke_trusted_publisher: confirmed=false, cancelled confirm, unknown key after approved confirm
    let err_rev_unconf = skill_bundle_revoke_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub1".into(),
        "k1".into(),
        false,
        ok_confirm(),
    )
    .await
    .map(|_| ())
    .expect_err("confirmed=false must fail");
    assert!(
        err_rev_unconf.contains("confirmed=true"),
        "{err_rev_unconf}"
    );

    let err_rev_cancel = skill_bundle_revoke_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub1".into(),
        "k1".into(),
        true,
        cancel_confirm(),
    )
    .await
    .map(|_| ())
    .expect_err("cancelled revoke must fail");
    assert!(err_rev_cancel.contains("cancelled"), "{err_rev_cancel}");

    assert!(skill_bundle_revoke_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub1".into(),
        "missing".into(),
        true,
        ok_confirm(),
    )
    .await
    .is_err());

    // import_with_confirm: missing bundle fails pre-verify I/O
    let missing_bundle = install_root.join("missing.nbskill.zip");
    assert!(skill_bundle_import_with_confirm(
        app.handle().clone(),
        missing_bundle.to_string_lossy().into_owned(),
        install_root.to_string_lossy().into_owned(),
        true,
        ok_confirm(),
    )
    .await
    .is_err());

    // import_with_confirm: valid exported bundle without sidecar hits pre-verify rejected (L312-319)
    let src_dir = install_root.join("src-skill");
    fs::create_dir_all(src_dir.join("s1")).unwrap();
    fs::write(src_dir.join("s1/skill.md"), b"# Demo\n").unwrap();
    let bundle_path = install_root.join("demo.nbskill.zip");
    export_impl(&["s1".to_string()], &src_dir, &bundle_path).expect("export demo bundle");
    let sidecar_path = PathBuf::from(format!("{}.sha256", bundle_path.display()));
    let _ = fs::remove_file(&sidecar_path);
    let err_pre = skill_bundle_import_with_confirm(
        app.handle().clone(),
        bundle_path.to_string_lossy().into_owned(),
        install_root.to_string_lossy().into_owned(),
        true,
        ok_confirm(),
    )
    .await
    .map(|_| ())
    .expect_err("missing sidecar must trigger pre-verify rejection");
    assert!(err_pre.contains("pre-verify rejected"), "{err_pre}");

    // mark_reviewed & export_declarative reject outside install_root
    let outside = std::env::temp_dir().join(format!(
        "nb-sb-w3c7-outside-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let _ = fs::create_dir_all(&outside);
    let _outside_guard = DirGuard(outside.clone());
    assert!(skill_bundle_mark_reviewed(
        app.handle().clone(),
        outside.to_string_lossy().into_owned(),
        true,
        true,
        None,
    )
    .await
    .is_err());
    assert!(skill_bundle_export_declarative_skill_md(
        app.handle().clone(),
        outside.to_string_lossy().into_owned(),
        install_root.to_string_lossy().into_owned(),
        None,
        None,
    )
    .await
    .is_err());
}
