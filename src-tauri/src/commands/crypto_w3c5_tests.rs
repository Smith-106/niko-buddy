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

#[test]
fn w3c6_get_device_fingerprint_cmd_via_mock_ipc_and_salt_io_errors() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let (_app, win) =
        build_mock_app(|b| b.invoke_handler(tauri::generate_handler![get_device_fingerprint_cmd]));
    let value = invoke_ipc_json(&win, "get_device_fingerprint_cmd", serde_json::json!({}))
        .expect("get_device_fingerprint_cmd ipc should succeed");
    let fp = value.as_str().expect("string fingerprint");
    assert_eq!(fp.len(), 64);
    assert!(fp.chars().all(|c| c.is_ascii_hexdigit()));

    let dir = DirGuard::new("salt-io");
    let file_as_dir = dir.0.join("not-a-dir");
    std::fs::write(&file_as_dir, b"plain").expect("write file_as_dir");
    assert!(load_or_create_install_salt_with(&file_as_dir, &mut |_p, _b| Ok(true)).is_err());

    let dir_as_salt = dir.0.join(INSTALL_SALT_FILE_NAME);
    std::fs::create_dir_all(&dir_as_salt).expect("mkdir salt blocker");
    assert!(load_or_create_install_salt_with(&dir.0, &mut |_p, _b| Ok(true)).is_err());
}

#[cfg(windows)]
#[test]
fn w3c6_windows_run_quiet_command_invalid_utf8_and_empty() {
    let dir = DirGuard::new("win-stdout");
    let bad_utf8 = dir.0.join("bad.bin");
    std::fs::write(&bad_utf8, [0xff, 0xfe]).expect("write bad utf8");
    let bad_str = bad_utf8.to_string_lossy();
    assert_eq!(
        run_quiet_command_stdout("cmd", &["/C", "type", &bad_str]),
        None
    );

    let empty = dir.0.join("empty.bin");
    std::fs::write(&empty, []).expect("write empty");
    let empty_str = empty.to_string_lossy();
    assert_eq!(
        run_quiet_command_stdout("cmd", &["/C", "type", &empty_str]),
        None
    );
}
