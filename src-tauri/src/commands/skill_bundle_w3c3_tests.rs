// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::skill_bundle_manifest::{
    SkillBundleAllowlist, SkillBundleManifest, SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION,
    SKILL_BUNDLE_TRUST_UNTRUSTED,
};
use crate::tauri_test_harness::global_test_serial;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::fs;

struct DirGuard(PathBuf);

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn build_mock_app() -> (
    tauri::App<tauri::test::MockRuntime>,
    DirGuard,
    PathBuf,
    PathBuf,
) {
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.sbw3c3.{}",
        uuid::Uuid::new_v4().simple()
    );
    let app = tauri::test::mock_builder()
        .build(ctx)
        .expect("build mock app");
    let data_dir = app.path().app_data_dir().expect("app_data_dir");
    let trust_dir = data_dir.join("skill_bundle");
    let install_root = data_dir.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&trust_dir).expect("create trust_dir");
    fs::create_dir_all(&install_root).expect("create install_root");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&install_root).expect("grant install_root");
    (app, DirGuard(data_dir), trust_dir, install_root)
}

#[test]
fn w3c3_confirm_trust_store_mutation_with_dyn_fnmut_seam() {
    let mut seen = Vec::new();
    confirm_trust_store_mutation_with("T1", "M1", &mut |t, m| {
        seen.push((t.to_string(), m.to_string()));
        Ok(true)
    })
    .expect("approved=true must return Ok(())");
    assert_eq!(seen, vec![("T1".to_string(), "M1".to_string())]);

    let err_cancelled = confirm_trust_store_mutation_with("T2", "M2", &mut |_, _| Ok(false))
        .expect_err("approved=false must fail closed");
    assert!(err_cancelled.contains("user cancelled"), "{err_cancelled}");

    let err_prompt =
        confirm_trust_store_mutation_with("T3", "M3", &mut |_, _| Err("prompt failure".into()))
            .expect_err("prompt Err must propagate");
    assert_eq!(err_prompt, "prompt failure");
}

#[test]
fn w3c3_format_untrusted_bundle_label_handles_some_and_none() {
    assert_eq!(
        format_untrusted_bundle_label(None, "/tmp/demo.nbskill.zip"),
        "/tmp/demo.nbskill.zip"
    );
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo-id".to_string(),
        name: "Demo".to_string(),
        version: "2.3.4".to_string(),
        content_hash: "sha256:00".to_string(),
        source: "test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![],
    };
    assert_eq!(
        format_untrusted_bundle_label(Some(&manifest), "/tmp/demo.nbskill.zip"),
        "demo-id@2.3.4"
    );
}

#[test]
fn w3c3_locked_app_rejects_skill_bundle_entry_points() {
    let _serial = global_test_serial();
    let (app, _data_guard, _trust_dir, install_root) = build_mock_app();
    let handle = app.handle().clone();
    let pk = BASE64_STANDARD.encode([9u8; 32]);
    let root_str = install_root.to_string_lossy().to_string();

    tauri::async_runtime::block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(require_unlocked_and_host_trust_dir(&handle).await.is_err());
        assert!(require_unlocked_and_host_install_root(&handle)
            .await
            .is_err());
        assert!(require_unlocked_and_host_dirs(&handle).await.is_err());
        assert!(
            skill_bundle_verify(handle.clone(), "/tmp/a.zip".into(), None)
                .await
                .is_err()
        );
        assert!(
            skill_bundle_list_installed(handle.clone(), root_str.clone())
                .await
                .is_err()
        );
        assert!(skill_bundle_list_trusted_publishers(handle.clone(), None)
            .await
            .is_err());
        assert!(skill_bundle_import_with_confirm(
            handle.clone(),
            "/tmp/a.zip".into(),
            root_str.clone(),
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .is_err());
        assert!(skill_bundle_add_trusted_publisher_with_confirm(
            handle.clone(),
            "pub".into(),
            "k".into(),
            pk,
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .is_err());
        assert!(skill_bundle_revoke_trusted_publisher_with_confirm(
            handle.clone(),
            "pub".into(),
            "k".into(),
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .is_err());
        assert!(
            skill_bundle_mark_reviewed(handle.clone(), root_str.clone(), true, true, None,)
                .await
                .is_err()
        );
        assert!(skill_bundle_export_declarative_skill_md(
            handle,
            root_str,
            "/tmp/out".into(),
            None,
            Some(false),
        )
        .await
        .is_err());
    });
}

#[cfg(unix)]
#[test]
fn w3c3_unix_resolve_host_dest_rejects_symlink() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let (_app, _data_guard, _trust_dir, install_root) = build_mock_app();
    let outside =
        std::env::temp_dir().join(format!("nb-sb-w3c3-out-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&outside).unwrap();
    let _out_guard = DirGuard(outside.clone());

    let sym = install_root.join("sym_sub");
    symlink(&outside, &sym).unwrap();
    let err = resolve_host_install_dest_root(&install_root, &sym.to_string_lossy())
        .expect_err("symlink dest_root must fail");
    assert!(err.contains("symlink"), "{err}");

    let err_sub = resolve_host_installed_subdir(&install_root, &sym.to_string_lossy())
        .expect_err("symlink installed_dir must fail");
    assert!(err_sub.contains("symlink"), "{err_sub}");
}
