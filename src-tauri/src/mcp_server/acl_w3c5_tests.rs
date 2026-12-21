// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-acl-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_finish_restricted_write_cleans_up_partial_file_on_error() {
    let dir = TempDirGuard::new("finish");
    let ok_path = dir.0.join("ok.secret");
    let ok_file = std::fs::File::create(&ok_path).expect("create ok");
    assert!(finish_restricted_write(ok_file, &ok_path, Ok(()), "write", &ok_path).is_ok());

    let bad_path = dir.0.join("bad.secret");
    let bad_file = std::fs::File::create(&bad_path).expect("create bad");
    let err = finish_restricted_write(
        bad_file,
        &bad_path,
        Err(std::io::Error::other("disk full")),
        "stage",
        &dir.0.join("final.json"),
    )
    .expect_err("error must propagate");
    assert!(err.contains("Failed to stage restricted file"), "{err}");
    assert!(err.contains("disk full"), "{err}");
    assert!(!bad_path.exists());
}

#[cfg(unix)]
#[test]
fn w3c7_unix_restricted_file_creation_fails_on_readonly_dir_and_file_parent() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c7-unix");

    // Non-directory parent fails create_dir_all
    let file_parent = tmp.0.join("not-a-dir");
    std::fs::write(&file_parent, b"x").expect("write file parent");
    assert!(create_restricted_file_exclusive(&file_parent.join("secret"), b"s").is_err());

    // L40 & L69: read-only directory blocks exclusive create and atomic staging (non-root)
    let ro_dir = tmp.0.join("ro");
    std::fs::create_dir_all(&ro_dir).expect("mkdir ro");
    let orig_mode = std::fs::metadata(&ro_dir)
        .expect("meta")
        .permissions()
        .mode();
    let guard = RestoreMode(ro_dir.clone(), orig_mode);
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = ro_dir.join("probe.tmp");
    if std::fs::write(&probe, b"p").is_err() {
        assert!(create_restricted_file_exclusive(&ro_dir.join("a.secret"), b"a").is_err());
        assert!(write_restricted_file_atomic(&ro_dir.join("b.secret"), b"b").is_err());
    } else {
        let _ = std::fs::remove_file(&probe);
    }
    drop(guard);
}
