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
