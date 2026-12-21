// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::skill_bundle_manifest::{
    BundleFileRef, SkillBundleAllowlist, SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION,
};
use crate::tauri_test_harness::global_test_serial;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbinst-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_valid_bundle(dir: &Path, id: &str, version: &str) -> SkillBundleManifest {
    let skill_rel = format!("skills/{id}/skill.md");
    let skill_path = dir.join("skills").join(id).join("skill.md");
    fs::create_dir_all(skill_path.parent().unwrap()).unwrap();
    let content = b"# Installed Skill\n";
    fs::write(&skill_path, content).unwrap();
    let arch = archive::build_manifest(&dir.join(SKILL_BUNDLE_SKILLS_DIR)).unwrap();
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: format!("Name {id}"),
        version: version.to_string(),
        content_hash: arch.content_digest,
        source: "w3c2".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: skill_rel,
            hash: archive::block_hash(content),
            size: content.len() as u64,
        }],
    };
    let encoded = serde_json::to_vec_pretty(&manifest).unwrap();
    fs::write(dir.join(SKILL_BUNDLE_MANIFEST_FILE), encoded).unwrap();
    manifest
}

#[test]
fn path_helpers_and_extract_skill_ids_cover_edge_branches() {
    // paths_overlap: 文件系统根 vs 根
    let fs_root = std::env::temp_dir()
        .ancestors()
        .last()
        .expect("fs root")
        .to_path_buf();
    assert!(paths_overlap(&fs_root, &fs_root));

    // extract_skill_ids_from_manifest: 含空首段与非 skills/ 条目
    let m = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo".to_string(),
        name: "Demo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "sha256:abc".to_string(),
        source: "t".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![
            BundleFileRef {
                path: "skills/".to_string(),
                hash: "h".to_string(),
                size: 0,
            },
            BundleFileRef {
                path: "skills//nested.md".to_string(),
                hash: "h".to_string(),
                size: 0,
            },
            BundleFileRef {
                path: "manifest.json".to_string(),
                hash: "h".to_string(),
                size: 0,
            },
            BundleFileRef {
                path: "skills/alpha/skill.md".to_string(),
                hash: "h".to_string(),
                size: 0,
            },
        ],
    };
    assert_eq!(
        extract_skill_ids_from_manifest(&m),
        vec!["alpha".to_string()]
    );
}

#[test]
fn list_installed_sig_and_mark_reviewed_cover_error_branches() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("list-sig-rev");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // 1) skill_bundle 是普通文件 -> Err
    let file_bundles_root = root.join("as-file");
    fs::create_dir_all(&file_bundles_root).unwrap();
    fs::write(file_bundles_root.join("skill_bundle"), b"x").unwrap();
    assert!(list_installed_impl(&file_bundles_root.to_string_lossy())
        .unwrap_err()
        .contains("is not a directory"));

    // 2) skill_bundle 下含非目录子项 + <id>/ 下含非目录子项 + 损坏包目录（manifest 是目录）
    let bundles_dir = user_assets.join("skill_bundle");
    let id_dir = bundles_dir.join("broken-id");
    let ver_dir = id_dir.join("1.0.0");
    fs::create_dir_all(ver_dir.join(SKILL_BUNDLE_MANIFEST_FILE)).unwrap();
    fs::write(bundles_dir.join("stray-file.txt"), b"skip").unwrap();
    fs::write(id_dir.join("stray-ver.txt"), b"skip").unwrap();
    let listed = list_installed_impl(&user_assets.to_string_lossy()).unwrap();
    assert_eq!(listed.len(), 1);
    assert!(!listed[0].integrity_ok);
    assert_eq!(listed[0].signature_status, "invalid");

    // 3) evaluate_installed_signature: 无签名 / 目录当签名 / 损坏信任库
    let valid_dir = bundles_dir.join("good-id").join("1.0.0");
    fs::create_dir_all(&valid_dir).unwrap();
    let manifest = write_valid_bundle(&valid_dir, "good-id", "1.0.0");
    let raw_m = fs::read(valid_dir.join(SKILL_BUNDLE_MANIFEST_FILE)).unwrap();
    let sha = manifest_sha256_of(&raw_m);

    assert_eq!(
        evaluate_installed_signature(&valid_dir, &manifest, &sha, &[]).signature_status,
        "unsigned"
    );
    fs::create_dir_all(valid_dir.join(SKILL_BUNDLE_SIGNATURE_FILE)).unwrap();
    assert_eq!(
        evaluate_installed_signature(&valid_dir, &manifest, &sha, &[]).signature_status,
        "invalid"
    );
    fs::remove_dir_all(valid_dir.join(SKILL_BUNDLE_SIGNATURE_FILE)).unwrap();
    fs::write(valid_dir.join(SKILL_BUNDLE_SIGNATURE_FILE), b"{bad sig").unwrap();
    let bad_trust = root.join("bad-trust");
    fs::create_dir_all(&bad_trust).unwrap();
    fs::write(
        bad_trust.join(super::super::skill_bundle_manifest::SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        b"{bad trust json",
    )
    .unwrap();
    assert_eq!(
        evaluate_installed_signature(&valid_dir, &manifest, &sha, &[bad_trust.as_path()])
            .signature_status,
        "invalid"
    );

    // 4) mark_reviewed_impl: confirmed=false / 文件当目录 / 收据是目录 / 控制字符备注 / 超长备注 / 撤销不存在收据
    let v_str = valid_dir.to_string_lossy().to_string();
    assert!(mark_reviewed_impl(&v_str, true, false, None)
        .unwrap_err()
        .contains("confirmed=true"));
    let file_target = user_assets.join("not_dir.txt");
    fs::write(&file_target, b"x").unwrap();
    assert!(
        mark_reviewed_impl(&file_target.to_string_lossy(), true, true, None)
            .unwrap_err()
            .contains("not a directory")
    );
    assert!(mark_reviewed_impl(&v_str, true, true, Some("bad\nnote"))
        .unwrap_err()
        .contains("control characters"));
    let too_long = "a".repeat(MAX_REVIEWER_NOTE_CHARS + 1);
    assert!(mark_reviewed_impl(&v_str, true, true, Some(&too_long))
        .unwrap_err()
        .contains("max length"));
    // 撤销不存在的收据（幂等 Ok）
    assert!(mark_reviewed_impl(&v_str, false, true, None).unwrap().ok);
    // 目录当收据文件 -> 拒绝
    let receipt_path = valid_dir.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    fs::create_dir_all(&receipt_path).unwrap();
    assert!(mark_reviewed_impl(&v_str, true, true, None)
        .unwrap_err()
        .contains("not a regular file"));
    fs::remove_dir_all(&receipt_path).unwrap();
    // 正常写入再撤销
    assert!(
        mark_reviewed_impl(&v_str, true, true, Some("looks good"))
            .unwrap()
            .ok
    );
    assert!(mark_reviewed_impl(&v_str, false, true, None).unwrap().ok);
}

#[cfg(unix)]
#[test]
fn unix_unreadable_entries_are_handled_gracefully() {
    use std::os::unix::fs::PermissionsExt;
    struct Restore(PathBuf, u32);
    impl Drop for Restore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }
    let _serial = global_test_serial();
    let dir = DirGuard::new("unix-perm");
    let root = dir.0.clone();
    let bundles_dir = root.join("skill_bundle");
    let id_dir = bundles_dir.join("locked-id");
    fs::create_dir_all(&id_dir).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let orig = fs::metadata(&id_dir).unwrap().permissions().mode();
    fs::set_permissions(&id_dir, fs::Permissions::from_mode(0o000)).unwrap();
    let _r = Restore(id_dir.clone(), orig);
    let listed = list_installed_impl(&root.to_string_lossy()).unwrap();
    assert!(listed.is_empty());
}
