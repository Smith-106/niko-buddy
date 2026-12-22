use super::*;

fn write_fake_agy_script(dir: &Path, name: &str, win_body: &str, unix_body: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = unix_body;
        let path = dir.join(format!("{name}.cmd"));
        std::fs::write(&path, win_body).expect("write fake agy cmd");
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = win_body;
        let path = dir.join(name);
        std::fs::write(&path, unix_body).expect("write fake agy sh");
        let mut perms = std::fs::metadata(&path).expect("stat").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod");
        path
    }
}

#[test]
fn find_agy_in_home_resolves_default_installer_location() {
    let dir = std::env::temp_dir().join(format!("niko-agy-detect-test-{}", uuid::Uuid::new_v4()));
    let bin_dir = dir.join(".gemini").join("antigravity").join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    #[cfg(windows)]
    let expected = bin_dir.join("agy.exe");
    #[cfg(not(windows))]
    let expected = bin_dir.join("agy");
    std::fs::write(&expected, b"stub").unwrap();

    let found = find_agy_in_home(&dir);
    assert_eq!(found.as_deref(), Some(expected.as_path()));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn find_agy_in_home_returns_none_when_missing() {
    let dir = std::env::temp_dir().join(format!("niko-agy-missing-test-{}", uuid::Uuid::new_v4()));
    assert!(find_agy_in_home(&dir).is_none());
}

#[test]
fn parse_acp_help_supported_distinguishes_supported_and_unsupported_outputs() {
    assert!(parse_acp_help_supported(
        true,
        "Usage: agy acp [options]\n  --process-per-session  Run per session",
        ""
    ));
    assert!(parse_acp_help_supported(
        true,
        "",
        "Starts the Agent Client Protocol server over stdio"
    ));
    assert!(parse_acp_help_supported(
        true,
        "Options:\n  --process-per-session",
        ""
    ));

    assert!(!parse_acp_help_supported(false, "Usage: agy acp", ""));
    assert!(!parse_acp_help_supported(true, "", ""));
    assert!(!parse_acp_help_supported(true, "   \n\t ", ""));
    assert!(!parse_acp_help_supported(
        true,
        "Error: unknown command 'acp'",
        ""
    ));
    assert!(!parse_acp_help_supported(
        true,
        "",
        "unrecognized subcommand: acp"
    ));
    assert!(!parse_acp_help_supported(
        true,
        "Usage: agy [command]\nCommands:\n  login\n  status\n  pacp-helper",
        ""
    ));
}

#[test]
fn def_w2_078_evaluate_acp_probe_output_preserves_diagnostics() {
    let (ok, err) = evaluate_acp_probe_output(
        true,
        "exit code: 0",
        "Usage: agy acp [options]\n  --process-per-session",
        "",
    );
    assert!(ok);
    assert!(err.is_none());

    let (ok, err) = evaluate_acp_probe_output(false, "exit code: 2", "", "unknown flag --help");
    assert!(!ok);
    let msg = err.expect("non-zero exit should report diagnostic error");
    assert!(msg.contains("exit code: 2"), "{msg}");
    assert!(msg.contains("unknown flag --help"), "{msg}");

    let (ok, err) = evaluate_acp_probe_output(false, "exit code: 3", "  \n", "");
    assert!(!ok);
    assert_eq!(
        err.as_deref(),
        Some("`agy acp --help` exited with exit code: 3")
    );

    let (ok, err) = evaluate_acp_probe_output(true, "exit code: 0", "   \n", "");
    assert!(!ok);
    let msg = err.expect("empty output should report diagnostic error");
    assert!(msg.contains("empty output"), "{msg}");

    let (ok, err) =
        evaluate_acp_probe_output(true, "exit code: 0", "Error: unknown command 'acp'", "");
    assert!(!ok);
    let msg = err.expect("unsupported output should report diagnostic error");
    assert!(
        msg.contains("did not advertise official ACP support"),
        "{msg}"
    );

    let long_diag = "d".repeat(200);
    let truncated = first_diagnostic_line(&long_diag, "").expect("truncated diag");
    assert!(truncated.ends_with("..."));
    assert_eq!(truncated.chars().count(), 163);
}

#[tokio::test]
async fn def_w2_078_probe_acp_reports_spawn_error_and_timeout() {
    let missing_bin =
        std::env::temp_dir().join(format!("niko-missing-agy-{}", uuid::Uuid::new_v4()));
    let (supported, err) =
        probe_agy_acp_supported_with_timeout(&missing_bin, Duration::from_secs(2)).await;
    assert!(!supported);
    let spawn_msg = err.expect("spawn failure must carry diagnostic error");
    assert!(
        spawn_msg.contains("Failed to spawn `agy acp --help`"),
        "{spawn_msg}"
    );

    let elapsed = tokio::time::timeout(
        Duration::from_millis(1),
        std::future::pending::<std::io::Result<std::process::Output>>(),
    )
    .await;
    let (supported_to, timeout_err) = classify_acp_probe_result(elapsed, Duration::from_secs(10));
    assert!(!supported_to);
    let timeout_msg = timeout_err.expect("timeout must carry diagnostic error");
    assert!(timeout_msg.contains("timed out after 10s"), "{timeout_msg}");
}

#[tokio::test]
async fn wave2b_probe_version_acp_and_detect_cover_all_branches() {
    let tmp = std::env::temp_dir().join(format!("niko-agy-w2b-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).expect("create temp dir");

    // 1) probe_agy_version_with_timeout: stdout ok / stderr fallback / empty ok / non-zero / spawn err / timeout.
    let v_stdout = write_fake_agy_script(
        &tmp,
        "agy-v-out",
        "@echo off\r\necho agy 1.2.3\r\n",
        "#!/bin/sh\necho 'agy 1.2.3'\n",
    );
    assert_eq!(
        probe_agy_version_with_timeout(&v_stdout, Duration::from_secs(5))
            .await
            .expect("stdout ok"),
        Some("agy 1.2.3".to_string())
    );

    let v_stderr = write_fake_agy_script(
        &tmp,
        "agy-v-err",
        "@echo off\r\necho agy-stderr-1.0 1>&2\r\n",
        "#!/bin/sh\necho 'agy-stderr-1.0' >&2\n",
    );
    assert_eq!(
        probe_agy_version_with_timeout(&v_stderr, Duration::from_secs(5))
            .await
            .expect("stderr ok"),
        Some("agy-stderr-1.0".to_string())
    );

    let v_empty = write_fake_agy_script(
        &tmp,
        "agy-v-empty",
        "@echo off\r\nexit /b 0\r\n",
        "#!/bin/sh\nexit 0\n",
    );
    assert_eq!(
        probe_agy_version_with_timeout(&v_empty, Duration::from_secs(5))
            .await
            .expect("empty ok"),
        Some("agy".to_string())
    );

    let v_fail = write_fake_agy_script(
        &tmp,
        "agy-v-fail",
        "@echo off\r\nexit /b 5\r\n",
        "#!/bin/sh\nexit 5\n",
    );
    assert!(
        probe_agy_version_with_timeout(&v_fail, Duration::from_secs(5))
            .await
            .expect_err("non-zero")
            .contains("exited with")
    );

    let missing = tmp.join("missing-agy-bin");
    assert!(
        probe_agy_version_with_timeout(&missing, Duration::from_secs(2))
            .await
            .expect_err("spawn err")
            .contains("Failed to spawn")
    );

    let v_slow = write_fake_agy_script(
        &tmp,
        "agy-v-slow",
        "@echo off\r\nping -n 10 127.0.0.1 >nul\r\n",
        "#!/bin/sh\nsleep 10\n",
    );
    assert!(
        probe_agy_version_with_timeout(&v_slow, Duration::from_millis(80))
            .await
            .expect_err("timeout")
            .contains("timed out")
    );

    // 2) Full detect_with_path (installed + acp ok, and version error).
    let full_ok = write_fake_agy_script(
        &tmp,
        "agy-full-ok",
        "@echo off\r\nif \"%1\"==\"--version\" (\r\n  echo agy 2.0.0\r\n  exit /b 0\r\n)\r\necho Usage: agy acp --process-per-session\r\n",
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo 'agy 2.0.0'\n  exit 0\nfi\necho 'Usage: agy acp --process-per-session'\n",
    );
    let ok_det = detect_agy_at_path(&full_ok).await;
    assert!(ok_det.installed);
    assert!(ok_det.acp_supported);
    assert_eq!(ok_det.version.as_deref(), Some("agy 2.0.0"));

    let fail_det = detect_agy_at_path(&v_fail).await;
    assert!(!fail_det.installed);
    assert!(!fail_det.acp_supported);
    assert!(fail_det.error.is_some());

    // 3) Cover user_home_dir, find_agy_command, do_antigravity_cli_detect (host-independent).
    let _ = user_home_dir();
    let _ = find_agy_command().await;
    let _ = do_antigravity_cli_detect().await;

    // 4) Cover antigravity_cli_detect locked path.
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(antigravity_cli_detect()
            .await
            .unwrap_err()
            .contains("[app_lock]"));
    }

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn p1_2_antigravity_cli_probes_reject_ps1_binary() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-agy-cli-p1-2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).expect("mkdir tmp");
    let ps1 = tmp.join("agy.ps1");
    std::fs::write(&ps1, "Write-Output 'agy 9.9.9'\n").expect("write ps1");

    let ver_err = probe_agy_version_with_timeout(&ps1, Duration::from_secs(2))
        .await
        .expect_err("probe_agy_version_with_timeout must reject .ps1");
    assert!(
        ver_err.contains(".ps1") || ver_err.contains("PowerShell"),
        "unexpected ver err: {ver_err}"
    );

    let (acp_ok, acp_err) =
        probe_agy_acp_supported_with_timeout(&ps1, Duration::from_secs(2)).await;
    assert!(!acp_ok);
    assert!(
        acp_err
            .as_deref()
            .is_some_and(|m| m.contains(".ps1") || m.contains("PowerShell")),
        "unexpected acp err: {acp_err:?}"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}
