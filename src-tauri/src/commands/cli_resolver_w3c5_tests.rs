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
}
