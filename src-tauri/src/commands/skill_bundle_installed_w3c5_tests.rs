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

#[test]
fn w3c6_installed_paths_overlap_extract_ids_and_invalid_paths() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("w3c6-cross");
    let root = dir.0.clone();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // L143: paths_overlap with root paths (empty normalized segments)
    assert!(paths_overlap(Path::new("/"), Path::new("/")));
    assert!(!paths_overlap(Path::new("/"), Path::new("relative")));

    // L167-168: extract_skill_ids_from_manifest ignores empty segment after "skills/"
    let empty_seg_manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "empty-seg".to_string(),
        name: "Empty".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "0".repeat(64),
        source: "w3c6".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: "skills/".to_string(),
            hash: "0".repeat(64),
            size: 0,
        }],
    };
    assert!(extract_skill_ids_from_manifest(&empty_seg_manifest).is_empty());

    // L434: read_fallback_manifest_metadata with invalid JSON manifest.json
    let bad_meta_dir = root.join("bad-meta");
    fs::create_dir_all(&bad_meta_dir).unwrap();
    fs::write(bad_meta_dir.join(SKILL_BUNDLE_MANIFEST_FILE), b"{not-json").unwrap();
    let (id, _name, ver, _hash, sha, count, _ids) =
        read_fallback_manifest_metadata(&bad_meta_dir, "fb-id", "0.1.0");
    assert_eq!(id, "fb-id");
    assert_eq!(ver, "0.1.0");
    assert!(!sha.is_empty());
    assert_eq!(count, 0);

    // L508 & L781: relative paths rejected
    assert!(list_installed_impl_with_trusted_dirs("relative/path", &[]).is_err());
    assert!(mark_reviewed_impl("relative/path", true, true, None).is_err());

    // L799: regular file passed to mark_reviewed_impl
    let reg = root.join("plain.txt");
    fs::write(&reg, b"not-a-dir").unwrap();
    assert!(mark_reviewed_impl(&reg.to_string_lossy(), true, true, None).is_err());

    // Non-directory entries inside skill_bundle/ and skill_bundle/<id>/ are skipped cleanly
    let ua = root.join("ua-skip");
    let sb = ua.join("skill_bundle");
    fs::create_dir_all(sb.join("demo")).unwrap();
    fs::write(sb.join("not-a-dir.txt"), b"skip").unwrap();
    fs::write(sb.join("demo").join("not-a-dir.txt"), b"skip").unwrap();
    let listed = list_installed_impl_with_trusted_dirs(&ua.to_string_lossy(), &[])
        .expect("non-dir entries must be skipped");
    assert!(listed.is_empty());
}

#[cfg(unix)]
#[test]
fn w3c6_unix_installed_permission_and_ancestor_symlink_errors() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestoreVec(Vec<(PathBuf, u32)>);
    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = fs::set_permissions(p, fs::Permissions::from_mode(*m));
            }
        }
    }

    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c6-unix");
    let root = dir.0.clone();
    let outside = root.join("outside");
    fs::create_dir_all(&outside).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let mut restored = ModeRestoreVec(Vec::new());

    // L510: list_installed_impl_with_trusted_dirs rejects symlink ancestor
    let sym_anc = root.join("sym-ua-parent");
    symlink(&outside, &sym_anc).unwrap();
    assert!(
        list_installed_impl_with_trusted_dirs(&sym_anc.join("ua").to_string_lossy(), &[]).is_err()
    );

    // L274: verify_declared_bundle_files fails reading chmod 0o000 declared file
    let ua_ro = root.join("ua-ro").join(".niko-buddy").join("user-assets");
    let pkg = ua_ro.join("skill_bundle").join("s1").join("1.0.0");
    let manifest = seed_bundle(&pkg, "s1", "1.0.0");
    let skill_file = pkg.join("skills/s1/skill.md");
    let orig_f = fs::metadata(&skill_file).unwrap().permissions().mode();
    fs::set_permissions(&skill_file, fs::Permissions::from_mode(0o000)).unwrap();
    restored.0.push((skill_file.clone(), orig_f));
    if fs::read(&skill_file).is_err() {
        let disk_files = vec![
            "manifest.json".to_string(),
            "skills/s1/skill.md".to_string(),
        ];
        assert!(verify_declared_bundle_files(
            &pkg,
            &pkg.join(SKILL_BUNDLE_SKILLS_DIR),
            &manifest,
            &disk_files
        )
        .is_err());
    }
    fs::set_permissions(&skill_file, fs::Permissions::from_mode(orig_f)).unwrap();

    // L389: read_verified_review_receipt fails reading chmod 0o000 receipt file
    let receipt = pkg.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    fs::write(&receipt, b"{}").unwrap();
    let orig_r = fs::metadata(&receipt).unwrap().permissions().mode();
    fs::set_permissions(&receipt, fs::Permissions::from_mode(0o000)).unwrap();
    restored.0.push((receipt.clone(), orig_r));
    if fs::read(&receipt).is_err() {
        assert!(read_verified_review_receipt(&pkg, "s1", "1.0.0", "h", "m").is_err());
    }
    fs::set_permissions(&receipt, fs::Permissions::from_mode(orig_r)).unwrap();
    let _ = fs::remove_file(&receipt);

    // L558: unreadable skill_bundle/<id> dir is skipped cleanly
    let bad_id_dir = ua_ro.join("skill_bundle").join("unreadable-id");
    fs::create_dir_all(&bad_id_dir).unwrap();
    let orig_id = fs::metadata(&bad_id_dir).unwrap().permissions().mode();
    fs::set_permissions(&bad_id_dir, fs::Permissions::from_mode(0o000)).unwrap();
    restored.0.push((bad_id_dir.clone(), orig_id));
    if fs::read_dir(&bad_id_dir).is_err() {
        let listed = list_installed_impl_with_trusted_dirs(&ua_ro.to_string_lossy(), &[])
            .expect("unreadable id dir must be skipped");
        assert!(listed.iter().any(|e| e.id == "s1"));
    }

    // L731: mark_reviewed_impl fails writing receipt when bundle dir is chmod 0o555
    let orig_pkg = fs::metadata(&pkg).unwrap().permissions().mode();
    fs::set_permissions(&pkg, fs::Permissions::from_mode(0o555)).unwrap();
    restored.0.push((pkg.clone(), orig_pkg));
    if fs::write(pkg.join(".probe"), b"x").is_err() {
        let err_l731 = mark_reviewed_impl(&pkg.to_string_lossy(), true, true, Some("note"))
            .expect_err("read-only bundle dir must fail writing receipt");
        assert!(
            err_l731.contains("write review receipt failed"),
            "unexpected err: {err_l731}"
        );
    }
}

#[cfg(unix)]
#[test]
fn w3c7_unix_installed_unreadable_walk_manifest_and_root() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreVec(Vec<(PathBuf, u32)>);
    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = fs::set_permissions(p, fs::Permissions::from_mode(*m));
            }
        }
    }

    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c7-unix");
    let root = dir.0.clone();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let ua = root.join("ua");
    let bundles_root = ua.join("skill_bundle");
    let pkg = bundles_root.join("s1").join("1.0.0");
    let _manifest = seed_bundle(&pkg, "s1", "1.0.0");
    let mut restored = ModeRestoreVec(Vec::new());

    // 1) collect_non_symlink_bundle_files fails walking chmod 0o000 subdir (L200)
    let locked_sub = pkg.join("skills/s1/locked");
    fs::create_dir_all(&locked_sub).unwrap();
    let orig_sub = fs::metadata(&locked_sub).unwrap().permissions().mode();
    fs::set_permissions(&locked_sub, fs::Permissions::from_mode(0o000)).unwrap();
    restored.0.push((locked_sub.clone(), orig_sub));
    if fs::read_dir(&locked_sub).is_err() {
        let err_walk = match collect_non_symlink_bundle_files(&pkg) {
            Ok(_) => panic!("unreadable subdir must fail walk"),
            Err(e) => e,
        };
        assert!(
            err_walk.contains("walk installed bundle failed"),
            "{err_walk}"
        );
    }
    fs::set_permissions(&locked_sub, fs::Permissions::from_mode(orig_sub)).unwrap();
    let _ = fs::remove_dir_all(&locked_sub);

    // 2) read_and_validate_manifest fails reading chmod 0o000 manifest.json (L308)
    let mpath = pkg.join(SKILL_BUNDLE_MANIFEST_FILE);
    let orig_m = fs::metadata(&mpath).unwrap().permissions().mode();
    fs::set_permissions(&mpath, fs::Permissions::from_mode(0o000)).unwrap();
    restored.0.push((mpath.clone(), orig_m));
    if fs::read(&mpath).is_err() {
        let err_m = match read_and_validate_manifest(&pkg) {
            Ok(_) => panic!("unreadable manifest must fail"),
            Err(e) => e,
        };
        assert!(
            err_m.contains("read") && err_m.contains("failed"),
            "{err_m}"
        );
    }
    fs::set_permissions(&mpath, fs::Permissions::from_mode(orig_m)).unwrap();

    // 3) list_installed_impl_with_trusted_dirs fails reading chmod 0o000 skill_bundle/ (L540)
    let orig_root = fs::metadata(&bundles_root).unwrap().permissions().mode();
    fs::set_permissions(&bundles_root, fs::Permissions::from_mode(0o000)).unwrap();
    restored.0.push((bundles_root.clone(), orig_root));
    if fs::read_dir(&bundles_root).is_err() {
        let err_list = match list_installed_impl_with_trusted_dirs(&ua.to_string_lossy(), &[]) {
            Ok(_) => panic!("unreadable skill_bundle dir must fail"),
            Err(e) => e,
        };
        assert!(err_list.contains("read_dir"), "{err_list}");
    }
}
