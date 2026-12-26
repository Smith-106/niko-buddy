// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::{
    build_safe_cli_command, cache_command, cached_command, child_path_env, find_cli_command,
    merge_child_path_env, parse_shell_path_output, validate_cli_model_name, MAX_CLI_MODEL_LEN,
};
use std::path::PathBuf;

#[test]
fn parse_shell_path_output_ignores_banners() {
    let output = "Welcome\n\x1ePATH=/opt/homebrew/bin:/usr/bin\x1e\nGoodbye\n";
    assert_eq!(
        parse_shell_path_output(output).as_deref(),
        Some("/opt/homebrew/bin:/usr/bin")
    );
}

#[test]
fn parse_shell_path_output_rejects_missing_or_empty_markers() {
    assert_eq!(parse_shell_path_output("PATH=/usr/bin"), None);
    assert_eq!(parse_shell_path_output("\x1ePATH=\x1e"), None);
    assert_eq!(parse_shell_path_output("\x1eOTHER=/usr/bin\x1e"), None);
}

#[test]
fn merge_child_path_env_prepends_shell_path_when_inherited_path_exists() {
    assert_eq!(
        merge_child_path_env("/opt/homebrew/bin:/usr/local/bin", Some("/usr/bin:/bin")),
        "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    );
}

#[test]
fn merge_child_path_env_uses_shell_path_when_inherited_path_is_empty() {
    assert_eq!(
        merge_child_path_env("/opt/homebrew/bin", Some("")),
        "/opt/homebrew/bin"
    );
    assert_eq!(
        merge_child_path_env("/opt/homebrew/bin", None),
        "/opt/homebrew/bin"
    );
}

#[test]
fn w3c2_validate_cli_model_name_and_build_safe_cli_command_unix() {
    assert_eq!(validate_cli_model_name("  ").unwrap(), None);
    assert_eq!(
        validate_cli_model_name("claude-sonnet-4-5:latest").unwrap(),
        Some("claude-sonnet-4-5:latest".to_string())
    );
    let too_long = "a".repeat(MAX_CLI_MODEL_LEN + 1);
    assert!(validate_cli_model_name(&too_long).is_err());
    assert!(validate_cli_model_name("--bad").is_err());
    assert!(validate_cli_model_name("bad model").is_err());

    let cmd = build_safe_cli_command(
        std::path::Path::new("/bin/echo"),
        &["hello".to_string()],
        Some(std::path::Path::new("/tmp")),
    )
    .expect("unix build_safe_cli_command");
    assert_eq!(
        cmd.as_std().get_program(),
        std::ffi::OsStr::new("/bin/echo")
    );

    let ps1_err = build_safe_cli_command(
        std::path::Path::new("/tmp/fake-cli.ps1"),
        &["--version".to_string()],
        None,
    )
    .expect_err("unix build_safe_cli_command must reject .ps1");
    assert!(ps1_err.contains("PowerShell"), "unexpected err: {ps1_err}");

    #[cfg(unix)]
    {
        let dir = std::env::temp_dir().join(format!(
            "niko-ps1-symlink-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let real_ps1 = dir.join("real.ps1");
        std::fs::write(&real_ps1, "Write-Output 'hi'\n").expect("write real ps1");
        let link = dir.join("disguised-bin");
        if std::os::unix::fs::symlink(&real_ps1, &link).is_ok() {
            let sym_err = build_safe_cli_command(&link, &["--version".to_string()], None)
                .expect_err("symlink resolving to .ps1 must be rejected");
            assert!(sym_err.contains("PowerShell"), "unexpected err: {sym_err}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn w3c2_command_cache_evicts_stale_entries_and_returns_existing() {
    let key = format!("w3c2-cache-{}", uuid::Uuid::new_v4().simple());
    let stale = std::env::temp_dir().join(format!("{key}-missing-bin"));
    cache_command(key.clone(), stale);
    assert!(cached_command(&key).is_none());

    let live = std::env::temp_dir().join(format!("{key}-live-bin"));
    std::fs::write(&live, b"stub").expect("write stub");
    cache_command(key.clone(), live.clone());
    assert_eq!(cached_command(&key), Some(live.clone()));
    let _ = std::fs::remove_file(&live);
}

#[test]
fn w3c2_find_cli_command_returns_cached_hit_and_missing_error() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        let key = format!("w3c2-hit-{}", uuid::Uuid::new_v4().simple());
        let live = std::env::temp_dir().join(format!("{key}-bin"));
        std::fs::write(&live, b"stub").expect("write stub");
        cache_command(key.clone(), live.clone());
        let found = find_cli_command(&key, &[]).await.expect("cache hit");
        assert_eq!(found, live);
        let _ = std::fs::remove_file(&live);

        let missing = format!(
            "niko-nonexistent-cli-w3c2-{}",
            uuid::Uuid::new_v4().simple()
        );
        let err = find_cli_command(&missing, &[]).await.unwrap_err();
        assert!(err.contains("not found on PATH"), "unexpected err: {err}");

        let _ = child_path_env().await;
    });
}

#[cfg(unix)]
#[test]
fn w3c2_unix_executable_bit_distinguishes_0755_and_0644() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!(
        "niko-cli-resolver-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let exec_file = dir.join("tool-exec");
    let non_exec_file = dir.join("tool-noexec");
    std::fs::write(&exec_file, b"#!/bin/sh\nexit 0\n").expect("write exec");
    std::fs::write(&non_exec_file, b"#!/bin/sh\nexit 0\n").expect("write non-exec");
    std::fs::set_permissions(&exec_file, std::fs::Permissions::from_mode(0o755))
        .expect("chmod 755");
    std::fs::set_permissions(&non_exec_file, std::fs::Permissions::from_mode(0o644))
        .expect("chmod 644");

    let resolved = which::which_in("tool-exec", Some(&dir), ".").expect("0755 found");
    assert_eq!(resolved, PathBuf::from(&exec_file));
    assert!(
        which::which_in("tool-noexec", Some(&dir), ".").is_err(),
        "0644 file must not resolve as executable"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
