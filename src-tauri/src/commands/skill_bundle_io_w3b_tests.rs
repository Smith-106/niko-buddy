// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3b-sbio-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn write_entries_to_fails_when_parent_collides_with_file() {
    let tmp = TempDirGuard::new("write-collision");
    let entries = vec![
        ("a".to_string(), b"file-blocker".to_vec()),
        ("a/b.md".to_string(), b"child".to_vec()),
    ];
    let err = write_entries_to(&entries, &tmp.0.join("staging")).unwrap_err();
    assert!(err.contains("create"), "{err}");
}

#[test]
fn add_trusted_publisher_rejects_revoked_pubkey_even_with_new_key_id() {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

    let tmp = TempDirGuard::new("revoked-pk");
    let pub_b64 = B64.encode([7u8; 32]);
    let entry1 = TrustedPublisherKey {
        publisher_id: "pub-a".into(),
        key_id: "k1".into(),
        public_key_base64: pub_b64.clone(),
        revoked: false,
    };
    add_trusted_publisher_impl(&tmp.0, entry1, true).expect("add initial key");
    revoke_trusted_publisher_impl(&tmp.0, "pub-a", "k1", true).expect("revoke key");

    // Same public key bytes under a brand-new key_id must still be rejected.
    let entry2 = TrustedPublisherKey {
        publisher_id: "pub-b".into(),
        key_id: "k2".into(),
        public_key_base64: pub_b64,
        revoked: false,
    };
    let err = add_trusted_publisher_impl(&tmp.0, entry2, true).unwrap_err();
    assert!(err.contains("cannot re-add revoked publisher key"), "{err}");

    // Also test trust_root not included in all_trust_dirs (covers scan_dirs.push(trust_root)).
    let separate_dir = tmp.0.join("extra-trust");
    fs::create_dir_all(&separate_dir).unwrap();
    let entry3 = TrustedPublisherKey {
        publisher_id: "pub-c".into(),
        key_id: "k3".into(),
        public_key_base64: B64.encode([9u8; 32]),
        revoked: false,
    };
    let merged =
        add_trusted_publisher_impl_with_dirs(&tmp.0, &[separate_dir.as_path()], entry3, true)
            .expect("add with separate scan dir");
    assert!(merged.iter().any(|k| k.publisher_id == "pub-c"));
}

#[test]
fn assert_no_raw_duplicate_zip_entries_handles_truncated_file() {
    let tmp = TempDirGuard::new("short-zip");
    let short = tmp.0.join("short.zip");
    fs::write(&short, b"PK").unwrap();
    assert_no_raw_duplicate_zip_entries(&short).expect("short file returns Ok");

    // Non-existent archive fails open step.
    let err = assert_no_raw_duplicate_zip_entries(&tmp.0.join("absent.zip")).unwrap_err();
    assert!(err.contains("open"), "{err}");

    // Corrupt EOCD-like file with bogus entry_count > MAX_ENTRIES.
    let mut bad = vec![0u8; 22];
    bad[0..4].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    let over = (MAX_ENTRIES + 5) as u16;
    bad[10..12].copy_from_slice(&over.to_le_bytes());
    let over_path = tmp.0.join("over.zip");
    fs::write(&over_path, &bad).unwrap();
    let over_err = assert_no_raw_duplicate_zip_entries(&over_path).unwrap_err();
    assert!(over_err.contains("exceeds MAX_ENTRIES"), "{over_err}");
}

#[test]
fn symlinked_bundle_sidecar_and_trust_registry_rejected() {
    let tmp = TempDirGuard::new("symlinks");
    let real_file = tmp.0.join("real.bin");
    fs::write(&real_file, b"data").unwrap();

    let make_link = |target: &Path, link: &Path| -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (target, link);
            false
        }
    };

    let bundle_link = tmp.0.join("bundle-link.zip");
    if make_link(&real_file, &bundle_link) {
        let err = read_bundle_entries(&bundle_link).unwrap_err();
        assert!(err.contains("symlink"), "{err}");

        let staging = tmp.0.join("stage");
        fs::create_dir_all(&staging).unwrap();
        let dest_err = write_bundle_zip_and_sidecar(&staging, &bundle_link, b"{}").unwrap_err();
        assert!(dest_err.contains("symlink"), "{dest_err}");
    }

    let sidecar_target = tmp.0.join("out.zip");
    let sidecar_link = PathBuf::from(format!("{}.sha256", sidecar_target.display()));
    if make_link(&real_file, &sidecar_link) {
        let staging = tmp.0.join("stage2");
        fs::create_dir_all(&staging).unwrap();
        let err = write_bundle_zip_and_sidecar(&staging, &sidecar_target, b"{}").unwrap_err();
        assert!(err.contains("symlink"), "{err}");
    }

    let reg_dir = tmp.0.join("trust-dir");
    fs::create_dir_all(&reg_dir).unwrap();
    let reg_link = reg_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
    if make_link(&real_file, &reg_link) {
        let err = revoke_trusted_publisher_impl(&reg_dir, "pub", "k1", true).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
    }
}

#[cfg(unix)]
#[test]
fn unix_enotdir_and_unreadable_file_branches() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("unix-errs");
    let blocker = tmp.0.join("file-blocker");
    fs::write(&blocker, b"x").unwrap();

    let err_load = load_trusted_publisher_keys(&[blocker.as_path()]).unwrap_err();
    assert!(err_load.contains("failed to inspect"), "{err_load}");

    let err_reject =
        reject_symlink_or_reparse_fail_closed(&blocker.join("child"), "test").unwrap_err();
    assert!(err_reject.contains("failed to inspect"), "{err_reject}");

    let trust_dir = tmp.0.join("trust-unreadable");
    fs::create_dir_all(&trust_dir).unwrap();
    let reg = trust_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
    fs::write(&reg, b"[]").unwrap();
    let orig = fs::metadata(&reg).unwrap().permissions().mode();
    fs::set_permissions(&reg, fs::Permissions::from_mode(0o000)).unwrap();
    let load_res = load_trusted_publisher_keys(&[trust_dir.as_path()]);
    fs::set_permissions(&reg, fs::Permissions::from_mode(orig)).unwrap();
    if let Err(err) = load_res {
        assert!(err.contains("failed to read"), "{err}");
    }

    let src = tmp.0.join("src");
    let skill_dir = src.join("demo");
    let staging = tmp.0.join("staging");
    fs::create_dir_all(&skill_dir).unwrap();
    let skill_md = skill_dir.join("SKILL.md");
    fs::write(&skill_md, b"# demo").unwrap();
    let sorig = fs::metadata(&skill_md).unwrap().permissions().mode();
    fs::set_permissions(&skill_md, fs::Permissions::from_mode(0o000)).unwrap();
    let mut files = Vec::new();
    let mut total = 0u64;
    let stage_res = stage_skill_directory("demo", &src, &staging, &mut files, &mut total);
    fs::set_permissions(&skill_md, fs::Permissions::from_mode(sorig)).unwrap();
    if let Err(err) = stage_res {
        assert!(err.contains("read SKILL.md failed"), "{err}");
    }
}
