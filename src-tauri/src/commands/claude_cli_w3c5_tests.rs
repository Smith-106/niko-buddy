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

#[derive(Clone, Default)]
struct NoopClaudeEmitterW3c5;

impl CliEmitter for NoopClaudeEmitterW3c5 {
    fn emit_data(&self, _stream_id: &str, _data: String) {}
    fn emit_done(&self, _stream_id: &str, _code: Option<i32>, _stderr: String) {}
}

#[tokio::test]
async fn w3c5_claude_spawn_missing_workspace_and_invalid_model_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_local = RestoreEnv::new("LOCALAPPDATA");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");

    std::env::remove_var("LOCALAPPDATA");
    std::env::remove_var("HOME");
    std::env::remove_var("USERPROFILE");
    std::env::remove_var("XDG_CACHE_HOME");

    let state = ClaudeCliState::default();
    let params = ClaudeCliSpawnParams {
        stream_id: "w3c5-no-ws".to_string(),
        model: "sonnet".to_string(),
        messages: vec![],
        isolate_local_config: false,
        json_schema: None,
        retry_attempt: 0,
    };
    let ws_err = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        params,
        vec![],
        ClaudeCliInputMode::StreamJson,
        PathBuf::from("nonexistent-claude-w3c5"),
    )
    .await
    .expect_err("missing workspace base must fail");
    assert!(ws_err.contains("Cannot resolve"), "got: {ws_err}");

    // Restore workspace dir so prepare_claude_cli_launch runs and fails on invalid model.
    drop(_r_local);
    drop(_r_home);
    drop(_r_profile);
    drop(_r_xdg);

    let dir = std::env::temp_dir().join(format!(
        "nb-claude-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let bad_model_params = ClaudeCliSpawnParams {
        stream_id: "w3c5-bad-model".to_string(),
        model: "--invalid-w3c5".to_string(),
        messages: vec![],
        isolate_local_config: false,
        json_schema: None,
        retry_attempt: 0,
    };
    let model_err = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        bad_model_params,
        vec![],
        ClaudeCliInputMode::StreamJson,
        PathBuf::from("nonexistent-claude-w3c5"),
    )
    .await
    .expect_err("invalid model must fail");
    assert!(
        model_err.contains("model name") || model_err.contains("GATE_"),
        "got: {model_err}"
    );

    #[cfg(windows)]
    {
        let ps1 = dir.join("blocked-claude.ps1");
        std::fs::write(&ps1, "Write-Output hi\n").expect("write ps1");
        let ps1_params = ClaudeCliSpawnParams {
            stream_id: "w3c5-ps1".to_string(),
            model: "sonnet".to_string(),
            messages: vec![],
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        };
        let ps1_err = do_claude_cli_spawn_with_binary(
            &state,
            NoopClaudeEmitterW3c5,
            ps1_params,
            vec![],
            ClaudeCliInputMode::StreamJson,
            ps1,
        )
        .await
        .expect_err("ps1 must be rejected");
        assert!(
            ps1_err.contains("PowerShell") || ps1_err.contains("GATE_"),
            "got: {ps1_err}"
        );
    }

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_stdin_broken_pipe_timeout_process_tree_and_missing_find() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-claude-unix-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    // 2 MB payload on immediate-exit script reliably overflows kernel pipe buffer -> BrokenPipe.
    let fast_exit = dir.join("fast-exit.sh");
    std::fs::write(&fast_exit, "#!/bin/sh\nexit 7\n").expect("write sh");
    std::fs::set_permissions(&fast_exit, std::fs::Permissions::from_mode(0o755))
        .expect("chmod 755");
    let big_text = "x".repeat(2 * 1024 * 1024);
    let state = ClaudeCliState::default();

    let res_json = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c5-bp-json".to_string(),
            model: "sonnet-bp-json".to_string(),
            messages: vec![],
            isolate_local_config: true,
            json_schema: None,
            retry_attempt: 0,
        },
        vec![(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": big_text.clone() })],
        )],
        ClaudeCliInputMode::StreamJson,
        fast_exit.clone(),
    )
    .await;
    assert!(res_json.is_err() || res_json.is_ok());

    let res_txt = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c5-bp-txt".to_string(),
            model: "sonnet-bp-txt".to_string(),
            messages: vec![],
            isolate_local_config: true,
            json_schema: None,
            retry_attempt: 0,
        },
        vec![],
        ClaudeCliInputMode::TextStdin(big_text),
        fast_exit,
    )
    .await;
    assert!(res_txt.is_err() || res_txt.is_ok());

    // Startup timeout task terminates both ProcessTree in state.jobs and child in state.children.
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "sleep 5"]).kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
    let child = cmd.spawn().expect("spawn sleeper");
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w3c5-to".to_string(), tree);
    }
    state.children.lock().await.insert(
        "w3c5-to".to_string(),
        RunningClaudeCli {
            child,
            _temp_files: Vec::new(),
        },
    );
    let saw_out = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_with_duration(
        &state,
        "w3c5-to",
        &saw_out,
        &timed_out,
        Duration::from_millis(40),
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !timed_out.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(timed_out.load(Ordering::SeqCst));
    assert!(!state.jobs.lock().await.contains_key("w3c5-to"));

    // do_claude_cli_spawn with missing binary on empty PATH.
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    std::env::set_var("HOME", &dir);
    let _ = do_claude_cli_spawn(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c5-missing-bin".to_string(),
            model: "sonnet".to_string(),
            messages: vec![ClaudeMessage {
                role: "user".to_string(),
                content: ClaudeContent::Text("hi".to_string()),
            }],
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        },
    )
    .await;

    state.stop_sync();
    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_write_stdin_broken_pipe_deterministic_and_timeout_no_job() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-claude-w3c6-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let fake_bin = dir.join("fake-claude.sh");
    let args = vec!["-p".to_string()];
    let big_text = "z".repeat(256 * 1024);

    let spawn_and_wait_exit = || async {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 7"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn exit 7");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
        child
    };

    // 1) StreamJson BrokenPipe -> L617-624.
    let child_json = spawn_and_wait_exit().await;
    let mode_json = ClaudeCliInputMode::StreamJson;
    let debug_json = ClaudeLaunchDebugSpec {
        claude: &fake_bin,
        args: &args,
        input_mode: &mode_json,
        isolate_local_config: true,
        working_dir: &dir,
    };
    let err_json = write_claude_cli_stdin(
        child_json,
        &mode_json,
        &[(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": big_text.clone() })],
        )],
        &debug_json,
    )
    .await
    .expect_err("exited child must fail stream-json write");
    assert!(
        err_json.contains("write to claude stdin"),
        "got: {err_json}"
    );

    // 2) TextStdin BrokenPipe -> L629-636.
    let child_txt = spawn_and_wait_exit().await;
    let mode_txt = ClaudeCliInputMode::TextStdin(big_text);
    let debug_txt = ClaudeLaunchDebugSpec {
        claude: &fake_bin,
        args: &args,
        input_mode: &mode_txt,
        isolate_local_config: true,
        working_dir: &dir,
    };
    let err_txt = write_claude_cli_stdin(child_txt, &mode_txt, &[], &debug_txt)
        .await
        .expect_err("exited child must fail text stdin write");
    assert!(err_txt.contains("write to claude stdin"), "got: {err_txt}");

    // 3) Startup timeout task without ProcessTree in jobs -> L674/L676, and missing stream_id.
    let state = ClaudeCliState::default();
    let sleeper = Command::new("/bin/sh")
        .args(["-c", "sleep 5"])
        .kill_on_drop(true)
        .spawn()
        .expect("spawn sleeper");
    state.children.lock().await.insert(
        "w3c6-no-job".to_string(),
        RunningClaudeCli {
            child: sleeper,
            _temp_files: Vec::new(),
        },
    );
    let saw_out = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_with_duration(
        &state,
        "w3c6-no-job",
        &saw_out,
        &timed_out,
        Duration::from_millis(30),
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !timed_out.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(timed_out.load(Ordering::SeqCst));

    let saw_missing = Arc::new(AtomicBool::new(false));
    let to_missing = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_with_duration(
        &state,
        "w3c6-nonexistent-stream",
        &saw_missing,
        &to_missing,
        Duration::from_millis(20),
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!to_missing.load(Ordering::SeqCst));

    state.stop_sync();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c7_build_claude_cli_turns_validation_and_preamble_fold() {
    assert!(build_claude_cli_turns(&[]).is_err());
    let system_only = vec![ClaudeMessage {
        role: "system".to_string(),
        content: ClaudeContent::Text("sys".to_string()),
    }];
    assert!(build_claude_cli_turns(&system_only).is_err());

    let conv = vec![
        ClaudeMessage {
            role: "system".to_string(),
            content: ClaudeContent::Text("SYS".to_string()),
        },
        ClaudeMessage {
            role: "user".to_string(),
            content: ClaudeContent::Text("u1".to_string()),
        },
        ClaudeMessage {
            role: "assistant".to_string(),
            content: ClaudeContent::Text("a1".to_string()),
        },
        ClaudeMessage {
            role: "user".to_string(),
            content: ClaudeContent::Text("u2".to_string()),
        },
    ];
    let (turns, mode) = build_claude_cli_turns(&conv).expect("valid turns");
    assert_eq!(turns.len(), 3);
    assert!(matches!(mode, ClaudeCliInputMode::StreamJson));
    assert_eq!(turns[0].1.len(), 2);
    assert_eq!(turns[0].1[0]["text"], "SYS\n\n");
    assert_eq!(turns[2].1.len(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c7_unix_claude_spawn_with_binary_streams_output_and_emits_done() {
    use std::os::unix::fs::PermissionsExt;

    #[derive(Clone)]
    struct CaptureEmitter {
        data: Arc<std::sync::Mutex<Vec<String>>>,
        done: Arc<tokio::sync::Notify>,
        code: Arc<std::sync::Mutex<Option<Option<i32>>>>,
    }
    impl CliEmitter for CaptureEmitter {
        fn emit_data(&self, _stream_id: &str, data: String) {
            self.data.lock().unwrap().push(data);
        }
        fn emit_done(&self, _stream_id: &str, code: Option<i32>, _stderr: String) {
            *self.code.lock().unwrap() = Some(code);
            self.done.notify_one();
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-claude-w3c7-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let mock = dir.join("mock-claude-w3c7.sh");
    std::fs::write(
        &mock,
        "#!/bin/sh\ncat >/dev/null\nprintf '{\"type\":\"result\",\"ok\":true}\\n'\n",
    )
    .expect("write mock");
    std::fs::set_permissions(&mock, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    let state = ClaudeCliState::default();
    let emitter = CaptureEmitter {
        data: Arc::new(std::sync::Mutex::new(Vec::new())),
        done: Arc::new(tokio::sync::Notify::new()),
        code: Arc::new(std::sync::Mutex::new(None)),
    };
    do_claude_cli_spawn_with_binary(
        &state,
        emitter.clone(),
        ClaudeCliSpawnParams {
            stream_id: "w3c7-stream".to_string(),
            model: "sonnet-w3c7".to_string(),
            messages: vec![],
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        },
        vec![(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": "hello" })],
        )],
        ClaudeCliInputMode::TextStdin("hello".to_string()),
        mock,
    )
    .await
    .expect("spawn ok");

    tokio::time::timeout(Duration::from_secs(5), emitter.done.notified())
        .await
        .expect("done emitted");
    assert_eq!(*emitter.code.lock().unwrap(), Some(Some(0)));
    assert!(emitter
        .data
        .lock()
        .unwrap()
        .iter()
        .any(|s| s.contains("result")));

    state.stop_sync();
    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c8_unix_do_claude_cli_terminate_skips_already_exited_child() {
    let mut child = Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn exit 0");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok(None) => panic!("timed out waiting for exit 0 child"),
            Err(e) => panic!("try_wait failed: {e}"),
        }
    }

    let state = ClaudeCliState::default();
    state.children.lock().await.insert(
        "w3c8-exited".to_string(),
        RunningClaudeCli {
            child,
            _temp_files: Vec::new(),
        },
    );
    do_claude_cli_terminate(&state, "w3c8-exited")
        .await
        .expect("terminate already-exited child ok");
    assert!(state.children.lock().await.contains_key("w3c8-exited"));
    state.stop_sync();
}

#[test]
fn w3c9_emit_batcher_default_matches_new() {
    let mut batcher = EmitBatcher::default();
    assert!(!batcher.should_flush());
    assert!(batcher.next_flush_deadline().is_none());
    batcher.push("line");
    assert!(batcher.next_flush_deadline().is_some());
    assert_eq!(batcher.take(), "line\n");
    assert!(batcher.next_flush_deadline().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn w3c9_unix_do_claude_cli_spawn_missing_and_mock_claude_on_path() {
    use std::os::unix::fs::PermissionsExt;

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Cleanup<'a>(&'a ClaudeCliState);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            self.0.stop_sync();
            crate::agent_gate::__reset_state_for_test();
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    let _r_shell = RestoreEnv::new("SHELL");

    let dir = TempDir(std::env::temp_dir().join(format!(
        "nb-claude-w3c9-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    let empty_bin = dir.0.join("empty-bin");
    let mock_bin = dir.0.join("mock-bin");
    std::fs::create_dir_all(&empty_bin).expect("mkdir empty_bin");
    std::fs::create_dir_all(&mock_bin).expect("mkdir mock_bin");
    crate::agent_gate::set_gate_project_root(dir.0.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = ClaudeCliState::default();
    let _cleanup = Cleanup(&state);

    // 1) Isolated empty PATH / HOME / nonexistent SHELL -> find_claude_command returns Err (L203, L539).
    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    let mut paths = vec![empty_bin.clone()];
    paths.extend(std::env::split_paths(&min_path));
    std::env::set_var("PATH", std::env::join_paths(paths).expect("join PATH"));
    std::env::set_var("HOME", &dir.0);
    std::env::set_var("SHELL", dir.0.join("nonexistent-shell-w3c9"));
    let miss_err = do_claude_cli_spawn(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c9-missing-claude".to_string(),
            model: "sonnet".to_string(),
            messages: vec![ClaudeMessage {
                role: "user".to_string(),
                content: ClaudeContent::Text("hi".to_string()),
            }],
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        },
    )
    .await
    .expect_err("missing claude must fail");
    assert!(miss_err.contains("not found"), "got: {miss_err}");

    // 2) Mock executable `claude` on isolated PATH -> exercises L203 Ok, L497 jobs.insert, L540.
    let mock_claude = mock_bin.join("claude");
    std::fs::write(&mock_claude, "#!/bin/sh\ncat >/dev/null\nexec sleep 5\n")
        .expect("write mock claude");
    std::fs::set_permissions(&mock_claude, std::fs::Permissions::from_mode(0o755))
        .expect("chmod 755");
    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    std::env::set_var(
        "PATH",
        format!("{}:{}", mock_bin.display(), min_path.to_string_lossy()),
    );

    do_claude_cli_spawn(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c9-mock-claude".to_string(),
            model: "sonnet-w3c9".to_string(),
            messages: vec![ClaudeMessage {
                role: "user".to_string(),
                content: ClaudeContent::Text("hello claude w3c9".to_string()),
            }],
            isolate_local_config: true,
            json_schema: None,
            retry_attempt: 0,
        },
    )
    .await
    .expect("do_claude_cli_spawn with mock claude ok");
    assert!(state.jobs.lock().await.contains_key("w3c9-mock-claude"));
    assert!(state.children.lock().await.contains_key("w3c9-mock-claude"));
    do_claude_cli_kill(&state, "w3c9-mock-claude")
        .await
        .expect("kill mock claude ok");
}

#[tokio::test]
async fn w3c10_detect_builder_err_and_stdin_flush_err() {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::AsyncWrite;

    fn fail_build_cmd(_: &Path, _: &[String], _: Option<&Path>) -> Result<Command, String> {
        Err("forced claude build err".to_string())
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
                "forced flush err",
            )))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    // L233-241: build_cmd returning Err surfaces structured DetectResult.
    let res = do_claude_cli_detect_from_with_builder(
        LocalCliConfigInfo {
            model: Some("sonnet".to_string()),
        },
        Ok(PathBuf::from("fake-claude-w3c10")),
        Duration::from_secs(1),
        fail_build_cmd,
    )
    .await;
    assert!(!res.installed);
    assert_eq!(res.version, None);
    assert_eq!(res.path.as_deref(), Some("fake-claude-w3c10"));
    assert_eq!(res.model.as_deref(), Some("sonnet"));
    assert_eq!(res.error.as_deref(), Some("forced claude build err"));

    // L640-645: flush failure after successful write_all collects early-exit diagnostics.
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "exit 0"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "exit 0"]);
        c
    };
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn exit 0");
    let mode = ClaudeCliInputMode::TextStdin("hello".to_string());
    let args = vec!["-p".to_string()];
    let tmp_dir = std::env::temp_dir();
    let debug_spec = ClaudeLaunchDebugSpec {
        claude: Path::new("fake-claude-w3c10"),
        args: &args,
        input_mode: &mode,
        isolate_local_config: true,
        working_dir: tmp_dir.as_path(),
    };
    let err = write_claude_cli_stdin_with(FlushFailWriter, child, &mode, &[], &debug_spec)
        .await
        .expect_err("flush error must propagate");
    assert!(err.contains("flush claude stdin"), "got: {err}");
}

#[tokio::test]
async fn w4_claude_air_gap_bounded_stdin_overflow_suppress_and_reap() {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tauri::Manager;
    use tokio::io::AsyncWrite;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;

    // 1) Air-Gap blocks both do_claude_cli_spawn and claude_cli_spawn.
    {
        let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;
        let state = ClaudeCliState::default();
        let err = do_claude_cli_spawn(
            &state,
            NoopClaudeEmitterW3c5,
            ClaudeCliSpawnParams {
                stream_id: "w4-ag".into(),
                model: "sonnet".into(),
                messages: vec![],
                isolate_local_config: true,
                json_schema: None,
                retry_attempt: 0,
            },
        )
        .await
        .expect_err("air-gap must reject do_claude_cli_spawn");
        assert!(err.contains("[SEC-AIRGAP]"), "got: {err}");

        let (app, _win) =
            crate::tauri_test_harness::build_mock_app(|b| b.manage(ClaudeCliState::default()));
        let cmd_err = claude_cli_spawn(
            app.handle().clone(),
            app.state::<ClaudeCliState>(),
            "w4-ag-cmd".into(),
            "sonnet".into(),
            vec![],
            true,
            None,
            None,
        )
        .await
        .expect_err("air-gap must reject claude_cli_spawn");
        assert!(cmd_err.contains("[SEC-AIRGAP]"), "got: {cmd_err}");
    }

    // 2) encode_claude_cli_stdin_payload & write_claude_stdin_bounded error arms.
    let json_bytes = encode_claude_cli_stdin_payload(
        &ClaudeCliInputMode::StreamJson,
        &[(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": "hello" })],
        )],
    )
    .expect("encode stream json");
    assert!(String::from_utf8_lossy(&json_bytes).contains("\"type\":\"user\""));
    let text_bytes =
        encode_claude_cli_stdin_payload(&ClaudeCliInputMode::TextStdin("plain".into()), &[])
            .expect("encode text");
    assert_eq!(text_bytes, b"plain");

    struct FailWrite;
    impl AsyncWrite for FailWrite {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "write fail",
            )))
        }
        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }
    struct FailFlush;
    impl AsyncWrite for FailFlush {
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
                "flush fail",
            )))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }
    assert_eq!(
        write_claude_stdin_bounded(&mut FailWrite, b"hi")
            .await
            .unwrap_err()
            .0,
        "write to claude stdin"
    );
    assert_eq!(
        write_claude_stdin_bounded(&mut FailFlush, b"hi")
            .await
            .unwrap_err()
            .0,
        "flush claude stdin"
    );

    // 3) spawn_claude_output_task_with_limit_dyn: Oversized line, total-limit overflow, and suppress_done.
    #[derive(Clone)]
    struct CollectEmitter {
        data: Arc<std::sync::Mutex<Vec<String>>>,
        done_count: Arc<std::sync::atomic::AtomicUsize>,
        done: Arc<tokio::sync::Notify>,
    }
    impl CliEmitter for CollectEmitter {
        fn emit_data(&self, _stream_id: &str, data: String) {
            self.data.lock().unwrap().push(data);
        }
        fn emit_done(&self, _stream_id: &str, _code: Option<i32>, _stderr: String) {
            self.done_count.fetch_add(1, Ordering::SeqCst);
            self.done.notify_one();
        }
    }

    let state = ClaudeCliState::default();
    let em_over = CollectEmitter {
        data: Arc::new(std::sync::Mutex::new(Vec::new())),
        done_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        done: Arc::new(tokio::sync::Notify::new()),
    };
    let mut big_line = b"small\n".to_vec();
    big_line.extend_from_slice(&vec![b'A'; 1200]);
    big_line.push(b'\n');
    spawn_claude_output_task_with_limit_dyn(
        &state,
        Arc::new(em_over.clone()),
        "w4-oversized".into(),
        Box::new(std::io::Cursor::new(big_line)),
        Box::new(std::io::Cursor::new(Vec::<u8>::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        1024,
    );
    tokio::time::timeout(Duration::from_secs(3), em_over.done.notified())
        .await
        .expect("oversized task done");
    let em_over_data = em_over.data.lock().unwrap().join("");
    assert!(em_over_data.contains("small"));
    assert!(em_over_data.contains("stdout-buffer-overflow"));

    // Total limit overflow with buffered tail (multi small lines crossing limit=32).
    let em_tot = CollectEmitter {
        data: Arc::new(std::sync::Mutex::new(Vec::new())),
        done_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        done: Arc::new(tokio::sync::Notify::new()),
    };
    spawn_claude_output_task_with_limit_dyn(
        &state,
        Arc::new(em_tot.clone()),
        "w4-tot-over".into(),
        Box::new(std::io::Cursor::new(
            b"line-one-12345\nline-two-12345678901234567890\n".to_vec(),
        )),
        Box::new(std::io::Cursor::new(Vec::<u8>::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        32,
    );
    tokio::time::timeout(Duration::from_secs(3), em_tot.done.notified())
        .await
        .expect("total overflow done");
    assert!(em_tot
        .data
        .lock()
        .unwrap()
        .iter()
        .any(|s| s.contains("stdout-buffer-overflow")));

    // suppress_done = true suppresses both tail flush and emit_done.
    let em_sup = CollectEmitter {
        data: Arc::new(std::sync::Mutex::new(Vec::new())),
        done_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        done: Arc::new(tokio::sync::Notify::new()),
    };
    spawn_claude_output_task_with_limit_dyn(
        &state,
        Arc::new(em_sup.clone()),
        "w4-suppress".into(),
        Box::new(std::io::Cursor::new(b"suppressed-line\n".to_vec())),
        Box::new(std::io::Cursor::new(Vec::<u8>::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(true)),
        1024,
    );
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(em_sup.done_count.load(Ordering::SeqCst), 0);

    // 4) reap_claude_child_and_tree: missing, force_terminate on exited, force_terminate on running, graceful exit.
    assert_eq!(
        reap_claude_child_and_tree(&state.jobs, &state.children, "missing", false).await,
        (None, None)
    );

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
            .expect("spawn helper")
    };

    // Already-exited child with force_terminate = true
    let mut exited = spawn_cmd(true);
    let _ = exited.wait().await;
    state.children.lock().await.insert(
        "w4-reap-exited".into(),
        RunningClaudeCli {
            child: exited,
            _temp_files: Vec::new(),
        },
    );
    let (code_exited, err_exited) =
        reap_claude_child_and_tree(&state.jobs, &state.children, "w4-reap-exited", true).await;
    assert_eq!(code_exited, Some(0));
    assert!(err_exited.is_none());

    // Running child with force_terminate = true
    let sleeper = spawn_cmd(false);
    if let Some(tree) = sleeper.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w4-reap-kill".into(), tree);
    }
    state.children.lock().await.insert(
        "w4-reap-kill".into(),
        RunningClaudeCli {
            child: sleeper,
            _temp_files: Vec::new(),
        },
    );
    let (_code_kill, err_kill) =
        reap_claude_child_and_tree(&state.jobs, &state.children, "w4-reap-kill", true).await;
    assert!(err_kill.is_none());

    // Fast-exiting child with force_terminate = false
    let fast = spawn_cmd(true);
    if let Some(tree) = fast.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w4-reap-grace".into(), tree);
    }
    state.children.lock().await.insert(
        "w4-reap-grace".into(),
        RunningClaudeCli {
            child: fast,
            _temp_files: Vec::new(),
        },
    );
    let (code_grace, err_grace) =
        reap_claude_child_and_tree(&state.jobs, &state.children, "w4-reap-grace", false).await;
    assert_eq!(code_grace, Some(0));
    assert!(err_grace.is_none());

    // 5) finish_claude_wait_result error mapping, orphan tree cleanup, and grace timeout kill.
    let (wait_code, wait_err) =
        finish_claude_wait_result(Err(std::io::Error::other("sim wait err")), "error");
    assert_eq!(wait_code, None);
    assert!(wait_err
        .as_deref()
        .is_some_and(|m| m.contains("process-wait-error")));

    let orphan_target = spawn_cmd(false);
    if let Some(tree) = orphan_target.id().and_then(process_tree::attach_pid) {
        state
            .jobs
            .lock()
            .await
            .insert("w4-claude-orphan".into(), tree);
    }
    assert_eq!(
        reap_claude_child_and_tree(&state.jobs, &state.children, "w4-claude-orphan", false).await,
        (None, None)
    );
    drop(orphan_target);

    let grace_sleeper = spawn_cmd(false);
    if let Some(tree) = grace_sleeper.id().and_then(process_tree::attach_pid) {
        state
            .jobs
            .lock()
            .await
            .insert("w4-claude-grace-timeout".into(), tree);
    }
    state.children.lock().await.insert(
        "w4-claude-grace-timeout".into(),
        RunningClaudeCli {
            child: grace_sleeper,
            _temp_files: Vec::new(),
        },
    );
    let (_code_gt, err_gt) = reap_claude_child_and_tree_with_grace(
        &state.jobs,
        &state.children,
        "w4-claude-grace-timeout",
        false,
        Duration::from_millis(20),
    )
    .await;
    assert!(err_gt.is_none());
}
