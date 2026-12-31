// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial_async;
use std::fs;

struct SandboxDirGuard {
    dirs: Vec<PathBuf>,
    _temp_dir: Option<tempfile::TempDir>,
}

impl SandboxDirGuard {
    fn single(path: PathBuf) -> Self {
        Self {
            dirs: vec![path],
            _temp_dir: None,
        }
    }

    fn for_mock_app_with_tempdir<R: tauri::Runtime>(
        app: &tauri::App<R>,
        temp_dir: tempfile::TempDir,
    ) -> Self {
        let mut dirs = Vec::new();
        let resolver = app.path();
        for cand in [
            resolver.app_data_dir().ok(),
            resolver.app_local_data_dir().ok(),
            resolver.app_config_dir().ok(),
            resolver.app_cache_dir().ok(),
            resolver.app_log_dir().ok(),
        ]
        .into_iter()
        .flatten()
        {
            if !dirs.contains(&cand) {
                dirs.push(cand);
            }
        }
        Self {
            dirs,
            _temp_dir: Some(temp_dir),
        }
    }
}

impl Drop for SandboxDirGuard {
    fn drop(&mut self) {
        for dir in &self.dirs {
            for _ in 0..3 {
                if !dir.exists() || fs::remove_dir_all(dir).is_ok() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
    }
}

fn build_mock_app() -> (
    SandboxDirGuard,
    tauri::App<tauri::test::MockRuntime>,
    PathBuf,
) {
    let (temp_dir, app) =
        crate::tauri_test_harness::build_isolated_mock_app("sbw3c5", |builder| builder);
    let sandbox_guard = SandboxDirGuard::for_mock_app_with_tempdir(&app, temp_dir);
    let data_dir = app.path().app_data_dir().expect("app_data_dir");
    let install_root = data_dir.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&install_root).expect("create install_root");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&install_root).expect("grant install_root");
    (sandbox_guard, app, install_root)
}

#[tokio::test]
async fn w3c5_list_installed_rejects_dest_root_traversal() {
    let _serial = global_test_serial_async().await;
    let (_data_guard, app, install_root) = build_mock_app();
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
    let (_data_guard, app, install_root) = build_mock_app();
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
    let _outside_guard = SandboxDirGuard::single(outside.clone());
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

#[test]
fn w3c8_normalize_and_resolve_host_path_helpers() {
    let err_ctrl = normalize_lexical_segments(Path::new("/a/\x07/b"))
        .expect_err("BEL control char must be rejected");
    assert!(err_ctrl.contains("control characters"), "{err_ctrl}");

    let base = std::env::temp_dir().join(format!(
        "nb-sb-w3c8-res-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let host_root = base.join("user-assets");
    let sub = host_root.join("skill_bundle").join("demo").join("1.0.0");
    let outside = base.join("outside");
    fs::create_dir_all(&sub).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let _guard = SandboxDirGuard::single(base.clone());

    // resolve_host_install_dest_root: empty -> host_root, outside -> Err
    assert_eq!(
        resolve_host_install_dest_root(&host_root, "   ").expect("empty resolves to host root"),
        host_root
    );
    let err_outside = resolve_host_install_dest_root(&host_root, &outside.to_string_lossy())
        .expect_err("outside path must be rejected");
    assert!(err_outside.contains("must stay inside"), "{err_outside}");

    // resolve_host_installed_subdir: empty, root itself, valid subdir
    let err_empty_sub =
        resolve_host_installed_subdir(&host_root, "  ").expect_err("empty installed_dir must fail");
    assert!(
        err_empty_sub.contains("must not be empty"),
        "{err_empty_sub}"
    );

    let err_root_sub = resolve_host_installed_subdir(&host_root, &host_root.to_string_lossy())
        .expect_err("host root itself must be rejected as installed_dir");
    assert!(
        err_root_sub.contains("must be a package subdirectory"),
        "{err_root_sub}"
    );

    assert_eq!(
        resolve_host_installed_subdir(&host_root, &sub.to_string_lossy())
            .expect("valid subdir should resolve"),
        sub
    );

    #[cfg(unix)]
    {
        let sym_sub = host_root.join("sym-escape");
        std::os::unix::fs::symlink(&outside, &sym_sub).unwrap();
        let err_sym = resolve_host_install_dest_root(&host_root, &sym_sub.to_string_lossy())
            .expect_err("symlink dest_root must be rejected");
        assert!(err_sym.contains("symlink"), "{err_sym}");
    }
}

#[tokio::test]
async fn w3c8_mock_app_commands_locked_unlocked_confirm_keys_and_export() {
    use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let _serial = global_test_serial_async().await;
    let (_data_guard, app, install_root) = build_mock_app();
    let handle = app.handle().clone();
    let ok_confirm = || -> ConfirmFn<'static> { Box::new(|_, _| Box::pin(async { Ok(()) })) };
    let cancel_confirm = || -> ConfirmFn<'static> {
        Box::new(|_, _| Box::pin(async { Err("[skill_bundle] cancelled by w3c8".to_string()) }))
    };

    let src_dir = install_root.join("src-w3c8");
    fs::create_dir_all(src_dir.join("demo")).unwrap();
    fs::write(
        src_dir.join("demo/skill.md"),
        b"---\nname: demo\ndescription: Demo W3C8 skill\n---\n# Demo\n",
    )
    .unwrap();
    let bundle_path = install_root.join("demo-w3c8.nbskill.zip");
    let bundle_str = bundle_path.to_string_lossy().into_owned();
    let src_str = src_dir.to_string_lossy().into_owned();
    let ua_str = install_root.to_string_lossy().into_owned();

    // 1) Locked rejections for export / verify / list_trusted_publishers
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err_exp = skill_bundle_export(
            vec!["demo".to_string()],
            src_str.clone(),
            bundle_str.clone(),
        )
        .await
        .expect_err("locked export must fail");
        assert!(err_exp.contains("[app_lock]"), "{err_exp}");

        let err_ver = skill_bundle_verify(handle.clone(), bundle_str.clone(), None)
            .await
            .expect_err("locked verify must fail");
        assert!(err_ver.contains("[app_lock]"), "{err_ver}");

        let err_list = skill_bundle_list_trusted_publishers(handle.clone(), None)
            .await
            .expect_err("locked list_trusted_publishers must fail");
        assert!(err_list.contains("[app_lock]"), "{err_list}");

        let err_imp = skill_bundle_import(handle.clone(), bundle_str.clone(), ua_str.clone(), true)
            .await
            .expect_err("locked import must fail before dialog");
        assert!(err_imp.contains("[app_lock]"), "{err_imp}");

        let err_inst = skill_bundle_list_installed(handle.clone(), ua_str.clone())
            .await
            .expect_err("locked list_installed must fail");
        assert!(err_inst.contains("[app_lock]"), "{err_inst}");

        let err_add = skill_bundle_add_trusted_publisher(
            handle.clone(),
            None,
            "pub".into(),
            "k".into(),
            "pk".into(),
            true,
        )
        .await
        .expect_err("locked add_trusted_publisher must fail before dialog");
        assert!(err_add.contains("[app_lock]"), "{err_add}");

        let err_rev = skill_bundle_revoke_trusted_publisher(
            handle.clone(),
            None,
            "pub".into(),
            "k".into(),
            true,
        )
        .await
        .expect_err("locked revoke_trusted_publisher must fail before dialog");
        assert!(err_rev.contains("[app_lock]"), "{err_rev}");

        let err_mark = skill_bundle_mark_reviewed(handle.clone(), ua_str.clone(), true, true, None)
            .await
            .expect_err("locked mark_reviewed must fail");
        assert!(err_mark.contains("[app_lock]"), "{err_mark}");

        let err_decl = skill_bundle_export_declarative_skill_md(
            handle.clone(),
            ua_str.clone(),
            ua_str.clone(),
            None,
            None,
        )
        .await
        .expect_err("locked export_declarative must fail");
        assert!(err_decl.contains("[app_lock]"), "{err_decl}");
    }

    // 2) Unlocked export / verify / list_trusted_publishers
    let exported = skill_bundle_export(vec!["demo".to_string()], src_str, bundle_str.clone())
        .await
        .expect("unlocked export should succeed");
    assert_eq!(exported.id, "demo");

    let verified = skill_bundle_verify(handle.clone(), bundle_str.clone(), None)
        .await
        .expect("unlocked verify should succeed");
    assert!(verified.ok);
    assert_eq!(verified.signature_status, "unsigned");
    assert_eq!(
        format_untrusted_bundle_label(verified.manifest.as_ref(), &bundle_str),
        format!(
            "{}@{}",
            verified.manifest.as_ref().unwrap().id,
            verified.manifest.as_ref().unwrap().version
        )
    );

    let initial_keys = skill_bundle_list_trusted_publishers(handle.clone(), None)
        .await
        .expect("unlocked list_trusted_publishers should succeed");
    assert!(initial_keys.is_empty());

    // 3) Valid unsigned bundle with sidecar: confirm cancel -> Err, confirm ok -> imported
    let err_cancel = skill_bundle_import_with_confirm(
        handle.clone(),
        bundle_str.clone(),
        ua_str.clone(),
        true,
        cancel_confirm(),
    )
    .await
    .expect_err("cancel on unsigned bundle must abort import");
    assert!(err_cancel.contains("cancelled"), "{err_cancel}");

    let imported =
        skill_bundle_import_with_confirm(handle.clone(), bundle_str, ua_str, true, ok_confirm())
            .await
            .expect("approved unsigned import should succeed");
    assert_eq!(imported.signature_status, "unsigned");
    assert_eq!(imported.trust_level, "untrusted");

    // 4) Valid Ed25519 pubkey add & revoke with confirm
    let kp = Ed25519KeyPair::from_seed_unchecked(&[23u8; 32]).expect("ed25519 seed");
    let pk_b64 = BASE64_STANDARD.encode(kp.public_key().as_ref());
    let added = skill_bundle_add_trusted_publisher_with_confirm(
        handle.clone(),
        "pub-w3c8".to_string(),
        "key-1".to_string(),
        pk_b64,
        true,
        ok_confirm(),
    )
    .await
    .expect("add valid ed25519 pubkey should succeed");
    assert!(added
        .iter()
        .any(|k| k.publisher_id == "pub-w3c8" && k.key_id == "key-1" && !k.revoked));

    let revoked = skill_bundle_revoke_trusted_publisher_with_confirm(
        handle.clone(),
        "pub-w3c8".to_string(),
        "key-1".to_string(),
        true,
        ok_confirm(),
    )
    .await
    .expect("revoke existing pubkey should succeed");
    assert!(revoked
        .iter()
        .any(|k| k.publisher_id == "pub-w3c8" && k.key_id == "key-1" && k.revoked));

    // 5) mark_reviewed & export_declarative_skill_md
    let reviewed = skill_bundle_mark_reviewed(
        handle.clone(),
        imported.installed_dir.clone(),
        true,
        true,
        Some("reviewed by w3c8".to_string()),
    )
    .await
    .expect("mark_reviewed should succeed");
    assert_eq!(reviewed.trust_level, "reviewed");

    let decl_dest = std::env::temp_dir().join(format!(
        "nb-decl-w3c8-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&decl_dest).unwrap();
    let _decl_guard = SandboxDirGuard::single(decl_dest.clone());
    crate::fs_scope::grant_dir_subtree(&decl_dest).expect("grant decl_dest");

    let decl_res = skill_bundle_export_declarative_skill_md(
        handle.clone(),
        imported.installed_dir,
        decl_dest.to_string_lossy().into_owned(),
        None,
        Some(true),
    )
    .await
    .expect("export_declarative_skill_md should succeed");
    assert!(decl_res.declarative_only);
    assert_eq!(decl_res.trust_level, "reviewed");

    // 6) Unlocked command wrappers early-fail before native dialog + dialog builder coverage
    assert!(check_native_confirm_approved(true).is_ok());
    assert!(check_native_confirm_approved(false).is_err());
    let (dialog_app, _win) =
        crate::tauri_test_harness::build_mock_app(|b| b.plugin(tauri_plugin_dialog::init()));
    let _dlg = build_warning_confirm_dialog(
        dialog_app.handle(),
        "Confirm",
        "Test warning message".to_string(),
    );
    assert!(skill_bundle_add_trusted_publisher(
        handle.clone(),
        None,
        "pub".into(),
        "k".into(),
        "pk".into(),
        false,
    )
    .await
    .is_err());
    assert!(skill_bundle_revoke_trusted_publisher(
        handle.clone(),
        None,
        "pub".into(),
        "k".into(),
        false
    )
    .await
    .is_err());
    let missing_bundle = install_root.join("missing-unlocked.nbskill.zip");
    assert!(skill_bundle_import(
        handle,
        missing_bundle.to_string_lossy().into_owned(),
        install_root.to_string_lossy().into_owned(),
        true,
    )
    .await
    .is_err());
}
