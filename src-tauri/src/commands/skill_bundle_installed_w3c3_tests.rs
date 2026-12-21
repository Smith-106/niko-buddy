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
            "niko-sbinst-w3c3-{tag}-{}-{}",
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
        source: "w3c3".to_string(),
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
fn w3c3_validate_clean_abs_path_and_ancestor_checks() {
    assert!(validate_clean_abs_path("a\0b", "p").is_err());
    assert!(validate_clean_abs_path("a\nb", "p").is_err());
    assert!(validate_clean_abs_path("   ", "p").is_err());
    assert!(validate_clean_abs_path("/a/../b", "p").is_err());
    assert!(validate_clean_abs_path("relative/path", "p").is_err());

    let dir = DirGuard::new("anc");
    let blocker = dir.0.join("file.txt");
    fs::write(&blocker, b"x").unwrap();
    let err = assert_no_symlink_in_path_ancestors(&blocker.join("child"))
        .expect_err("file ancestor must fail");
    assert!(
        err.to_ascii_lowercase().contains("not a directory"),
        "{err}"
    );
}

#[test]
fn w3c3_verify_installed_bundle_dir_and_receipt_guards() {
    let dir = DirGuard::new("verify-dir");

    // 1) File as installed_dir
    let as_file = dir.0.join("file-bundle");
    fs::write(&as_file, b"x").unwrap();
    assert!(verify_installed_bundle_dir(&as_file)
        .err()
        .expect("file must fail")
        .contains("is not a directory"));

    // 2) Undeclared file in bundle
    let b1 = dir.0.join("undeclared");
    seed_bundle(&b1, "u1", "1.0.0");
    fs::write(b1.join("skills/u1/extra.md"), b"sneaky").unwrap();
    assert!(verify_installed_bundle_dir(&b1)
        .err()
        .expect("undeclared file must fail")
        .contains("undeclared file rejected"));

    // 3) Forbidden hooks.json on disk
    let b2 = dir.0.join("hooks");
    seed_bundle(&b2, "h1", "1.0.0");
    fs::write(b2.join("skills/h1/hooks.json"), b"{}").unwrap();
    assert!(verify_installed_bundle_dir(&b2)
        .err()
        .expect("hooks.json must fail")
        .contains("forbidden executable or hooks entry"));

    // 4) Hash mismatch
    let b3 = dir.0.join("tampered");
    let m3 = seed_bundle(&b3, "t1", "1.0.0");
    fs::write(b3.join("skills/t1/skill.md"), b"# TAMPERED!\n").unwrap();
    assert!(verify_installed_bundle_dir(&b3)
        .err()
        .expect("tampered file must fail")
        .contains("hash or size mismatch"));

    // 5) Missing skills/ dir
    let b4 = dir.0.join("no-skills");
    seed_bundle(&b4, "n1", "1.0.0");
    fs::remove_dir_all(b4.join("skills")).unwrap();
    assert!(verify_installed_bundle_dir(&b4)
        .err()
        .expect("missing skills/ must fail")
        .contains("missing"));

    // 6) Oversized and directory receipt rejected
    let b5 = dir.0.join("receipts");
    let m5 = seed_bundle(&b5, "r1", "1.0.0");
    let raw_m5 = fs::read(b5.join(SKILL_BUNDLE_MANIFEST_FILE)).unwrap();
    let sha5 = manifest_sha256_of(&raw_m5);
    assert!(
        read_verified_review_receipt(&b5, &m5.id, &m5.version, &m5.content_hash, &sha5)
            .unwrap()
            .is_none()
    );

    let receipt_path = b5.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    fs::write(
        &receipt_path,
        vec![b' '; (MAX_REVIEW_RECEIPT_BYTES as usize) + 1],
    )
    .unwrap();
    assert!(
        read_verified_review_receipt(&b5, &m5.id, &m5.version, &m5.content_hash, &sha5)
            .unwrap_err()
            .contains("exceeds max size")
    );
    fs::write(&receipt_path, b"{corrupt").unwrap();
    assert!(
        read_verified_review_receipt(&b5, &m5.id, &m5.version, &m5.content_hash, &sha5)
            .unwrap_err()
            .contains("JSON parse failed")
    );

    // 7) Fallback metadata when manifest is invalid JSON
    let bad_json_dir = dir.0.join("bad-json-m");
    fs::create_dir_all(&bad_json_dir).unwrap();
    fs::write(bad_json_dir.join(SKILL_BUNDLE_MANIFEST_FILE), b"{bad").unwrap();
    let fb = read_fallback_manifest_metadata(&bad_json_dir, "fb-id", "0.1.0");
    assert_eq!(fb.0, "fb-id");
    assert_eq!(fb.2, "0.1.0");
    assert!(!fb.4.is_empty());

    // Keep m3 referenced cleanly
    assert_eq!(m3.id, "t1");
}

#[test]
fn w3c3_mark_reviewed_enforces_novel_deny_and_note_normalization() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("mark-rev");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    let pkg = user_assets.join("skill_bundle").join("demo").join("1.0.0");
    fs::create_dir_all(&pkg).unwrap();
    seed_bundle(&pkg, "demo", "1.0.0");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // .novel segment must be denied by authorize_review_receipt_path
    let novel_pkg = user_assets.join(".novel").join("skill_bundle/demo/1.0.0");
    fs::create_dir_all(&novel_pkg).unwrap();
    seed_bundle(&novel_pkg, "demo", "1.0.0");
    let err_novel = mark_reviewed_impl(&novel_pkg.to_string_lossy(), true, true, None)
        .expect_err(".novel path must be denied");
    assert!(
        err_novel.contains("write denied by write_authority"),
        "{err_novel}"
    );

    // Whitespace-only note normalizes cleanly to None
    let res = mark_reviewed_impl(&pkg.to_string_lossy(), true, true, Some("   "))
        .expect("whitespace note should succeed");
    assert_eq!(res.trust_level, SKILL_BUNDLE_TRUST_REVIEWED);
    let listed = list_installed_impl(&user_assets.to_string_lossy()).expect("list ok");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].trust_level, SKILL_BUNDLE_TRUST_REVIEWED);
    assert!(listed[0].reviewer_note.is_none());
}

#[cfg(unix)]
#[test]
fn w3c3_unix_symlink_guards_in_installed_bundle() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("unix-sym");
    let root = dir.0.clone();
    let outside = root.join("outside");
    let pkg = root.join("pkg");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.md"), b"secret").unwrap();
    seed_bundle(&pkg, "sym", "1.0.0");

    // Symlink inside installed bundle must fail collect_non_symlink_bundle_files
    symlink(outside.join("secret.md"), pkg.join("skills/sym/link.md")).unwrap();
    let err = verify_installed_bundle_dir(&pkg)
        .err()
        .expect("symlink inside bundle must fail");
    assert!(err.contains("symlink or reparse point rejected"), "{err}");

    // Symlink bundle directory itself must fail
    let sym_pkg = root.join("sym_pkg");
    symlink(&outside, &sym_pkg).unwrap();
    let err_dir =
        collect_non_symlink_bundle_files(&sym_pkg).expect_err("symlink bundle dir must fail");
    assert!(
        err_dir.contains("symlink installed bundle directory"),
        "{err_dir}"
    );
}
