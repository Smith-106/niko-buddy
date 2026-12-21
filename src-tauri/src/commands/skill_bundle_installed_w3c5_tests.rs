// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::skill_bundle_manifest::{
    BundleFileRef, SkillBundleAllowlist, SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION,
};
#[cfg(unix)]
use crate::tauri_test_harness::global_test_serial;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbinst-w3c5-{tag}-{}-{}",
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

fn seed_bundle(dir: &Path, id: &str, version: &str) -> SkillBundleManifest {
    let rel = format!("skills/{id}/skill.md");
    let skill_path = dir.join("skills").join(id).join("skill.md");
    fs::create_dir_all(skill_path.parent().unwrap()).unwrap();
    let content = b"# Skill Body\n";
    fs::write(&skill_path, content).unwrap();
    let arch = archive::build_manifest(&dir.join(SKILL_BUNDLE_SKILLS_DIR)).unwrap();
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: format!("Skill {id}"),
        version: version.to_string(),
        content_hash: arch.content_digest,
        source: "w3c5".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: rel,
            hash: archive::block_hash(content),
            size: content.len() as u64,
        }],
    };
    fs::write(
        dir.join(SKILL_BUNDLE_MANIFEST_FILE),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    manifest
}

#[test]
fn w3c5_revoke_review_receipt_fails_when_receipt_is_directory() {
    let dir = DirGuard::new("revoke-dir");
    let pkg = dir.0.join("pkg");
    seed_bundle(&pkg, "rev", "1.0.0");
    let receipt_path = pkg.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    fs::create_dir_all(&receipt_path).unwrap();

    // L756: fs::remove_file on a directory fails cross-platform (even as root on Linux)
    let err = revoke_review_receipt(&pkg, &receipt_path, display_posix(&receipt_path))
        .map(|_| ())
        .expect_err("directory receipt must fail remove_file");
    assert!(err.contains("remove review receipt"), "{err}");
}

#[cfg(unix)]
#[test]
fn w3c5_unix_installed_bundle_symlinks_enotdir_and_unreadable_paths() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let _serial = global_test_serial();
    let dir = DirGuard::new("unix-inst");
    let root = dir.0.clone();
    let outside = root.join("outside");
    fs::create_dir_all(&outside).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let reg_file = root.join("reg-file");
    fs::write(&reg_file, b"x").unwrap();

    // L83 & L100: assert_no_symlink_in_path_ancestors symlink & ENOTDIR
    let sym_anc = root.join("sym-anc");
    symlink(&outside, &sym_anc).unwrap();
    let err_anc_sym = assert_no_symlink_in_path_ancestors(&sym_anc.join("child"))
        .map(|_| ())
        .expect_err("symlink ancestor must fail");
    assert!(err_anc_sym.contains("symlink"), "{err_anc_sym}");

    let err_anc_enot = assert_no_symlink_in_path_ancestors(&reg_file.join("child"))
        .map(|_| ())
        .expect_err("ENOTDIR ancestor must fail");
    assert!(
        err_anc_enot.contains("failed to inspect path") || err_anc_enot.contains("not a directory"),
        "{err_anc_enot}"
    );

    // L186 & L207: collect_non_symlink_bundle_files symlink root & inner symlink
    let sym_bundle = root.join("sym-bundle");
    symlink(&outside, &sym_bundle).unwrap();
    let err_root_sym = collect_non_symlink_bundle_files(&sym_bundle)
        .map(|_| ())
        .expect_err("symlink bundle dir must fail");
    assert!(err_root_sym.contains("symlink"), "{err_root_sym}");

    let inner_pkg = root.join("inner-pkg");
    seed_bundle(&inner_pkg, "in", "1.0.0");
    symlink(outside.join("x.md"), inner_pkg.join("evil.md")).unwrap();
    let err_inner_sym = collect_non_symlink_bundle_files(&inner_pkg)
        .map(|_| ())
        .expect_err("inner symlink must fail");
    assert!(err_inner_sym.contains("symlink"), "{err_inner_sym}");

    // L366 & L373: read_verified_review_receipt ENOTDIR & symlink
    let err_rec_enot = read_verified_review_receipt(&reg_file, "a", "1.0.0", "h", "m")
        .map(|_| ())
        .expect_err("ENOTDIR receipt must fail");
    assert!(
        err_rec_enot.contains("failed to inspect review receipt"),
        "{err_rec_enot}"
    );

    let rec_sym_pkg = root.join("rec-sym-pkg");
    seed_bundle(&rec_sym_pkg, "rs", "1.0.0");
    symlink(
        outside.join("r.json"),
        rec_sym_pkg.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
    )
    .unwrap();
    let err_rec_sym = read_verified_review_receipt(&rec_sym_pkg, "rs", "1.0.0", "h", "m")
        .map(|_| ())
        .expect_err("symlink receipt must fail");
    assert!(err_rec_sym.contains("symlink"), "{err_rec_sym}");

    // L524: list_installed_impl_with_trusted_dirs symlink skill_bundle dir
    let ua_sym = root.join("ua-sym").join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&ua_sym).unwrap();
    symlink(&outside, ua_sym.join("skill_bundle")).unwrap();
    let err_list_sym = list_installed_impl_with_trusted_dirs(&ua_sym.to_string_lossy(), &[])
        .map(|_| ())
        .expect_err("symlink skill_bundle must fail list");
    assert!(err_list_sym.contains("symlink"), "{err_list_sym}");

    // L812: mark_reviewed_impl symlink receipt path
    let ua_rec = root.join("ua-rec").join(".niko-buddy").join("user-assets");
    let pkg_rec = ua_rec.join("skill_bundle").join("demo").join("1.0.0");
    seed_bundle(&pkg_rec, "demo", "1.0.0");
    symlink(
        outside.join("r.json"),
        pkg_rec.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
    )
    .unwrap();
    let err_mark_sym = mark_reviewed_impl(&pkg_rec.to_string_lossy(), true, true, None)
        .map(|_| ())
        .expect_err("symlink receipt must fail mark_reviewed");
    assert!(err_mark_sym.contains("symlink"), "{err_mark_sym}");

    // Non-root chmod tests: L470-471 (unreadable signature.json) & L517 (unsearchable root)
    let sig_pkg = root.join("sig-pkg");
    let sig_manifest = seed_bundle(&sig_pkg, "sig", "1.0.0");
    let sig_path = sig_pkg.join(SKILL_BUNDLE_SIGNATURE_FILE);
    fs::write(&sig_path, b"{}").unwrap();
    let sig_orig = fs::metadata(&sig_path).unwrap().permissions().mode();
    fs::set_permissions(&sig_path, fs::Permissions::from_mode(0o000)).unwrap();
    let _r1 = ModeRestore(sig_path.clone(), sig_orig);
    if fs::read(&sig_path).is_err() {
        let outcome = evaluate_installed_signature(&sig_pkg, &sig_manifest, "00", &[]);
        assert_eq!(outcome.signature_status, "invalid");
        assert!(!outcome.publisher_verified);
    }

    let locked_ua = root.join("locked-ua");
    fs::create_dir_all(&locked_ua).unwrap();
    let ua_orig = fs::metadata(&locked_ua).unwrap().permissions().mode();
    fs::set_permissions(&locked_ua, fs::Permissions::from_mode(0o000)).unwrap();
    let _r2 = ModeRestore(locked_ua.clone(), ua_orig);
    if fs::symlink_metadata(locked_ua.join("skill_bundle")).is_err() {
        let err_l517 = list_installed_impl_with_trusted_dirs(&locked_ua.to_string_lossy(), &[])
            .map(|_| ())
            .expect_err("unsearchable dest_root must fail inspect skill_bundle");
        assert!(err_l517.contains("failed to inspect"), "{err_l517}");
    }
}
