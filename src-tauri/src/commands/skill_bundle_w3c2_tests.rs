// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::archive;
use crate::canon::export::write_checksum_sidecar;
use crate::commands::skill_bundle_manifest::{
    BundleFileRef, SkillBundleAllowlist, SkillBundleManifest, SKILL_BUNDLE_MANIFEST_FILE,
    SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION, SKILL_BUNDLE_TRUST_UNTRUSTED,
};
use crate::tauri_test_harness::global_test_serial;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::fs;
use std::io::Write;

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
    PathBuf,
) {
    let (temp_dir, app) =
        crate::tauri_test_harness::build_isolated_mock_app("sbw3c2", |builder| builder);
    let sandbox_guard = SandboxDirGuard::for_mock_app_with_tempdir(&app, temp_dir);
    let data_dir = app.path().app_data_dir().expect("app_data_dir");
    let trust_dir = data_dir.join("skill_bundle");
    let install_root = data_dir.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&trust_dir).expect("create trust_dir");
    fs::create_dir_all(&install_root).expect("create install_root");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&install_root).expect("grant install_root");
    (sandbox_guard, app, trust_dir, install_root)
}

fn make_unsigned_bundle(dir: &Path, id: &str, version: &str) -> PathBuf {
    let skills_root = dir.join(format!("src-{id}-{version}"));
    let skill_file = skills_root.join(id).join("skill.md");
    fs::create_dir_all(skill_file.parent().unwrap()).unwrap();
    let content = b"# Demo Skill\n\nHelpful writing rule.\n";
    fs::write(&skill_file, content).unwrap();
    let archive_manifest = archive::build_manifest(&skills_root).unwrap();
    let rel = format!("skills/{id}/skill.md");
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: format!("Skill {id}"),
        version: version.to_string(),
        content_hash: archive_manifest.content_digest,
        source: "w3c2-test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: rel.clone(),
            hash: archive::block_hash(content),
            size: content.len() as u64,
        }],
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();
    let sha = super::super::skill_bundle_manifest::manifest_sha256_of(&manifest_bytes);
    let zip_path = dir.join(format!("{id}-{version}.nbskill.zip"));
    let file = fs::File::create(&zip_path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    writer.start_file(SKILL_BUNDLE_MANIFEST_FILE, opts).unwrap();
    writer.write_all(&manifest_bytes).unwrap();
    writer.start_file(rel, opts).unwrap();
    writer.write_all(content).unwrap();
    writer.finish().unwrap();
    write_checksum_sidecar(&zip_path, &sha).unwrap();
    zip_path
}

#[test]
fn host_dir_and_lexical_segment_helpers_cover_all_branches() {
    let _serial = global_test_serial();
    let (_data_guard, app, trust_dir, install_root) = build_mock_app();
    let handle = app.handle().clone();

    assert_eq!(require_host_trust_dir(&handle).unwrap(), trust_dir);
    assert_eq!(require_host_install_root(&handle).unwrap(), install_root);

    tauri::async_runtime::block_on(async {
        assert_eq!(
            require_unlocked_and_host_trust_dir(&handle).await.unwrap(),
            trust_dir
        );
        assert_eq!(
            require_unlocked_and_host_install_root(&handle)
                .await
                .unwrap(),
            install_root
        );
        let (t, i) = require_unlocked_and_host_dirs(&handle).await.unwrap();
        assert_eq!(t, trust_dir);
        assert_eq!(i, install_root);
    });

    // CurDir / ParentDir / control char
    let cur = normalize_lexical_segments(Path::new("./alpha/./beta")).unwrap();
    assert_eq!(cur.1, vec!["alpha".to_string(), "beta".to_string()]);
    assert!(normalize_lexical_segments(Path::new("alpha/../beta"))
        .unwrap_err()
        .contains("parent traversal"));
    assert!(normalize_lexical_segments(Path::new("alpha/\x01beta"))
        .unwrap_err()
        .contains("control characters"));

    // resolve_host_install_dest_root
    assert_eq!(
        resolve_host_install_dest_root(&install_root, "   ").unwrap(),
        install_root
    );
    let outside = std::env::temp_dir().join("outside-user-assets");
    assert!(
        resolve_host_install_dest_root(&install_root, &outside.to_string_lossy())
            .unwrap_err()
            .contains("must stay inside host user-assets root")
    );
    let inside = install_root.join(".").join("sub");
    assert!(resolve_host_install_dest_root(&install_root, &inside.to_string_lossy()).is_ok());

    // resolve_host_installed_subdir
    assert!(resolve_host_installed_subdir(&install_root, "")
        .unwrap_err()
        .contains("must not be empty"));
    assert!(
        resolve_host_installed_subdir(&install_root, &install_root.to_string_lossy())
            .unwrap_err()
            .contains("must be a package subdirectory")
    );
    let valid_subdir = install_root.join("skill_bundle").join("demo").join("1.0.0");
    assert!(resolve_host_installed_subdir(&install_root, &valid_subdir.to_string_lossy()).is_ok());
}

#[test]
fn with_confirm_and_ipc_commands_cover_approve_reject_and_preverify_paths() {
    let _serial = global_test_serial();
    let (_data_guard, app, _trust_dir, install_root) = build_mock_app();
    let handle = app.handle().clone();
    let work = std::env::temp_dir().join(format!("nb-sb-w3c2-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&work).unwrap();
    let _work_guard = SandboxDirGuard::single(work.clone());
    crate::fs_scope::grant_dir_subtree(&work).expect("grant work");

    let bundle_zip = make_unsigned_bundle(&work, "demo-skill", "1.0.0");
    let bad_zip = work.join("corrupt.nbskill.zip");
    fs::write(&bad_zip, b"not a zip").unwrap();
    let pubkey_b64 = BASE64_STANDARD.encode([7u8; 32]);

    tauri::async_runtime::block_on(async {
        // 1) add_trusted_publisher_with_confirm: confirmed=false, reject, approve
        let err_unconf = skill_bundle_add_trusted_publisher_with_confirm(
            handle.clone(),
            "pub1".into(),
            "k1".into(),
            pubkey_b64.clone(),
            false,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .unwrap_err();
        assert!(err_unconf.contains("confirmed=true"));

        let err_rej = skill_bundle_add_trusted_publisher_with_confirm(
            handle.clone(),
            "pub1".into(),
            "k1".into(),
            pubkey_b64.clone(),
            true,
            Box::new(|_, _| Box::pin(async { Err("user rejected".into()) })),
        )
        .await
        .unwrap_err();
        assert!(err_rej.contains("user rejected"));

        let added = skill_bundle_add_trusted_publisher_with_confirm(
            handle.clone(),
            "pub1".into(),
            "k1".into(),
            pubkey_b64,
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .unwrap();
        assert_eq!(added.len(), 1);

        let listed_pubs = skill_bundle_list_trusted_publishers(handle.clone(), None)
            .await
            .unwrap();
        assert_eq!(listed_pubs.len(), 1);

        // 2) revoke_trusted_publisher_with_confirm: confirmed=false, reject, approve
        assert!(skill_bundle_revoke_trusted_publisher_with_confirm(
            handle.clone(),
            "pub1".into(),
            "k1".into(),
            false,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .unwrap_err()
        .contains("confirmed=true"));

        assert!(skill_bundle_revoke_trusted_publisher_with_confirm(
            handle.clone(),
            "pub1".into(),
            "k1".into(),
            true,
            Box::new(|_, _| Box::pin(async { Err("cancelled".into()) })),
        )
        .await
        .unwrap_err()
        .contains("cancelled"));

        let revoked = skill_bundle_revoke_trusted_publisher_with_confirm(
            handle.clone(),
            "pub1".into(),
            "k1".into(),
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .unwrap();
        assert!(revoked[0].revoked);

        // 3) skill_bundle_verify
        let verified = skill_bundle_verify(
            handle.clone(),
            bundle_zip.to_string_lossy().to_string(),
            None,
        )
        .await
        .unwrap();
        assert!(verified.ok);
        assert_eq!(verified.signature_status, "unsigned");

        // 4) skill_bundle_import_with_confirm: pre-verify err, unsigned reject, unsigned approve
        assert!(skill_bundle_import_with_confirm(
            handle.clone(),
            bad_zip.to_string_lossy().to_string(),
            install_root.to_string_lossy().to_string(),
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .is_err());

        assert!(skill_bundle_import_with_confirm(
            handle.clone(),
            bundle_zip.to_string_lossy().to_string(),
            install_root.to_string_lossy().to_string(),
            true,
            Box::new(|_, _| Box::pin(async { Err("denied unsigned".into()) })),
        )
        .await
        .unwrap_err()
        .contains("denied unsigned"));

        let imported = skill_bundle_import_with_confirm(
            handle.clone(),
            bundle_zip.to_string_lossy().to_string(),
            install_root.to_string_lossy().to_string(),
            true,
            Box::new(|_, _| Box::pin(async { Ok(()) })),
        )
        .await
        .unwrap();
        assert!(imported.ok);
        assert_eq!(imported.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

        // 5) skill_bundle_list_installed + skill_bundle_mark_reviewed + skill_bundle_export_declarative_skill_md
        let installed =
            skill_bundle_list_installed(handle.clone(), install_root.to_string_lossy().to_string())
                .await
                .unwrap();
        assert_eq!(installed.len(), 1);

        let reviewed = skill_bundle_mark_reviewed(
            handle.clone(),
            imported.installed_dir.clone(),
            true,
            true,
            Some("ok by w3c2".into()),
        )
        .await
        .unwrap();
        assert!(reviewed.ok);

        let decl_out = work.join("decl-out");
        fs::create_dir_all(&decl_out).unwrap();
        let decl = skill_bundle_export_declarative_skill_md(
            handle,
            imported.installed_dir,
            decl_out.to_string_lossy().to_string(),
            Some("demo-skill".into()),
            Some(true),
        )
        .await
        .unwrap();
        assert!(decl.ok);
    });
}
