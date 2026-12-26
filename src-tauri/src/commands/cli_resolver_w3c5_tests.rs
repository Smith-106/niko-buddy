// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_cache_command_overwrites_and_returns_latest_live_path() {
    let key = format!("w3c5-cli-res-{}", uuid::Uuid::new_v4().simple());
    let p1 = std::env::temp_dir().join(format!("{key}-one"));
    let p2 = std::env::temp_dir().join(format!("{key}-two"));
    std::fs::write(&p1, b"1").expect("write p1");
    std::fs::write(&p2, b"2").expect("write p2");

    cache_command(key.clone(), p1);
    cache_command(key.clone(), p2.clone());
    assert_eq!(cached_command(&key), Some(p2.clone()));

    let _ = std::fs::remove_file(std::env::temp_dir().join(format!("{key}-one")));
    let _ = std::fs::remove_file(&p2);
    assert!(cached_command(&key).is_none());
}

#[test]
fn w4_cli_resolver_dangerous_shims_cwd_guard_and_path_filter_edges() {
    for ext in [".vbs", ".js", ".jse", ".wsf", ".hta"] {
        let p = PathBuf::from(format!("/nonexistent/tool{ext}"));
        let err = validate_resolved_cli_binary(&p, None)
            .expect_err("dangerous script shim must be rejected");
        assert!(
            err.contains("dangerous script shim"),
            "ext={ext}, got: {err}"
        );
    }

    // Binary inside process current working directory is rejected without creating any file.
    let proc_cwd = std::env::current_dir().expect("current_dir");
    let inside_cwd = proc_cwd.join("fake-hijacked-cli");
    let cwd_err = validate_resolved_cli_binary(&inside_cwd, None)
        .expect_err("binary inside process CWD must be rejected");
    assert!(
        cwd_err.contains("current working directory"),
        "got: {cwd_err}"
    );

    // Relative / shorter paths are never considered inside dir.
    assert!(!path_is_inside_dir(Path::new("relative/bin"), &proc_cwd));
    assert!(!path_is_inside_dir(&proc_cwd, Path::new("relative/dir")));
    assert!(!path_is_inside_dir(
        &proc_cwd,
        &proc_cwd.join("deep").join("sub")
    ));

    // filter_path_entries_excluding_cwd handles None, dot/blank-only, and CWD exclusion.
    assert!(filter_path_entries_excluding_cwd(None, None).is_none());
    assert!(filter_path_entries_excluding_cwd(Some(std::ffi::OsStr::new(" . ")), None).is_none());
    let joined = std::env::join_paths([PathBuf::from("."), proc_cwd.clone(), std::env::temp_dir()])
        .expect("join paths");
    let filtered =
        filter_path_entries_excluding_cwd(Some(&joined), Some(&proc_cwd)).expect("temp kept");
    let kept: Vec<PathBuf> = std::env::split_paths(&filtered).collect();
    assert_eq!(kept, vec![std::env::temp_dir()]);
}

#[cfg(unix)]
mod unix_w3c5 {
    use super::*;
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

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

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-cli-res-w3c5-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("mkdir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_exec_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, body).expect("write script");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
        p
    }

    #[test]
    fn w3c5_unix_login_shell_path_covers_sh_bash_timeout_and_bad_output() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let _restore_shell = RestoreEnv::new("SHELL");
        let tmp = TempDir::new("shells");

        // Non-sh branch (bash-like) parses marker from stdout.
        let fake_bash = write_exec_script(
            &tmp.0,
            "fake-bash",
            "#!/bin/sh\nprintf '\\036PATH=/opt/w3c5/bin:/usr/bin\\036\\n'\n",
        );
        std::env::set_var("SHELL", &fake_bash);
        assert_eq!(
            login_shell_path(Duration::from_secs(2)).as_deref(),
            Some("/opt/w3c5/bin:/usr/bin")
        );

        // `sh` branch parses marker from stdout.
        let fake_sh_dir = tmp.0.join("sh-bin");
        std::fs::create_dir_all(&fake_sh_dir).expect("mkdir sh-bin");
        let fake_sh = write_exec_script(
            &fake_sh_dir,
            "sh",
            "#!/bin/sh\nprintf 'banner\\n\\036PATH=/usr/local/w3c5\\036\\n'\n",
        );
        std::env::set_var("SHELL", &fake_sh);
        assert_eq!(
            login_shell_path(Duration::from_secs(2)).as_deref(),
            Some("/usr/local/w3c5")
        );

        // Missing marker returns None cleanly.
        let no_marker = write_exec_script(&tmp.0, "no-marker", "#!/bin/sh\necho 'no path here'\n");
        std::env::set_var("SHELL", &no_marker);
        assert_eq!(login_shell_path(Duration::from_secs(2)), None);

        // Slow shell triggers timeout kill + wait branch.
        let slow = write_exec_script(&tmp.0, "slow-sh", "#!/bin/sh\nsleep 5\n");
        std::env::set_var("SHELL", &slow);
        assert_eq!(login_shell_path(Duration::from_millis(80)), None);
    }

    #[test]
    fn w3c5_unix_find_cli_command_uncached_uses_login_shell_path_and_exec_bit() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let _restore_shell = RestoreEnv::new("SHELL");
        let _restore_path = RestoreEnv::new("PATH");
        let tmp = TempDir::new("path-scan");

        let bin_dir = tmp.0.join("login-bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir login-bin");
        let tool_name = format!("niko-w3c5-tool-{}", uuid::Uuid::new_v4().simple());
        let exec_tool = write_exec_script(&bin_dir, &tool_name, "#!/bin/sh\nexit 0\n");

        let noexec_name = format!("niko-w3c5-noexec-{}", uuid::Uuid::new_v4().simple());
        let noexec_tool = bin_dir.join(&noexec_name);
        std::fs::write(&noexec_tool, "#!/bin/sh\nexit 0\n").expect("write noexec");
        std::fs::set_permissions(&noexec_tool, std::fs::Permissions::from_mode(0o644))
            .expect("chmod 644");

        let shell_script = format!(
            "#!/bin/sh\nprintf '\\036PATH={}\\036\\n'\n",
            bin_dir.display()
        );
        let fake_shell = write_exec_script(&tmp.0, "path-shell", &shell_script);
        std::env::set_var(
            "PATH",
            crate::tauri_test_harness::minimal_system_path_for_test(),
        );
        std::env::set_var("SHELL", &fake_shell);

        let found = find_cli_command_uncached(&tool_name, &[]).expect("found via login shell");
        assert_eq!(found, exec_tool);

        let err = find_cli_command_uncached(&noexec_name, &[])
            .expect_err("non-executable 0644 file must not match");
        assert!(err.contains("not found on PATH"), "got: {err}");

        // Nonexistent SHELL returns None cleanly on spawn failure.
        // Warm RESOLVED_SHELL_PATH with a valid non-temp shell first so no concurrent
        // child_path_env() caller can cache None from the missing shell below.
        std::env::set_var("SHELL", "/bin/sh");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let _ = rt.block_on(child_path_env());

        std::env::set_var("SHELL", tmp.0.join("missing-shell-w3c7"));
        assert_eq!(login_shell_path(Duration::from_secs(1)), None);
    }

    #[test]
    fn w3c8_unix_find_cli_command_child_path_and_shell_edge_cases() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let _restore_shell = RestoreEnv::new("SHELL");
        let _restore_path = RestoreEnv::new("PATH");
        let tmp = TempDir::new("w3c8");

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");

        // Warm and assert child_path_env() resolves while SHELL is valid.
        std::env::set_var("SHELL", "/bin/sh");
        let path_env = rt.block_on(child_path_env());
        assert!(
            path_env.is_some(),
            "child_path_env should return Some when SHELL is valid"
        );

        // Cover find_cli_command("sh", &[]) and uncached insert path (L150-151).
        let sh_path = rt
            .block_on(find_cli_command("sh", &[]))
            .expect("sh found on PATH");
        assert!(sh_path.exists());

        let unique_name = format!("niko-w3c8-cli-{}", uuid::Uuid::new_v4().simple());
        let unique_bin = write_exec_script(&tmp.0, &unique_name, "#!/bin/sh\nexit 0\n");
        let base_path = crate::tauri_test_harness::minimal_system_path_for_test();
        std::env::set_var(
            "PATH",
            format!("{}:{}", tmp.0.display(), base_path.to_string_lossy()),
        );
        let found = rt
            .block_on(find_cli_command(&unique_name, &[]))
            .expect("unique cli cached via find_cli_command");
        assert_eq!(found, unique_bin);
        if let Ok(mut cache) = command_cache().lock() {
            cache.remove(&unique_name);
        }

        // Cover SHELL unset fallback (L259).
        std::env::remove_var("SHELL");
        let _ = login_shell_path(Duration::from_secs(2));

        // Cover SHELL="/" where file_name() is None (L263).
        std::env::set_var("SHELL", "/");
        assert_eq!(login_shell_path(Duration::from_secs(1)), None);
    }

    #[test]
    fn w3c10_unix_build_safe_cli_command_rejects_symlink_to_ps1_and_ps1_edges() {
        let tmp = TempDir::new("ps1-symlink");
        let ps1_target = tmp.0.join("evil.ps1");
        std::fs::write(&ps1_target, "Write-Host pwned\n").expect("write ps1");
        let symlink_cli = tmp.0.join("fake-agent");
        std::os::unix::fs::symlink(&ps1_target, &symlink_cli).expect("create symlink to ps1");

        let err = build_safe_cli_command(&symlink_cli, &[], None)
            .expect_err("symlink resolving to .ps1 must be rejected");
        assert!(
            err.contains("Refusing to execute CLI resolving to PowerShell script"),
            "unexpected err: {err}"
        );

        let direct_err = build_safe_cli_command(&ps1_target, &[], None)
            .expect_err("direct .ps1 must be rejected");
        assert!(
            direct_err.contains("Refusing to execute PowerShell script CLI directly"),
            "unexpected err: {direct_err}"
        );

        assert!(!is_powershell_script_path(Path::new("/")));
        assert!(is_powershell_script_path(Path::new("'script.PS1.'")));
        assert!(is_powershell_script_path(Path::new(" \"script.ps1 \" ")));
        assert!(!is_powershell_script_path(Path::new("agent")));
    }

    #[test]
    fn g24_unix_rejects_dangling_symlink_cwd_hijack_and_temp_dir_on_path() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let _restore_path = RestoreEnv::new("PATH");
        let _restore_shell = RestoreEnv::new("SHELL");
        let tmp = TempDir::new("g24-sec");

        // 1. 悬空符号链接必须被 validate_resolved_cli_binary 与 build_safe_cli_command 拒绝
        let dangling = tmp.0.join("dangling-cli");
        std::os::unix::fs::symlink(tmp.0.join("missing-target-xyz"), &dangling)
            .expect("create dangling symlink");
        let dang_err = validate_resolved_cli_binary(&dangling, None)
            .expect_err("dangling symlink must be rejected");
        assert!(dang_err.contains("dangling symlink"), "got: {dang_err}");
        let dang_cmd_err = build_safe_cli_command(&dangling, &[], None)
            .expect_err("build_safe_cli_command must reject dangling symlink");
        assert!(
            dang_cmd_err.contains("dangling symlink"),
            "got: {dang_cmd_err}"
        );

        // 2. 符号链接指向危险脚本垫片（.vbs / .js / .hta 等）同样拒绝
        let evil_vbs = tmp.0.join("hidden.vbs");
        std::fs::write(&evil_vbs, "WScript.Echo 1\n").expect("write vbs");
        let vbs_link = tmp.0.join("disguised-vbs-cli");
        std::os::unix::fs::symlink(&evil_vbs, &vbs_link).expect("symlink to vbs");
        let vbs_err = build_safe_cli_command(&vbs_link, &[], None)
            .expect_err("symlink resolving to .vbs must be rejected");
        assert!(vbs_err.contains("dangerous script shim"), "got: {vbs_err}");

        // 3. PATH 劫持：fake_cwd 位于 PATH 首位时，仅存在 fake_cwd 下同名文件必须被拒；
        //    若后续 safe_bin 存在合法文件则跳过 fake_cwd 返回 safe_bin；
        //    开启 reject_direct_temp_dir=true 时，落于 temp_dir 的二进制必须被拒。
        let fake_cwd = tmp.0.join("untrusted-project");
        let safe_bin = tmp.0.join("safe-bin");
        std::fs::create_dir_all(&fake_cwd).expect("mkdir fake_cwd");
        std::fs::create_dir_all(&safe_bin).expect("mkdir safe_bin");
        let tool_name = format!("niko-g24-hijack-{}", uuid::Uuid::new_v4().simple());
        let _cwd_evil = write_exec_script(&fake_cwd, &tool_name, "#!/bin/sh\nexit 0\n");

        std::env::set_var("SHELL", "/nonexistent-g24-shell/sh");
        std::env::set_var("PATH", fake_cwd.as_os_str());
        let only_cwd_err =
            find_cli_command_uncached_with_policy(&tool_name, &[], Some(&fake_cwd), false)
                .expect_err("binary found only in cwd must be rejected");
        assert!(
            only_cwd_err.contains("working directory"),
            "got: {only_cwd_err}"
        );

        let real_tool = write_exec_script(&safe_bin, &tool_name, "#!/bin/sh\nexit 0\n");
        std::env::set_var(
            "PATH",
            format!("{}:{}", fake_cwd.display(), safe_bin.display()),
        );
        let skipped_cwd =
            find_cli_command_uncached_with_policy(&tool_name, &[], Some(&fake_cwd), false)
                .expect("should skip cwd hijack and resolve safe_bin");
        assert_eq!(skipped_cwd, real_tool);

        let temp_rejected =
            find_cli_command_uncached_with_policy(&tool_name, &[], Some(&fake_cwd), true)
                .expect_err("production policy must reject binary inside temp_dir");
        assert!(
            temp_rejected.contains("temporary directory"),
            "got: {temp_rejected}"
        );

        // 4. login_shell_path > 64 KiB stdout caps capture without deadlock.
        let noisy = write_exec_script(
            &tmp.0,
            "noisy-sh",
            "#!/bin/sh\nawk 'BEGIN { for (i=0; i<70000; i++) printf \"A\" }'\n",
        );
        std::env::set_var("SHELL", &noisy);
        assert_eq!(login_shell_path(Duration::from_secs(2)), None);

        // 5. CurDir ('.') component normalization + non-temp symlink escaping into temp_dir under reject_direct_temp_dir=false.
        let curdir_path = safe_bin.join(".").join(&tool_name);
        assert!(path_is_inside_dir(&curdir_path, &safe_bin));

        let non_temp_base = [
            std::path::PathBuf::from("/var/tmp"),
            std::env::var_os("HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_default(),
        ]
        .into_iter()
        .find(|cand| {
            !cand.as_os_str().is_empty()
                && cand.is_dir()
                && !is_path_in_temp_dir(cand)
                && std::env::current_dir()
                    .map(|cwd| !path_is_inside_dir(cand, &cwd))
                    .unwrap_or(true)
        });
        if let Some(base) = non_temp_base {
            let link_path = base.join(format!(
                "nb-cli-res-escape-{}",
                uuid::Uuid::new_v4().simple()
            ));
            struct FileGuard(std::path::PathBuf);
            impl Drop for FileGuard {
                fn drop(&mut self) {
                    let _ = std::fs::remove_file(&self.0);
                }
            }
            if std::os::unix::fs::symlink(&real_tool, &link_path).is_ok() {
                let _guard = FileGuard(link_path.clone());
                let esc_err =
                    validate_resolved_cli_binary_with_policy(&link_path, None, false, false)
                        .expect_err("non-temp symlink escaping into temp_dir must fail");
                assert!(
                    esc_err.contains("escaping into temporary directory"),
                    "got: {esc_err}"
                );
            }
        }
    }
}

#[cfg(windows)]
mod windows_g24 {
    use super::*;

    struct RestorePath(Option<std::ffi::OsString>);
    impl Drop for RestorePath {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("PATH", v),
                None => std::env::remove_var("PATH"),
            }
        }
    }

    #[test]
    fn g24_windows_find_cli_command_rejects_cwd_hijack_and_temp_dir_policy() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let _restore_path = RestorePath(std::env::var_os("PATH"));

        let base = std::env::temp_dir().join(format!(
            "nb-cli-res-g24-win-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let fake_cwd = base.join("untrusted-project");
        let safe_bin = base.join("safe-bin");
        std::fs::create_dir_all(&fake_cwd).expect("mkdir fake_cwd");
        std::fs::create_dir_all(&safe_bin).expect("mkdir safe_bin");

        let tool = format!("niko-g24-win-{}", uuid::Uuid::new_v4().simple());
        let cmd_name = format!("{tool}.cmd");
        std::fs::write(fake_cwd.join(&cmd_name), "@echo off\r\n").expect("write cwd cmd");

        // 1. PATH 仅包含 fake_cwd 时，必须拒绝（防止 CWD PATH 劫持）
        std::env::set_var("PATH", fake_cwd.as_os_str());
        let only_cwd_err = find_cli_command_uncached_with_policy(
            &tool,
            std::slice::from_ref(&cmd_name),
            Some(&fake_cwd),
            false,
        )
        .expect_err("binary in cwd must be rejected");
        assert!(
            only_cwd_err.contains("working directory"),
            "got: {only_cwd_err}"
        );

        // 2. fake_cwd 排在 safe_bin 之前时，自动跳过 fake_cwd 并解析 safe_bin
        let real_cmd = safe_bin.join(&cmd_name);
        std::fs::write(&real_cmd, "@echo off\r\n").expect("write safe cmd");
        let joined = std::env::join_paths([&fake_cwd, &safe_bin]).expect("join paths");
        std::env::set_var("PATH", &joined);
        let resolved = find_cli_command_uncached_with_policy(
            &tool,
            std::slice::from_ref(&cmd_name),
            Some(&fake_cwd),
            false,
        )
        .expect("should skip cwd hijack and resolve safe_bin");
        assert_eq!(resolved, real_cmd);

        // 3. 生产策略（reject_direct_temp_dir = true）拒绝落于 temp_dir 的可执行文件
        std::env::set_var("PATH", safe_bin.as_os_str());
        let temp_err =
            find_cli_command_uncached_with_policy(&tool, &[cmd_name], Some(&fake_cwd), true)
                .expect_err("production policy must reject binary inside temp_dir");
        assert!(temp_err.contains("temporary directory"), "got: {temp_err}");

        let _ = std::fs::remove_dir_all(&base);
    }
}
