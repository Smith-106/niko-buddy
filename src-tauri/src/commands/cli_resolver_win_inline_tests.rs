// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::{find_windows_cli_command_with_env, windows_user_npm_bin_dir};
use std::path::PathBuf;

#[test]
fn windows_user_npm_bin_dir_prefers_appdata() {
    let root = tempdir_for_test();
    let app_data = root.join("Roaming");
    let npm_dir = app_data.join("npm");
    std::fs::create_dir_all(&npm_dir).unwrap();

    assert_eq!(
        windows_user_npm_bin_dir(Some(&app_data), None),
        Some(npm_dir)
    );
}

#[test]
fn windows_user_npm_bin_dir_falls_back_to_userprofile() {
    let root = tempdir_for_test();
    let user_profile = root.join("profile");
    let npm_dir = user_profile.join("AppData").join("Roaming").join("npm");
    std::fs::create_dir_all(&npm_dir).unwrap();

    assert_eq!(
        windows_user_npm_bin_dir(None, Some(&user_profile)),
        Some(npm_dir)
    );
}

#[test]
fn finds_windows_cli_command_in_appdata_npm_even_without_path_lookup() {
    let root = tempdir_for_test();
    let app_data = root.join("Roaming");
    let npm_dir = app_data.join("npm");
    std::fs::create_dir_all(&npm_dir).unwrap();
    let shim = npm_dir.join("claude.cmd");
    std::fs::write(&shim, "@echo off").unwrap();

    let resolved = find_windows_cli_command_with_env(
        "claude",
        &["claude.exe".to_string(), "claude.cmd".to_string()],
        Some(&app_data),
        None,
    );

    assert_eq!(resolved, Some(shim));
}

#[test]
fn ignores_windows_powershell_shim_when_cmd_is_missing() {
    let root = tempdir_for_test();
    let app_data = root.join("Roaming");
    let npm_dir = app_data.join("npm");
    std::fs::create_dir_all(&npm_dir).unwrap();
    let shim = npm_dir.join("claude.ps1");
    std::fs::write(&shim, "Write-Output test").unwrap();

    let resolved = find_windows_cli_command_with_env(
        "claude",
        &["claude.exe".to_string(), "claude.cmd".to_string()],
        Some(&app_data),
        None,
    );

    assert_eq!(resolved, None);
    assert!(
        super::build_safe_cli_command(&shim, &["--version".to_string()], None).is_err(),
        "direct .ps1 execution must be rejected"
    );
}

#[test]
fn aud_s05_validate_cli_model_name_rejects_option_and_shell_injection() {
    assert_eq!(super::validate_cli_model_name("").unwrap(), None);
    assert_eq!(super::validate_cli_model_name("   ").unwrap(), None);
    assert_eq!(
        super::validate_cli_model_name("claude-sonnet-4-5").unwrap(),
        Some("claude-sonnet-4-5".to_string())
    );
    assert_eq!(
        super::validate_cli_model_name("openai/gpt-5.2:latest").unwrap(),
        Some("openai/gpt-5.2:latest".to_string())
    );
    for bad in [
        "--dangerously-skip-permissions",
        "-c",
        "gpt-5 & calc.exe",
        "gpt-5|whoami",
        "gpt-5\n--flag",
        "gpt-5%PATH%",
    ] {
        assert!(
            super::validate_cli_model_name(bad).is_err(),
            "must reject unsafe model string: {bad:?}"
        );
    }
}

#[test]
fn aud_s05_batch_fallback_rejects_cmd_metachars_when_not_npm_shim() {
    let root = tempdir_for_test();
    let custom_cmd = root.join("custom-cli.cmd");
    std::fs::write(&custom_cmd, "@echo off\r\necho hi\r\n").unwrap();

    assert!(
        super::build_safe_cli_command(
            &custom_cmd,
            &["--model".to_string(), "gpt-5&calc".to_string()],
            Some(&root),
        )
        .is_err(),
        "non-npm .cmd with metacharacter arg must be rejected"
    );
    assert!(
        super::build_safe_cli_command(
            &custom_cmd,
            &["--model".to_string(), "gpt-5".to_string()],
            Some(&root),
        )
        .is_ok(),
        "non-npm .cmd with clean args should still be allowed"
    );
}

#[test]
fn w3c2_windows_user_npm_bin_dir_none_and_ps1_candidate_skipped() {
    let root = tempdir_for_test();
    let missing_dir = root.join("missing");
    assert_eq!(windows_user_npm_bin_dir(None, None), None);
    assert_eq!(windows_user_npm_bin_dir(Some(&missing_dir), None), None);

    let app_data = root.join("Roaming");
    let npm_dir = app_data.join("npm");
    std::fs::create_dir_all(&npm_dir).unwrap();
    std::fs::write(npm_dir.join("codex.ps1"), "Write-Output hi").unwrap();
    let resolved = find_windows_cli_command_with_env(
        "codex",
        &["codex.PS1".to_string()],
        Some(&app_data),
        None,
    );
    assert_eq!(resolved, None);
}

#[test]
fn wave5b_windows_build_safe_cli_rejects_forbidden_shells_and_batch_symlinks() {
    for forbidden in [
        r"C:\Windows\System32\cmd.exe",
        "cmd",
        "command.com",
        r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
        "pwsh.exe",
        "wscript.exe",
        "cscript.exe",
        "mshta.exe",
    ] {
        let err = super::build_safe_cli_command(
            std::path::Path::new(forbidden),
            &["/c".to_string(), "echo".to_string()],
            None,
        )
        .expect_err("forbidden Windows shell must be rejected");
        assert!(
            err.contains("forbidden Windows shell"),
            "unexpected err for {forbidden}: {err}"
        );
    }

    // 若当前进程具备创建文件符号链接权限，验证无 .cmd 后缀符号链接指向 .cmd 时仍触发批处理元字符拦截。
    let root = tempdir_for_test();
    let target_cmd = root.join("real-tool.cmd");
    std::fs::write(&target_cmd, "@echo off\r\necho hi\r\n").unwrap();
    let link_exe = root.join("disguised-tool.exe");
    if std::os::windows::fs::symlink_file(&target_cmd, &link_exe).is_ok() {
        assert!(
            super::build_safe_cli_command(
                &link_exe,
                &["--model".to_string(), "gpt-5&calc".to_string()],
                Some(&root),
            )
            .is_err(),
            "symlink to .cmd must still trigger batch metachar rejection"
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}

fn tempdir_for_test() -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("niko-buddy-cli-resolver-test-{stamp}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
