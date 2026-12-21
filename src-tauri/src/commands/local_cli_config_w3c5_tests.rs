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

#[test]
fn w3c5_set_or_remove_and_apply_proxy_pair_unset_empty_values() {
    let mut cmd = tokio::process::Command::new("dummy");
    set_or_remove(&mut cmd, "W3C5_KEY", &None);
    set_or_remove(&mut cmd, "W3C5_EMPTY", &Some(String::new()));
    apply_proxy_pair(&mut cmd, "HTTP_PROXY", &None);
    apply_proxy_pair(&mut cmd, "HTTPS_PROXY", &Some(String::new()));

    let envs: Vec<(String, Option<String>)> = cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    let has_removed = |name: &str| {
        envs.iter()
            .any(|(k, v)| k.eq_ignore_ascii_case(name) && v.is_none())
    };
    assert!(has_removed("W3C5_KEY"));
    assert!(has_removed("W3C5_EMPTY"));
    assert!(has_removed("HTTP_PROXY"));
    assert!(has_removed("HTTPS_PROXY"));
    #[cfg(not(windows))]
    {
        assert!(envs.iter().any(|(k, v)| k == "http_proxy" && v.is_none()));
        assert!(envs.iter().any(|(k, v)| k == "https_proxy" && v.is_none()));
    }
}

#[test]
fn w3c5_read_configs_handle_none_missing_and_malformed_files() {
    assert_eq!(
        read_claude_local_config(None),
        LocalCliConfigInfo::default()
    );
    assert_eq!(read_codex_local_config(None), LocalCliConfigInfo::default());

    let dir = std::env::temp_dir().join(format!(
        "nb-local-cli-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");

    // Missing files -> default.
    assert_eq!(
        read_claude_local_config(Some(&dir)),
        LocalCliConfigInfo::default()
    );
    assert_eq!(
        read_codex_local_config(Some(&dir)),
        LocalCliConfigInfo::default()
    );

    // Malformed JSON / TOML -> default.
    let claude_dir = dir.join(".claude");
    let codex_dir = dir.join(".codex");
    std::fs::create_dir_all(&claude_dir).expect("mkdir claude");
    std::fs::create_dir_all(&codex_dir).expect("mkdir codex");
    std::fs::write(claude_dir.join("settings.json"), b"{bad json").expect("write bad json");
    std::fs::write(codex_dir.join("config.toml"), b"= invalid toml =").expect("write bad toml");
    assert_eq!(
        read_claude_local_config(Some(&dir)),
        LocalCliConfigInfo::default()
    );
    assert_eq!(
        read_codex_local_config(Some(&dir)),
        LocalCliConfigInfo::default()
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn w3c5_windows_cli_workspace_base_falls_back_to_home() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _r_local = RestoreEnv::new("LOCALAPPDATA");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");

    std::env::remove_var("LOCALAPPDATA");
    std::env::set_var("HOME", r"C:\fake-w3c5-home");
    assert_eq!(
        cli_workspace_base(),
        Some(
            PathBuf::from(r"C:\fake-w3c5-home")
                .join("AppData")
                .join("Local")
        )
    );
}

#[cfg(all(unix, not(target_os = "macos")))]
#[test]
fn w3c5_unix_cli_workspace_base_xdg_and_home_fallback() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");
    let _r_home = RestoreEnv::new("HOME");

    std::env::set_var("HOME", "/tmp/w3c5-home");
    std::env::set_var("XDG_CACHE_HOME", "/tmp/w3c5-xdg");
    assert_eq!(cli_workspace_base(), Some(PathBuf::from("/tmp/w3c5-xdg")));

    std::env::set_var("XDG_CACHE_HOME", "relative/cache");
    assert_eq!(
        cli_workspace_base(),
        Some(PathBuf::from("/tmp/w3c5-home/.cache"))
    );
}

#[cfg(all(unix, not(target_os = "macos")))]
#[test]
fn w3c8_unix_cli_workspace_base_unset_empty_and_no_home() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");

    std::env::set_var("HOME", "/tmp/w3c8-home");
    std::env::remove_var("USERPROFILE");

    std::env::remove_var("XDG_CACHE_HOME");
    assert_eq!(
        cli_workspace_base(),
        Some(PathBuf::from("/tmp/w3c8-home/.cache"))
    );

    std::env::set_var("XDG_CACHE_HOME", "");
    assert_eq!(
        cli_workspace_base(),
        Some(PathBuf::from("/tmp/w3c8-home/.cache"))
    );

    std::env::remove_var("XDG_CACHE_HOME");
    std::env::remove_var("HOME");
    std::env::remove_var("USERPROFILE");
    assert_eq!(cli_workspace_base(), None);
}
