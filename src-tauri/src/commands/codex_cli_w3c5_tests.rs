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

#[derive(Clone)]
struct NoopEmitterW3c5;

impl CodexEmitter for NoopEmitterW3c5 {
    fn emit_data(&self, _stream_id: &str, _data: String) {}
    fn emit_done(&self, _stream_id: &str, _code: Option<i32>, _stderr: String, _stdout: String) {}
}

#[test]
fn w3c5_combine_io_errors_covers_all_four_arms() {
    assert_eq!(combine_io_errors(None, None), None);
    assert_eq!(
        combine_io_errors(Some("out".to_string()), None).as_deref(),
        Some("out")
    );
    assert_eq!(
        combine_io_errors(None, Some("wait".to_string())).as_deref(),
        Some("wait")
    );
    assert_eq!(
        combine_io_errors(Some("out".to_string()), Some("wait".to_string())).as_deref(),
        Some("out; wait")
    );
}

#[tokio::test]
async fn w3c5_do_codex_cli_detect_from_missing_binary() {
    let local_cfg = LocalCliConfigInfo {
        model: Some("gpt-5".to_string()),
    };
    let res = do_codex_cli_detect_from(
        local_cfg,
        Err("`codex` not found on PATH".to_string()),
        Duration::from_secs(1),
    )
    .await;
    assert!(!res.installed);
    assert_eq!(res.version, None);
    assert_eq!(res.path, None);
    assert_eq!(res.model.as_deref(), Some("gpt-5"));
    assert!(res.error.unwrap_or_default().contains("not found"));
}

#[tokio::test]
async fn w3c5_codex_spawn_with_bin_fails_closed_without_workspace_base() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_local = RestoreEnv::new("LOCALAPPDATA");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");

    std::env::remove_var("LOCALAPPDATA");
    std::env::remove_var("HOME");
    std::env::remove_var("USERPROFILE");
    std::env::remove_var("XDG_CACHE_HOME");

    let state = CodexCliState::default();
    let err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "s-no-ws-w3c5".to_string(),
        "gpt-5".to_string(),
        "hello".to_string(),
        false,
        None,
        std::path::PathBuf::from("nonexistent-codex-w3c5"),
    )
    .await
    .expect_err("missing workspace base must fail closed");
    assert!(err.contains("Cannot resolve"), "got: {err}");
}

#[tokio::test]
async fn w3c5_codex_spawn_with_bin_large_prompt_on_immediate_exit() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    #[cfg(windows)]
    let fast_exit = {
        let p = dir.join("fast_exit.cmd");
        std::fs::write(&p, "@echo off\r\nexit /b 1\r\n").expect("write cmd");
        p
    };
    #[cfg(not(windows))]
    let fast_exit = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("fast_exit.sh");
        std::fs::write(&p, "#!/bin/sh\nexit 1\n").expect("write sh");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
        p
    };

    let state = CodexCliState::default();
    let big_prompt = "a".repeat(2 * 1024 * 1024);
    let _ = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "s-fast-exit-w3c5".to_string(),
        String::new(),
        big_prompt,
        false,
        Some(1),
        fast_exit,
    )
    .await;

    state.stop_sync();
    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_probe_non_exec_and_spawn_attaches_process_tree_and_kills() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-unix-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    // 0644 non-executable script triggers permission-denied spawn error.
    let noexec = dir.join("codex-noexec");
    std::fs::write(&noexec, "#!/bin/sh\necho 1.0\n").expect("write noexec");
    std::fs::set_permissions(&noexec, std::fs::Permissions::from_mode(0o644)).expect("chmod 644");
    let noexec_res = probe_codex_version_with_timeout(&noexec, None, Duration::from_secs(2)).await;
    assert!(!noexec_res.installed);
    assert!(noexec_res
        .error
        .unwrap_or_default()
        .contains("Failed to spawn `codex`"));

    // 0755 executable script verifies version probe and spawn + process_tree attach + kill.
    let exec_ok = dir.join("codex-ok");
    std::fs::write(&exec_ok, "#!/bin/sh\necho codex-w3c5-1.0\n").expect("write exec");
    std::fs::set_permissions(&exec_ok, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
    let ok_res = probe_codex_version_with_timeout(&exec_ok, None, Duration::from_secs(2)).await;
    assert!(ok_res.installed);
    assert_eq!(ok_res.version.as_deref(), Some("codex-w3c5-1.0"));

    let sleeper = dir.join("codex-sleep");
    std::fs::write(&sleeper, "#!/bin/sh\ncat >/dev/null\nsleep 10\n").expect("write sleeper");
    std::fs::set_permissions(&sleeper, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    let state = CodexCliState::default();
    do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "s-unix-job-w3c5".to_string(),
        String::new(),
        "keep alive".to_string(),
        true,
        Some(1),
        sleeper,
    )
    .await
    .expect("unix spawn sleeper ok");
    assert!(state.jobs.lock().await.contains_key("s-unix-job-w3c5"));
    do_codex_cli_kill(&state, "s-unix-job-w3c5")
        .await
        .expect("kill ok");
    assert!(!state.jobs.lock().await.contains_key("s-unix-job-w3c5"));

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_take_pipes_write_broken_pipe_and_missing_bin() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;

    // 1) take_codex_child_pipes covers all three missing handle error paths deterministically.
    let make_child = || {
        Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn sh")
    };
    let mut c_no_in = make_child();
    let _ = c_no_in.stdin.take();
    assert!(take_codex_child_pipes(&mut c_no_in)
        .unwrap_err()
        .contains("Missing stdin handle"));
    let _ = c_no_in.wait().await;

    let mut c_no_out = make_child();
    let _ = c_no_out.stdout.take();
    assert!(take_codex_child_pipes(&mut c_no_out)
        .unwrap_err()
        .contains("Missing stdout handle"));
    let _ = c_no_out.wait().await;

    let mut c_no_err = make_child();
    let _ = c_no_err.stderr.take();
    assert!(take_codex_child_pipes(&mut c_no_err)
        .unwrap_err()
        .contains("Missing stderr handle"));
    let _ = c_no_err.wait().await;

    // 2) Already-exited child triggers BrokenPipe deterministically in write_codex_cli_stdin.
    let mut exited = make_child();
    let (mut stdin, _stdout, _stderr) = take_codex_child_pipes(&mut exited).expect("take pipes");
    let _ = tokio::time::timeout(Duration::from_secs(2), exited.wait()).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    let payload = "x".repeat(256 * 1024);
    let write_err = write_codex_cli_stdin(&mut stdin, &payload)
        .await
        .expect_err("write to exited child stdin must fail");
    assert!(
        write_err.contains("Failed to write to codex stdin")
            || write_err.contains("Failed to flush codex stdin"),
        "got: {write_err}"
    );

    // 3) do_codex_cli_spawn with minimal PATH exercises find_codex_command().await?.
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c6-home-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let _ = std::fs::create_dir_all(&dir);
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    std::env::set_var("HOME", &dir);
    let state = CodexCliState::default();
    let _ = do_codex_cli_spawn(
        &state,
        NoopEmitterW3c5,
        "w3c6-missing-bin".to_string(),
        String::new(),
        "hello".to_string(),
        false,
        None,
    )
    .await;
    state.stop_sync();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c7_append_capped_line_utf8_and_spawn_early_errors() {
    let mut buf = String::new();
    // Multi-byte UTF-8 truncation: '中' is 3 bytes; limit 4 keeps only '中' + '\n'.
    append_capped_line(&mut buf, "中中", 4);
    assert_eq!(buf, "中\n");
    // Already at limit -> no-op early return.
    append_capped_line(&mut buf, "more", 4);
    assert_eq!(buf, "中\n");

    let mut exact = String::new();
    append_capped_line(&mut exact, "abcd", 4);
    assert_eq!(exact, "abcd");
}

#[cfg(unix)]
#[tokio::test]
async fn w3c7_unix_codex_probe_errors_timeout_and_output_task_read_error() {
    use std::os::unix::fs::PermissionsExt;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncRead, ReadBuf};

    struct FailRead;
    impl AsyncRead for FailRead {
        fn poll_read(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "forced stdout read err",
            )))
        }
    }

    #[derive(Clone)]
    struct DoneCapture {
        done: Arc<tokio::sync::Notify>,
        stderr: Arc<std::sync::Mutex<String>>,
    }
    impl CodexEmitter for DoneCapture {
        fn emit_data(&self, _stream_id: &str, _data: String) {}
        fn emit_done(&self, _stream_id: &str, _code: Option<i32>, stderr: String, _stdout: String) {
            *self.stderr.lock().unwrap() = stderr;
            self.done.notify_one();
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c7-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let empty_err_sh = dir.join("empty-err.sh");
    std::fs::write(&empty_err_sh, "#!/bin/sh\nexit 3\n").expect("write");
    std::fs::set_permissions(&empty_err_sh, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let r1 = probe_codex_version_with_timeout(&empty_err_sh, None, Duration::from_secs(2)).await;
    assert!(!r1.installed);
    assert!(r1.error.unwrap_or_default().contains("exited with"));

    let secret_err_sh = dir.join("secret-err.sh");
    std::fs::write(
        &secret_err_sh,
        "#!/bin/sh\necho 'Authorization: Bearer secret-codex-tok' >&2\nexit 4\n",
    )
    .expect("write");
    std::fs::set_permissions(&secret_err_sh, std::fs::Permissions::from_mode(0o755))
        .expect("chmod");
    let r2 = probe_codex_version_with_timeout(&secret_err_sh, None, Duration::from_secs(2)).await;
    assert!(!r2.installed);
    let e2 = r2.error.unwrap_or_default();
    assert!(e2.contains("[REDACTED]"), "got: {e2}");
    assert!(!e2.contains("secret-codex-tok"), "got: {e2}");

    let slow_sh = dir.join("slow.sh");
    std::fs::write(&slow_sh, "#!/bin/sh\nsleep 5\n").expect("write");
    std::fs::set_permissions(&slow_sh, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let r3 = probe_codex_version_with_timeout(&slow_sh, None, Duration::from_millis(80)).await;
    assert!(!r3.installed);
    assert!(r3.error.unwrap_or_default().contains("timed out"));

    let state = CodexCliState::default();
    let empty_err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "w3c7-empty".to_string(),
        String::new(),
        "   ".to_string(),
        false,
        None,
        empty_err_sh.clone(),
    )
    .await
    .expect_err("empty prompt must fail");
    assert!(empty_err.contains("No prompt"), "got: {empty_err}");

    let bad_model_err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "w3c7-bad-model".to_string(),
        "--inject".to_string(),
        "hello".to_string(),
        false,
        None,
        empty_err_sh,
    )
    .await
    .expect_err("bad model must fail");
    assert!(bad_model_err.contains("model name"), "got: {bad_model_err}");

    // Exercise spawn_codex_output_task_with_limits stdout read error + non-empty stderr + timed_out.
    let capture = DoneCapture {
        done: Arc::new(tokio::sync::Notify::new()),
        stderr: Arc::new(std::sync::Mutex::new(String::new())),
    };
    let timed_out = Arc::new(AtomicBool::new(true));
    spawn_codex_output_task_with_limits(
        &state,
        Arc::new(capture.clone()),
        "w3c7-fail-read".to_string(),
        Box::new(FailRead),
        Box::new(std::io::Cursor::new(b"some stderr\n".to_vec())),
        timed_out,
        2,
        64,
        64,
    );
    tokio::time::timeout(Duration::from_secs(3), capture.done.notified())
        .await
        .expect("done emitted");
    let stderr_out = capture.stderr.lock().unwrap().clone();
    assert!(stderr_out.contains("some stderr"), "got: {stderr_out}");
    assert!(
        stderr_out.contains("timed out") || stderr_out.contains("stdout-read-error"),
        "got: {stderr_out}"
    );

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c8_unix_do_codex_cli_spawn_with_mock_codex_on_path() {
    use std::os::unix::fs::PermissionsExt;

    struct TempDir(std::path::PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Cleanup<'a>(&'a CodexCliState);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            self.0.stop_sync();
            crate::agent_gate::__reset_state_for_test();
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");

    let dir = TempDir(std::env::temp_dir().join(format!(
        "nb-codex-w3c8-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    std::fs::create_dir_all(&dir.0).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.0.clone());
    crate::agent_gate::__reset_state_for_test();

    let mock_codex = dir.0.join("codex");
    std::fs::write(&mock_codex, "#!/bin/sh\ncat >/dev/null\nexec sleep 5\n")
        .expect("write mock codex");
    std::fs::set_permissions(&mock_codex, std::fs::Permissions::from_mode(0o755))
        .expect("chmod 755");

    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    std::env::set_var(
        "PATH",
        format!("{}:{}", dir.0.display(), min_path.to_string_lossy()),
    );
    std::env::set_var("HOME", &dir.0);

    let state = CodexCliState::default();
    let _cleanup = Cleanup(&state);

    do_codex_cli_spawn(
        &state,
        NoopEmitterW3c5,
        "w3c8-mock-codex".to_string(),
        String::new(),
        "hello codex w3c8".to_string(),
        true,
        Some(1),
    )
    .await
    .expect("do_codex_cli_spawn ok");
    assert!(state.children.lock().await.contains_key("w3c8-mock-codex"));
    do_codex_cli_kill(&state, "w3c8-mock-codex")
        .await
        .expect("kill mock codex ok");
}

#[cfg(unix)]
#[tokio::test]
async fn w3c9_unix_codex_spawn_empty_path_errors_strictly() {
    struct TempDir(std::path::PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Cleanup<'a>(&'a CodexCliState);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            self.0.stop_sync();
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    let _r_shell = RestoreEnv::new("SHELL");

    let dir = TempDir(std::env::temp_dir().join(format!(
        "nb-codex-w3c9-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    let empty_bin = dir.0.join("empty-bin");
    std::fs::create_dir_all(&empty_bin).expect("mkdir empty_bin");
    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    let mut paths = vec![empty_bin.clone()];
    paths.extend(std::env::split_paths(&min_path));
    std::env::set_var("PATH", std::env::join_paths(paths).expect("join PATH"));
    std::env::set_var("HOME", &dir.0);
    std::env::set_var("SHELL", dir.0.join("nonexistent-shell-w3c9"));

    let state = CodexCliState::default();
    let _cleanup = Cleanup(&state);
    let err = do_codex_cli_spawn(
        &state,
        NoopEmitterW3c5,
        "w3c9-empty-path".to_string(),
        String::new(),
        "hello codex w3c9".to_string(),
        false,
        None,
    )
    .await
    .expect_err("missing codex on empty PATH must fail");
    assert!(err.contains("not found"), "got: {err}");
}

#[tokio::test]
async fn w3c10_probe_builder_err_path_override_and_stdin_flush_err() {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::AsyncWrite;

    fn fail_build_cmd(
        _: &std::path::Path,
        _: &[String],
        _: Option<&std::path::Path>,
    ) -> Result<Command, String> {
        Err("forced codex build err".to_string())
    }

    struct FlushFailWriter;
    impl AsyncWrite for FlushFailWriter {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "forced codex flush err",
            )))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    struct TempDir(std::path::PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // L178-186: build_cmd returning Err surfaces DetectResult without spawning.
    let res_err = probe_codex_version_with_builder(
        std::path::Path::new("fake-codex-w3c10"),
        Some("gpt-5".to_string()),
        Duration::from_secs(1),
        Some("/custom/w3c10/bin".to_string()),
        fail_build_cmd,
    )
    .await;
    assert!(!res_err.installed);
    assert_eq!(res_err.version, None);
    assert_eq!(res_err.path.as_deref(), Some("fake-codex-w3c10"));
    assert_eq!(res_err.model.as_deref(), Some("gpt-5"));
    assert_eq!(res_err.error.as_deref(), Some("forced codex build err"));

    // L191: path_env_override = Some(...) applies PATH directly without RESOLVED_SHELL_PATH.
    let dir = TempDir(std::env::temp_dir().join(format!(
        "nb-codex-w3c10-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    std::fs::create_dir_all(&dir.0).expect("mkdir");
    #[cfg(windows)]
    let script = {
        let p = dir.0.join("echo-path.cmd");
        std::fs::write(&p, "@echo off\r\necho %PATH%\r\n").expect("write cmd");
        p
    };
    #[cfg(not(windows))]
    let script = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.0.join("echo-path.sh");
        std::fs::write(&p, "#!/bin/sh\necho \"$PATH\"\n").expect("write sh");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
        p
    };
    let marker = "custom-w3c10-path-marker";
    #[cfg(windows)]
    let custom_path = format!("{marker};{}", std::env::var("PATH").unwrap_or_default());
    #[cfg(not(windows))]
    let custom_path = marker.to_string();
    let res_ok = probe_codex_version_with_builder(
        &script,
        None,
        Duration::from_secs(2),
        Some(custom_path),
        super::super::cli_resolver::build_safe_cli_command,
    )
    .await;
    assert!(res_ok.installed, "err: {:?}", res_ok.error);
    assert!(
        res_ok
            .version
            .as_deref()
            .is_some_and(|v| v.contains(marker)),
        "got: {:?}",
        res_ok.version
    );

    // L348: flush failure after successful write_all.
    let mut writer = FlushFailWriter;
    let flush_err = write_codex_cli_stdin_to(&mut writer, "hello")
        .await
        .expect_err("flush error must propagate");
    assert!(
        flush_err.contains("Failed to flush codex stdin"),
        "got: {flush_err}"
    );
}

#[tokio::test]
async fn w4_codex_air_gap_oversized_suppress_cleanup_and_reap() {
    use tauri::Manager;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;

    // 1) Air-Gap blocks both do_codex_cli_spawn and codex_cli_spawn.
    {
        let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;
        let state = CodexCliState::default();
        let err = do_codex_cli_spawn(
            &state,
            NoopEmitterW3c5,
            "w4-ag".into(),
            String::new(),
            "hello".into(),
            true,
            None,
        )
        .await
        .expect_err("air-gap must reject do_codex_cli_spawn");
        assert!(err.contains("[SEC-AIRGAP]"), "got: {err}");

        let (app, _win) =
            crate::tauri_test_harness::build_mock_app(|b| b.manage(CodexCliState::default()));
        let cmd_err = codex_cli_spawn(
            app.handle().clone(),
            app.state::<CodexCliState>(),
            "w4-ag-cmd".into(),
            String::new(),
            "hello".into(),
            true,
            None,
        )
        .await
        .expect_err("air-gap must reject codex_cli_spawn");
        assert!(cmd_err.contains("[SEC-AIRGAP]"), "got: {cmd_err}");
    }

    // 2) spawn_codex_output_task_with_limits_and_suppress: Oversized & suppress_done.
    #[derive(Clone)]
    struct CaptureCodex {
        done_count: Arc<std::sync::atomic::AtomicUsize>,
        done: Arc<tokio::sync::Notify>,
        stdout: Arc<std::sync::Mutex<String>>,
        stderr: Arc<std::sync::Mutex<String>>,
    }
    impl CodexEmitter for CaptureCodex {
        fn emit_data(&self, _stream_id: &str, _data: String) {}
        fn emit_done(&self, _stream_id: &str, _code: Option<i32>, stderr: String, stdout: String) {
            *self.stderr.lock().unwrap() = stderr;
            *self.stdout.lock().unwrap() = stdout;
            self.done_count.fetch_add(1, Ordering::SeqCst);
            self.done.notify_one();
        }
    }

    let state = CodexCliState::default();
    let cap_over = CaptureCodex {
        done_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        done: Arc::new(tokio::sync::Notify::new()),
        stdout: Arc::new(std::sync::Mutex::new(String::new())),
        stderr: Arc::new(std::sync::Mutex::new(String::new())),
    };
    let mut big = vec![b'B'; 1200];
    big.push(b'\n');
    spawn_codex_output_task_with_limits_and_suppress(
        &state,
        Arc::new(cap_over.clone()),
        "w4-codex-over".into(),
        Box::new(std::io::Cursor::new(big)),
        Box::new(std::io::Cursor::new(Vec::<u8>::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        1,
        1024,
        1024,
    );
    tokio::time::timeout(Duration::from_secs(3), cap_over.done.notified())
        .await
        .expect("oversized done");
    assert!(cap_over
        .stdout
        .lock()
        .unwrap()
        .contains("[stdout truncated]"));
    assert!(cap_over
        .stderr
        .lock()
        .unwrap()
        .contains("stdout-line-too-long"));

    let cap_sup = CaptureCodex {
        done_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        done: Arc::new(tokio::sync::Notify::new()),
        stdout: Arc::new(std::sync::Mutex::new(String::new())),
        stderr: Arc::new(std::sync::Mutex::new(String::new())),
    };
    spawn_codex_output_task_with_limits_and_suppress(
        &state,
        Arc::new(cap_sup.clone()),
        "w4-codex-sup".into(),
        Box::new(std::io::Cursor::new(b"hi\n".to_vec())),
        Box::new(std::io::Cursor::new(Vec::<u8>::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(true)),
        1,
        1024,
        1024,
    );
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(cap_sup.done_count.load(Ordering::SeqCst), 0);

    // 3) cleanup_codex_spawn_failure & reap_codex_child_and_tree.
    let spawn_cmd = |fast: bool| {
        #[cfg(windows)]
        let mut c = {
            let mut cmd = Command::new("cmd");
            if fast {
                cmd.args(["/C", "exit 0"]);
            } else {
                cmd.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
            }
            suppress_windows_console(&mut cmd);
            cmd
        };
        #[cfg(not(windows))]
        let mut c = {
            let mut cmd = Command::new("/bin/sh");
            if fast {
                cmd.args(["-c", "exit 0"]);
            } else {
                cmd.args(["-c", "sleep 5"]);
            }
            cmd
        };
        c.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn codex helper")
    };

    let c_clean = spawn_cmd(false);
    if let Some(tree) = c_clean.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w4-clean".into(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("w4-clean".into(), c_clean);
    cleanup_codex_spawn_failure(&state, "w4-clean").await;
    assert!(!state.children.lock().await.contains_key("w4-clean"));

    assert_eq!(
        reap_codex_child_and_tree(&state.jobs, &state.children, "missing", false).await,
        (None, None)
    );

    let c_kill = spawn_cmd(false);
    if let Some(tree) = c_kill.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w4-reap-kill".into(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("w4-reap-kill".into(), c_kill);
    let (_code_k, err_k) =
        reap_codex_child_and_tree(&state.jobs, &state.children, "w4-reap-kill", true).await;
    assert!(err_k.is_none());

    let c_fast = spawn_cmd(true);
    if let Some(tree) = c_fast.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w4-reap-fast".into(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("w4-reap-fast".into(), c_fast);
    let (code_f, err_f) =
        reap_codex_child_and_tree(&state.jobs, &state.children, "w4-reap-fast", false).await;
    assert_eq!(code_f, Some(0));
    assert!(err_f.is_none());

    // 4) finish_codex_wait_result error mapping, orphan tree cleanup, and grace timeout kill.
    let (wait_code, wait_err) =
        finish_codex_wait_result(Err(std::io::Error::other("sim wait err")), "error");
    assert_eq!(wait_code, None);
    assert!(wait_err
        .as_deref()
        .is_some_and(|m| m.contains("process-wait-error")));

    let c_orphan_target = spawn_cmd(false);
    if let Some(tree) = c_orphan_target.id().and_then(process_tree::attach_pid) {
        state
            .jobs
            .lock()
            .await
            .insert("w4-orphan-tree".into(), tree);
    }
    assert_eq!(
        reap_codex_child_and_tree(&state.jobs, &state.children, "w4-orphan-tree", false).await,
        (None, None)
    );
    drop(c_orphan_target);

    let c_grace_timeout = spawn_cmd(false);
    if let Some(tree) = c_grace_timeout.id().and_then(process_tree::attach_pid) {
        state
            .jobs
            .lock()
            .await
            .insert("w4-reap-grace-timeout".into(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("w4-reap-grace-timeout".into(), c_grace_timeout);
    let (_code_gt, err_gt) = reap_codex_child_and_tree_with_grace(
        &state.jobs,
        &state.children,
        "w4-reap-grace-timeout",
        false,
        Duration::from_millis(20),
    )
    .await;
    assert!(err_gt.is_none());

    // 5) stderr truncation and io_error exit_code arms (Some(0) -> Some(-1), Some(7) -> Some(7)).
    struct FailReadW4;
    impl tokio::io::AsyncRead for FailReadW4 {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            _buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "forced stdout read err w4",
            )))
        }
    }

    #[derive(Clone)]
    struct CaptureCodexCode {
        done: Arc<tokio::sync::Notify>,
        code: Arc<std::sync::Mutex<Option<i32>>>,
        stderr: Arc<std::sync::Mutex<String>>,
    }
    impl CodexEmitter for CaptureCodexCode {
        fn emit_data(&self, _stream_id: &str, _data: String) {}
        fn emit_done(&self, _stream_id: &str, code: Option<i32>, stderr: String, _stdout: String) {
            *self.code.lock().unwrap() = code;
            *self.stderr.lock().unwrap() = stderr;
            self.done.notify_one();
        }
    }

    let spawn_exit = |code: i32| {
        #[cfg(windows)]
        let mut c = {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", &format!("exit {code}")]);
            suppress_windows_console(&mut cmd);
            cmd
        };
        #[cfg(not(windows))]
        let mut c = {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", &format!("exit {code}")]);
            cmd
        };
        c.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn exit helper")
    };

    let cap_trunc = CaptureCodexCode {
        done: Arc::new(tokio::sync::Notify::new()),
        code: Arc::new(std::sync::Mutex::new(None)),
        stderr: Arc::new(std::sync::Mutex::new(String::new())),
    };
    state
        .children
        .lock()
        .await
        .insert("w4-codex-io0".into(), spawn_exit(0));
    spawn_codex_output_task_with_limits_and_suppress(
        &state,
        Arc::new(cap_trunc.clone()),
        "w4-codex-io0".into(),
        Box::new(FailReadW4),
        Box::new(std::io::Cursor::new(b"12345678901234567890\n".to_vec())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        1,
        1024,
        10,
    );
    tokio::time::timeout(Duration::from_secs(3), cap_trunc.done.notified())
        .await
        .expect("io0 done");
    assert_eq!(*cap_trunc.code.lock().unwrap(), Some(-1));
    assert!(cap_trunc
        .stderr
        .lock()
        .unwrap()
        .contains("[stderr truncated]"));

    let cap_io7 = CaptureCodexCode {
        done: Arc::new(tokio::sync::Notify::new()),
        code: Arc::new(std::sync::Mutex::new(None)),
        stderr: Arc::new(std::sync::Mutex::new(String::new())),
    };
    state
        .children
        .lock()
        .await
        .insert("w4-codex-io7".into(), spawn_exit(7));
    spawn_codex_output_task_with_limits_and_suppress(
        &state,
        Arc::new(cap_io7.clone()),
        "w4-codex-io7".into(),
        Box::new(FailReadW4),
        Box::new(std::io::Cursor::new(Vec::<u8>::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        1,
        1024,
        64,
    );
    tokio::time::timeout(Duration::from_secs(3), cap_io7.done.notified())
        .await
        .expect("io7 done");
    assert_eq!(*cap_io7.code.lock().unwrap(), Some(7));
}
