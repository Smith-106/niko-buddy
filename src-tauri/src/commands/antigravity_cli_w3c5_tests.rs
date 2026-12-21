// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::ffi::OsString;

struct RestoreEnv {
    key: &'static str,
    prev: Option<OsString>,
}

impl RestoreEnv {
    fn new(key: &'static str) -> Self {
        Self {
            key,
            prev: std::env::var_os(key),
        }
    }
}

impl Drop for RestoreEnv {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var(self.key, v),
            None => std::env::remove_var(self.key),
        }
    }
}

#[cfg(windows)]
#[test]
fn w3c5_windows_user_home_dir_falls_back_to_home() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _r_profile = RestoreEnv::new("USERPROFILE");
    let _r_home = RestoreEnv::new("HOME");

    std::env::remove_var("USERPROFILE");
    std::env::set_var("HOME", r"C:\fake-w3c5-home");
    assert_eq!(user_home_dir(), Some(PathBuf::from(r"C:\fake-w3c5-home")));
}

#[tokio::test]
async fn w3c5_find_agy_command_and_detect_when_missing() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");

    let tmp = std::env::temp_dir().join(format!(
        "nb-agy-cli-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).expect("mkdir");
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    std::env::set_var("HOME", &tmp);
    std::env::set_var("USERPROFILE", &tmp);

    // Without agy installed anywhere, find_agy_command / do_antigravity_cli_detect cover the fallback branches.
    let _ = find_agy_command().await;
    let _ = do_antigravity_cli_detect().await;

    // Install fake agy in ~/.gemini/antigravity/bin to hit the home fallback success path.
    let bin_dir = tmp.join(".gemini").join("antigravity").join("bin");
    std::fs::create_dir_all(&bin_dir).expect("mkdir bin");
    #[cfg(windows)]
    let fake_bin = bin_dir.join("agy.cmd");
    #[cfg(not(windows))]
    let fake_bin = bin_dir.join("agy");
    std::fs::write(&fake_bin, b"stub").expect("write stub");

    assert_eq!(find_agy_in_home(&tmp).as_deref(), Some(fake_bin.as_path()));
    let _ = find_agy_command().await;

    // Unlocked direct command call via TestLockGateGuard (no __set_unlocked_for_test needed).
    {
        let _gate = crate::app_lock::TestLockGateGuard::enable();
        let _ = antigravity_cli_detect().await;
    }

    let _ = std::fs::remove_dir_all(&tmp);
}
