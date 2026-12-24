// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c3_validate_cli_model_name_length_and_stale_cache_eviction() {
    let too_long = "a".repeat(MAX_CLI_MODEL_LEN + 1);
    let err = validate_cli_model_name(&too_long).expect_err("oversized model must fail");
    assert!(err.contains("exceeds"), "got: {err}");

    let stale_key = format!("w3c3-stale-{}", uuid::Uuid::new_v4().simple());
    let missing_path = std::env::temp_dir().join(format!("{stale_key}-gone"));
    cache_command(stale_key.clone(), missing_path);
    assert!(cached_command(&stale_key).is_none());

    let live_key = format!("w3c3-live-{}", uuid::Uuid::new_v4().simple());
    let live_path = std::env::temp_dir().join(format!("{live_key}-bin"));
    std::fs::write(&live_path, b"stub").expect("write stub");
    cache_command(live_key.clone(), live_path.clone());
    assert_eq!(cached_command(&live_key), Some(live_path.clone()));
    let _ = std::fs::remove_file(&live_path);
}

#[cfg(windows)]
#[test]
fn w3c3_windows_batch_program_metachar_and_missing_npm_dir() {
    let dir = std::env::temp_dir().join(format!(
        "nb-cli-res-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let bad_cmd = dir.join("custom&bad.cmd");
    std::fs::write(&bad_cmd, "@echo off\r\n").expect("write cmd");
    assert!(build_safe_cli_command(&bad_cmd, &["--version".to_string()], Some(&dir)).is_err());
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(
        find_windows_cli_command_with_env("claude", &["claude.cmd".to_string()], None, None),
        None
    );

    let missing = format!("niko-missing-w3c3-{}", uuid::Uuid::new_v4().simple());
    assert!(find_cli_command_uncached(&missing, &[format!("{missing}.cmd")]).is_err());
}

#[cfg(windows)]
#[test]
fn w3c4_windows_find_cli_command_uncached_falls_back_to_appdata_npm() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = std::env::temp_dir().join(format!(
        "nb-cli-res-w3c4-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let npm_dir = dir.join("npm");
    std::fs::create_dir_all(&npm_dir).expect("mkdir npm");
    let unique = format!("niko-w3c4-fallback-{}", uuid::Uuid::new_v4().simple());
    let shim = npm_dir.join(format!("{unique}.cmd"));
    std::fs::write(&shim, "@echo off\r\n").expect("write shim");

    struct RestoreAppData(Option<std::ffi::OsString>);
    impl Drop for RestoreAppData {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("APPDATA", v),
                None => std::env::remove_var("APPDATA"),
            }
        }
    }
    let _restore = RestoreAppData(std::env::var_os("APPDATA"));
    std::env::set_var("APPDATA", &dir);

    let resolved = find_cli_command_uncached(&unique, &[format!("{unique}.cmd")])
        .expect("fallback finds shim in APPDATA/npm");
    assert_eq!(resolved, shim);

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn w3c3_unix_login_shell_path_and_find_cli_command_uncached() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let saved_shell = std::env::var_os("SHELL");
    struct RestoreShell(Option<std::ffi::OsString>);
    impl Drop for RestoreShell {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("SHELL", v),
                None => std::env::remove_var("SHELL"),
            }
        }
    }
    let _restore = RestoreShell(saved_shell);

    // 先用有效 SHELL 预热 RESOLVED_SHELL_PATH OnceLock，避免并发窗口把全局缓存污染为 None。
    std::env::set_var("SHELL", "/bin/sh");
    let _ = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt")
        .block_on(crate::commands::cli_resolver::child_path_env());

    std::env::set_var("SHELL", "/nonexistent-w3c3-shell/sh");
    assert_eq!(login_shell_path(Duration::from_millis(200)), None);

    std::env::set_var("SHELL", "/bin/sh");
    let _ = login_shell_path(Duration::from_secs(2));

    assert!(find_cli_command_uncached("sh", &[]).is_ok());
    let missing = format!("niko-missing-w3c3-{}", uuid::Uuid::new_v4().simple());
    let err = find_cli_command_uncached(&missing, &[]).expect_err("missing cli");
    assert!(err.contains("not found on PATH"), "got: {err}");
}

#[test]
fn g24_validate_resolved_cli_binary_rejects_dangerous_shims_cwd_and_temp_dir() {
    // 1. 拒绝全部 6 种危险脚本垫片扩展名（大小写不敏感、尾点/空白/引号均拦截）
    for bad_name in [
        "claude.ps1",
        "claude.PS1.",
        "claude.vbs",
        "claude.VBS ",
        "claude.js",
        "claude.jse",
        "claude.wsf",
        "claude.hta",
        "\"claude.HTA.\"",
    ] {
        #[cfg(windows)]
        let path = PathBuf::from(r"C:\Program Files\DemoCli").join(bad_name);
        #[cfg(not(windows))]
        let path = PathBuf::from("/usr/local/bin").join(bad_name);

        let err = validate_resolved_cli_binary(&path, None).expect_err(&format!(
            "validate_resolved_cli_binary must reject {bad_name}"
        ));
        assert!(
            err.contains("PowerShell") || err.contains("dangerous script shim"),
            "unexpected err for {bad_name}: {err}"
        );

        let cmd_err = build_safe_cli_command(&path, &["--version".to_string()], None)
            .expect_err(&format!("build_safe_cli_command must reject {bad_name}"));
        assert!(
            cmd_err.contains("PowerShell") || cmd_err.contains("dangerous script shim"),
            "unexpected build_safe_cli_command err for {bad_name}: {cmd_err}"
        );
    }

    // 2. 拒绝落于显式工作目录（cwd）内的同名二进制（防恶意项目目录 CWD PATH 劫持）
    #[cfg(windows)]
    let (fake_project_dir, safe_bin_path) = (
        PathBuf::from(r"C:\Users\demo\malicious-novel-repo"),
        PathBuf::from(r"C:\Program Files\Claude\claude.exe"),
    );
    #[cfg(not(windows))]
    let (fake_project_dir, safe_bin_path) = (
        PathBuf::from("/opt/demo/malicious-novel-repo"),
        PathBuf::from("/usr/local/bin/claude"),
    );

    let cwd_hijack_bin = fake_project_dir.join("claude.exe");
    let cwd_err = validate_resolved_cli_binary(&cwd_hijack_bin, Some(&fake_project_dir))
        .expect_err("binary inside explicit cwd must be rejected");
    assert!(
        cwd_err.contains("working directory"),
        "unexpected cwd err: {cwd_err}"
    );

    // 3. 拒绝落于当前进程工作目录（std::env::current_dir）内的二进制
    if let Ok(proc_cwd) = std::env::current_dir() {
        let proc_cwd_bin = proc_cwd.join("hijack-claude.exe");
        let proc_err = validate_resolved_cli_binary(&proc_cwd_bin, None)
            .expect_err("binary inside process current_dir must be rejected");
        assert!(
            proc_err.contains("current working directory"),
            "unexpected proc cwd err: {proc_err}"
        );
        assert!(
            build_safe_cli_command(&proc_cwd_bin, &[], None).is_err(),
            "build_safe_cli_command must also reject binary in process current_dir"
        );
    }

    // 4. 拒绝落于临时目录（std::env::temp_dir）内的二进制
    let temp_bin = std::env::temp_dir().join("g24-temp-hijack-claude.exe");
    let temp_err = validate_resolved_cli_binary(&temp_bin, None)
        .expect_err("binary inside temp_dir must be rejected");
    assert!(
        temp_err.contains("temporary directory"),
        "unexpected temp err: {temp_err}"
    );

    // 5. 合法安装目录且不在 cwd/temp 内的普通可执行文件放行
    assert!(
        validate_resolved_cli_binary(&safe_bin_path, Some(&fake_project_dir)).is_ok(),
        "legitimate binary outside cwd and temp_dir must pass"
    );

    // 6. Windows AppData/npm 回退同样跳过所有 6 种危险脚本垫片
    #[cfg(windows)]
    {
        let root = std::env::temp_dir().join(format!(
            "nb-cli-res-g24-shims-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let npm_dir = root.join("npm");
        std::fs::create_dir_all(&npm_dir).expect("mkdir npm");
        let mut candidates = Vec::new();
        for ext in [".ps1", ".vbs", ".js", ".jse", ".wsf", ".hta"] {
            let name = format!("evil-cli{ext}");
            std::fs::write(npm_dir.join(&name), "payload").expect("write shim");
            candidates.push(name);
        }
        assert_eq!(
            find_windows_cli_command_with_env("evil-cli", &candidates, Some(&root), None),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
