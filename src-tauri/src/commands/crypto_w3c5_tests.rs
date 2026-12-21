// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct DirGuard(std::path::PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-crypto-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_load_or_create_install_salt_with_handles_concurrent_create_race() {
    let dir = DirGuard::new("salt-race");
    let salt_path = dir.0.join(INSTALL_SALT_FILE_NAME);
    let expected = "a".repeat(64);

    // L59 Err propagation when exclusive creation fails
    let err_create =
        load_or_create_install_salt_with(&dir.0, &mut |_p, _b| Err("disk full".to_string()))
            .map(|_| ())
            .expect_err("create Err must propagate");
    assert!(err_create.contains("disk full"), "{err_create}");

    // L62 Err when exclusive creation returned Ok(false) but file still missing
    let err_missing = load_or_create_install_salt_with(&dir.0, &mut |_p, _b| Ok(false))
        .map(|_| ())
        .expect_err("missing concurrent salt file must fail");
    assert!(
        err_missing.contains("读取并发创建的安装密钥盐值失败"),
        "{err_missing}"
    );

    // L62-63 Ok when concurrent writer created a valid 64-hex salt before we re-read
    let got = load_or_create_install_salt_with(&dir.0, &mut |p, _b| {
        std::fs::write(p, &expected).expect("simulate concurrent writer");
        Ok(false)
    })
    .expect("concurrent valid salt must succeed");
    assert_eq!(got, expected);

    // L63 Err when concurrent writer wrote corrupted salt
    std::fs::remove_file(&salt_path).unwrap();
    let err_corrupt = load_or_create_install_salt_with(&dir.0, &mut |p, _b| {
        std::fs::write(p, "not-hex").expect("simulate corrupt concurrent writer");
        Ok(false)
    })
    .map(|_| ())
    .expect_err("corrupt concurrent salt must fail");
    assert!(err_corrupt.contains("格式损坏"), "{err_corrupt}");
}
