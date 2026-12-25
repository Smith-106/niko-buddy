use super::*;
use std::path::{Path, PathBuf};
use tokio::sync::Notify;

#[allow(clippy::too_many_arguments)]
pub(super) async fn do_codex_cli_spawn<E: CodexEmitter>(
    state: &CodexCliState,
    emitter: E,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
) -> Result<(), String> {
    do_codex_cli_spawn_dyn(
        state,
        Arc::new(emitter),
        stream_id,
        model,
        prompt,
        isolate_local_config,
        timeout_minutes,
    )
    .await
}

pub(super) fn spawn_codex_output_task(
    state: &CodexCliState,
    emitter_task: Arc<dyn CodexEmitterDyn>,
    stream_id_task: String,
    stdout: BoxedAsyncRead,
    stderr: BoxedAsyncRead,
    timed_out: Arc<AtomicBool>,
    timeout_minutes: u64,
) {
    spawn_codex_output_task_with_limits(
        state,
        emitter_task,
        stream_id_task,
        stdout,
        stderr,
        timed_out,
        timeout_minutes,
        STDOUT_LIMIT_BYTES,
        STDERR_LIMIT_BYTES,
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_codex_output_task_with_limits(
    state: &CodexCliState,
    emitter_task: Arc<dyn CodexEmitterDyn>,
    stream_id_task: String,
    stdout: BoxedAsyncRead,
    stderr: BoxedAsyncRead,
    timed_out: Arc<AtomicBool>,
    timeout_minutes: u64,
    stdout_limit_bytes: usize,
    stderr_limit_bytes: usize,
) {
    spawn_codex_output_task_with_limits_and_suppress(
        state,
        emitter_task,
        stream_id_task,
        stdout,
        stderr,
        timed_out,
        Arc::new(AtomicBool::new(false)),
        timeout_minutes,
        stdout_limit_bytes,
        stderr_limit_bytes,
    );
}

#[test]
fn append_capped_line_appends_newline_when_space_remains() {
    let mut out = String::new();
    append_capped_line(&mut out, "hello", 16);
    assert_eq!(out, "hello\n");
}

#[test]
fn append_capped_line_never_exceeds_limit() {
    let mut out = String::new();
    append_capped_line(&mut out, "abcdef", 4);
    assert_eq!(out, "abcd");
    assert_eq!(out.len(), 4);
    append_capped_line(&mut out, "ignored", 4);
    assert_eq!(out, "abcd");
}

#[test]
fn append_capped_line_preserves_utf8_boundaries() {
    let mut out = String::new();
    append_capped_line(&mut out, "é水x", 5);
    assert_eq!(out, "é水");
    assert_eq!(out.len(), 5);
    assert!(std::str::from_utf8(out.as_bytes()).is_ok());
}

#[test]
fn codex_spawn_timeout_minutes_defaults_and_clamps() {
    assert_eq!(
        codex_spawn_timeout_minutes(None),
        DEFAULT_CODEX_SPAWN_TIMEOUT_MINUTES
    );
    assert_eq!(
        codex_spawn_timeout_minutes(Some(0)),
        MIN_CODEX_SPAWN_TIMEOUT_MINUTES
    );
    assert_eq!(codex_spawn_timeout_minutes(Some(42)), 42);
    assert_eq!(
        codex_spawn_timeout_minutes(Some(999)),
        MAX_CODEX_SPAWN_TIMEOUT_MINUTES
    );
}

#[test]
fn codex_args_do_not_isolate_local_config_by_default() {
    let args = build_codex_cli_args("gpt-5", false).unwrap();

    assert!(args
        .windows(3)
        .any(|pair| pair[0] == "-a" && pair[1] == "never" && pair[2] == "exec"));
    assert!(args.contains(&"--model".to_string()));
    assert!(args.contains(&"gpt-5".to_string()));
    assert!(!args.contains(&"--ignore-user-config".to_string()));
    assert!(!args.contains(&"--ignore-rules".to_string()));
}

#[test]
fn codex_args_can_isolate_user_config_and_rules() {
    let args = build_codex_cli_args("gpt-5", true).unwrap();
    let exec_pos = args.iter().position(|arg| arg == "exec").expect("exec arg");
    let ignore_config_pos = args
        .iter()
        .position(|arg| arg == "--ignore-user-config")
        .expect("ignore-user-config arg");
    let ignore_rules_pos = args
        .iter()
        .position(|arg| arg == "--ignore-rules")
        .expect("ignore-rules arg");

    assert!(ignore_config_pos > exec_pos);
    assert!(ignore_rules_pos > exec_pos);
}

#[test]
fn codex_args_do_not_isolate_user_api_key_by_default() {
    let args = build_codex_cli_args("gpt-5", false).unwrap();

    assert!(!args.contains(&"--ignore-user-config".to_string()));
    assert!(!args.contains(&"--ignore-rules".to_string()));
}

#[test]
fn codex_args_skip_model_flag_when_model_is_empty() {
    let args = build_codex_cli_args("", false).unwrap();
    assert!(!args.contains(&"--model".to_string()));
    assert_eq!(args.last().map(String::as_str), Some("-"));
}

#[test]
fn aud_s05_codex_args_reject_option_and_shell_injection_models() {
    for bad in ["--sandbox", "-a", "gpt-5&calc", "gpt-5 | whoami"] {
        let err = build_codex_cli_args(bad, true).expect_err("unsafe model must be rejected");
        assert!(err.contains("Invalid CLI model name"), "{err}");
    }
}

#[test]
fn codex_gate_target_covers_prompt_model_and_isolation() {
    // ISS-20261029-005
    let base = codex_gate_target("m", "p", false);
    assert!(base.contains("#req="), "{base}");
    assert_eq!(codex_gate_target("m", "p", false), base);
    for other in [
        codex_gate_target("m", "p2", false),
        codex_gate_target("m2", "p", false),
        codex_gate_target("m", "p", true),
    ] {
        assert_ne!(other, base);
    }
}

#[test]
fn codex_cli_stop_sync_is_non_blocking_on_empty_state() {
    let state = CodexCliState::default();
    state.stop_sync();
}

type DoneRecord = (String, Option<i32>, String, String);

#[derive(Clone, Default)]
struct MockCodexEmitter {
    data: Arc<std::sync::Mutex<Vec<(String, String)>>>,
    done: Arc<std::sync::Mutex<Vec<DoneRecord>>>,
    notify: Arc<Notify>,
}

impl CodexEmitter for MockCodexEmitter {
    fn emit_data(&self, stream_id: &str, data: String) {
        self.data
            .lock()
            .expect("data lock")
            .push((stream_id.to_string(), data));
    }

    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String) {
        self.done
            .lock()
            .expect("done lock")
            .push((stream_id.to_string(), code, stderr, stdout));
        self.notify.notify_waiters();
    }
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-codex-cov-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn write_fake_codex_script(dir: &Path, name: &str, win_body: &str, unix_body: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = unix_body;
        let path = dir.join(format!("{name}.cmd"));
        std::fs::write(&path, win_body).expect("write fake codex cmd");
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = win_body;
        let path = dir.join(name);
        std::fs::write(&path, unix_body).expect("write fake codex sh");
        let mut perms = std::fs::metadata(&path).expect("stat").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod");
        path
    }
}

#[test]
fn detect_result_serializes_and_cmd_helpers_configure_isolation() {
    let res = DetectResult {
        installed: true,
        version: Some("1.2.3".into()),
        path: Some("/bin/codex".into()),
        model: Some("gpt-5".into()),
        error: None,
    };
    let val = serde_json::to_value(&res).expect("serialize DetectResult");
    assert_eq!(val["installed"], true);
    assert_eq!(val["version"], "1.2.3");
    assert_eq!(val["model"], "gpt-5");

    let mut cmd = Command::new("codex");
    suppress_windows_console(&mut cmd);
    isolate_llm_api_key_env(&mut cmd);
    configure_piped_isolated_cmd(&mut cmd);

    let removed: Vec<String> = cmd
        .as_std()
        .get_envs()
        .filter(|(_, v)| v.is_none())
        .map(|(k, _)| k.to_string_lossy().into_owned())
        .collect();
    for key in [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_BASE_URL",
        "OPENAI_API_BASE",
        "ANTHROPIC_BASE_URL",
    ] {
        assert!(removed.contains(&key.to_string()), "missing removal {key}");
    }

    let args = build_codex_cli_args("   ", true).unwrap();
    assert!(!args.contains(&"--model".to_string()));
    assert!(args.contains(&"--ignore-user-config".to_string()));

    let _cfg = read_current_codex_local_config();
}

#[tokio::test]
async fn output_task_streams_flushes_batches_and_handles_tail() {
    let state = CodexCliState::default();
    let emitter = MockCodexEmitter::default();
    let (mut out_w, out_r) = tokio::io::duplex(65_536);
    let (mut err_w, err_r) = tokio::io::duplex(4_096);
    let timed_out = Arc::new(AtomicBool::new(false));

    let big_line = "a".repeat(9_000);
    let writer = tokio::spawn(async move {
        out_w
            .write_all(format!("{big_line}\ntail-line\n").as_bytes())
            .await
            .expect("write stdout");
        drop(out_w);
        err_w.write_all(b"diag-line\n").await.expect("write stderr");
        drop(err_w);
    });

    let notified = emitter.notify.notified();
    spawn_codex_output_task(
        &state,
        Arc::new(emitter.clone()),
        "s-batch".to_string(),
        Box::new(out_r),
        Box::new(err_r),
        timed_out,
        10,
    );
    writer.await.expect("writer join");
    tokio::time::timeout(Duration::from_secs(5), notified)
        .await
        .expect("done emitted");

    let data = emitter.data.lock().expect("data").clone();
    assert!(!data.is_empty());
    let combined: String = data
        .iter()
        .map(|(_, s)| s.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(combined.contains("tail-line"));

    let done = emitter.done.lock().expect("done").clone();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].0, "s-batch");
    assert_eq!(done[0].1, None);
    assert_eq!(done[0].2, "diag-line\n");
    assert!(done[0].3.contains("tail-line\n"));
}

#[tokio::test]
async fn output_task_handles_timeout_invalid_utf8_and_stderr_truncation() {
    let state = CodexCliState::default();

    let em1 = MockCodexEmitter::default();
    let (out_w1, out_r1) = tokio::io::duplex(64);
    let (err_w1, err_r1) = tokio::io::duplex(64);
    drop(out_w1);
    drop(err_w1);
    let n1 = em1.notify.notified();
    spawn_codex_output_task(
        &state,
        Arc::new(em1.clone()),
        "s-to-empty".to_string(),
        Box::new(out_r1),
        Box::new(err_r1),
        Arc::new(AtomicBool::new(true)),
        7,
    );
    tokio::time::timeout(Duration::from_secs(5), n1)
        .await
        .expect("done 1");
    let d1 = em1.done.lock().expect("d1").clone();
    assert_eq!(d1[0].1, Some(-1));
    assert_eq!(d1[0].2, "Codex CLI timed out after 7 minutes.");
    assert!(em1.data.lock().expect("data1").is_empty());

    let em2 = MockCodexEmitter::default();
    let (mut out_w2, out_r2) = tokio::io::duplex(64);
    let (mut err_w2, err_r2) = tokio::io::duplex(64);
    out_w2
        .write_all(&[0xff, 0xfe, b'\n'])
        .await
        .expect("bad utf8");
    drop(out_w2);
    err_w2.write_all(b"partial err\n").await.expect("err line");
    drop(err_w2);
    let n2 = em2.notify.notified();
    spawn_codex_output_task(
        &state,
        Arc::new(em2.clone()),
        "s-to-err".to_string(),
        Box::new(out_r2),
        Box::new(err_r2),
        Arc::new(AtomicBool::new(true)),
        3,
    );
    tokio::time::timeout(Duration::from_secs(5), n2)
        .await
        .expect("done 2");
    let d2 = em2.done.lock().expect("d2").clone();
    assert_eq!(d2[0].1, Some(-1));
    assert!(d2[0].2.contains("partial err"));
    assert!(d2[0].2.contains("timed out after 3 minutes."));

    let em3 = MockCodexEmitter::default();
    let (out_w3, out_r3) = tokio::io::duplex(64);
    let (mut err_w3, err_r3) = tokio::io::duplex(65_536);
    drop(out_w3);
    let err_writer = tokio::spawn(async move {
        let chunk = format!("{}\n", "x".repeat(1024));
        for _ in 0..1030 {
            if err_w3.write_all(chunk.as_bytes()).await.is_err() {
                break;
            }
        }
        drop(err_w3);
    });
    let n3 = em3.notify.notified();
    spawn_codex_output_task(
        &state,
        Arc::new(em3.clone()),
        "s-trunc".to_string(),
        Box::new(out_r3),
        Box::new(err_r3),
        Arc::new(AtomicBool::new(false)),
        1,
    );
    err_writer.await.expect("err writer");
    tokio::time::timeout(Duration::from_secs(5), n3)
        .await
        .expect("done 3");
    let d3 = em3.done.lock().expect("d3").clone();
    assert!(d3[0].2.ends_with("\n[stderr truncated]"));
}

#[tokio::test]
async fn kill_timeout_empty_prompt_locked_detect_and_busy_stop_sync() {
    let state = CodexCliState::default();
    do_codex_cli_kill(&state, "nonexistent-stream")
        .await
        .expect("kill unknown is ok");

    let timed_out = Arc::new(AtomicBool::new(false));
    spawn_codex_timeout_task(&state, "absent", 0, &timed_out);
    tokio::task::yield_now().await;
    assert!(!timed_out.load(Ordering::SeqCst));

    let unique_model = format!("w28-m-{}", uuid::Uuid::new_v4().simple());
    let err = do_codex_cli_spawn(
        &state,
        MockCodexEmitter::default(),
        "s-empty".to_string(),
        unique_model,
        "   \t\n ".to_string(),
        false,
        None,
    )
    .await
    .expect_err("empty prompt must fail");
    assert!(err.contains("No prompt"), "{err}");

    let _j = state.jobs.lock().await;
    let _c = state.children.lock().await;
    state.stop_sync();
    drop(_c);
    drop(_j);

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let locked_err = codex_cli_detect().await.err().expect("locked app denies");
    assert!(!locked_err.is_empty());
}

#[test]
fn wave2b_tauri_codex_emitter_and_command_locks_under_mock_runtime() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
    use tauri::Manager;

    struct ResetAppLockOnDrop;
    impl Drop for ResetAppLockOnDrop {
        fn drop(&mut self) {
            crate::app_lock::__set_unlocked_for_test(false);
        }
    }

    let _serial = global_test_serial();
    let _reset_lock = ResetAppLockOnDrop;

    let (app, win) = build_mock_app(|b| {
        b.manage(CodexCliState::default())
            .invoke_handler(tauri::generate_handler![
                codex_cli_detect,
                codex_cli_spawn,
                codex_cli_kill,
            ])
    });

    let emitter = TauriCodexEmitter::new(app.handle().clone());
    let cloned = emitter.clone();
    cloned.emit_data("s1", "hello".to_string());
    cloned.emit_done("s1", Some(0), String::new(), "hello\n".to_string());

    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let app_handle = app.handle().clone();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let st = app_handle.state::<CodexCliState>();
            assert!(codex_cli_spawn(
                app_handle.clone(),
                st.clone(),
                "s1".to_string(),
                "gpt-5".to_string(),
                "hi".to_string(),
                false,
                None,
            )
            .await
            .unwrap_err()
            .contains("[app_lock]"));
            assert!(codex_cli_kill(st, "s1".to_string())
                .await
                .unwrap_err()
                .contains("[app_lock]"));
        });
    }

    crate::app_lock::__set_unlocked_for_test(true);
    invoke_ipc_json(
        &win,
        "codex_cli_kill",
        serde_json::json!({ "streamId": "nope" }),
    )
    .expect("kill unknown ok");
    assert!(invoke_ipc_json(
        &win,
        "codex_cli_spawn",
        serde_json::json!({
            "streamId": "s-blank",
            "model": "gpt-5",
            "prompt": "   ",
            "isolateLocalConfig": false,
            "timeoutMinutes": null
        })
    )
    .is_err());
}

#[tokio::test]
async fn wave2b_probe_codex_version_and_spawn_with_fake_cli_script() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempDirGuard::new("fake-codex");
    crate::agent_gate::set_gate_project_root(tmp.path.clone());
    crate::agent_gate::__reset_state_for_test();

    // 1) probe_codex_version_with_timeout: ok / non-zero stderr / non-zero empty / spawn err / timeout.
    let ok_bin = write_fake_codex_script(
        &tmp.path,
        "codex-ok",
        "@echo off\r\necho codex-cli 0.99.0\r\n",
        "#!/bin/sh\necho 'codex-cli 0.99.0'\n",
    );
    let r_ok = probe_codex_version_with_timeout(&ok_bin, None, Duration::from_secs(5)).await;
    assert!(r_ok.installed);
    assert_eq!(r_ok.version.as_deref(), Some("codex-cli 0.99.0"));

    let fail_err_bin = write_fake_codex_script(
        &tmp.path,
        "codex-fail-err",
        "@echo off\r\necho bad flag Bearer ya29.secret_codex 1>&2\r\nexit /b 2\r\n",
        "#!/bin/sh\necho 'bad flag Bearer ya29.secret_codex' >&2\nexit 2\n",
    );
    let r_fail =
        probe_codex_version_with_timeout(&fail_err_bin, None, Duration::from_secs(5)).await;
    assert!(!r_fail.installed);
    let e_msg = r_fail.error.unwrap_or_default();
    assert!(!e_msg.contains("ya29.secret_codex"), "{e_msg}");

    let fail_quiet_bin = write_fake_codex_script(
        &tmp.path,
        "codex-fail-quiet",
        "@echo off\r\nexit /b 3\r\n",
        "#!/bin/sh\nexit 3\n",
    );
    let r_quiet =
        probe_codex_version_with_timeout(&fail_quiet_bin, None, Duration::from_secs(5)).await;
    assert!(!r_quiet.installed);
    assert!(r_quiet.error.unwrap_or_default().contains("exited with"));

    let missing_bin = tmp.path.join("no-such-codex-bin");
    let r_miss = probe_codex_version_with_timeout(&missing_bin, None, Duration::from_secs(2)).await;
    assert!(!r_miss.installed);
    assert!(r_miss.error.unwrap_or_default().contains("Failed to spawn"));

    let sleep_bin = write_fake_codex_script(
        &tmp.path,
        "codex-slow",
        "@echo off\r\nping -n 10 127.0.0.1 >nul\r\n",
        "#!/bin/sh\nsleep 10\n",
    );
    let r_to = probe_codex_version_with_timeout(&sleep_bin, None, Duration::from_millis(80)).await;
    assert!(!r_to.installed);
    assert!(r_to.error.unwrap_or_default().contains("timed out"));

    #[cfg(windows)]
    {
        let ps1_bin = tmp.path.join("codex.ps1");
        std::fs::write(&ps1_bin, "Write-Output ok").unwrap();
        let r_ps1 = probe_codex_version_with_timeout(&ps1_bin, None, Duration::from_secs(2)).await;
        assert!(!r_ps1.installed);
    }

    // 2) do_codex_cli_spawn_with_bin end-to-end streaming + exit code 0.
    let stream_bin = write_fake_codex_script(
        &tmp.path,
        "codex-stream",
        "@echo off\r\necho {\"type\":\"msg\",\"text\":\"hi\"}\r\necho diag-ok 1>&2\r\n",
        "#!/bin/sh\ncat >/dev/null\necho '{\"type\":\"msg\",\"text\":\"hi\"}'\necho 'diag-ok' >&2\n",
    );
    let state = CodexCliState::default();
    let emitter = MockCodexEmitter::default();
    let done_wait = emitter.notify.notified();
    let spawn_res = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(emitter.clone()),
        "s-live-ok".to_string(),
        String::new(),
        "write a line".to_string(),
        true,
        Some(1),
        stream_bin,
    )
    .await;
    spawn_res.expect("fake codex spawn must succeed");
    tokio::time::timeout(Duration::from_secs(5), done_wait)
        .await
        .expect("live done emitted");
    let done = emitter.done.lock().expect("done").clone();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].1, Some(0));
    assert!(done[0].3.contains("msg"));
    assert!(done[0].2.contains("diag-ok"));

    // 3) Live child kill & stop_sync cover jobs/children termination arms.
    #[cfg(windows)]
    let slow_child = Command::new("cmd")
        .args(["/C", "ping -n 10 127.0.0.1 >nul"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn slow windows child");
    #[cfg(not(windows))]
    let slow_child = Command::new("sleep")
        .arg("30")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn slow unix child");
    if let Some(tree) = slow_child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("s-kill".to_string(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("s-kill".to_string(), slow_child);
    do_codex_cli_kill(&state, "s-kill")
        .await
        .expect("kill live");

    #[cfg(windows)]
    let stop_child = Command::new("cmd")
        .args(["/C", "ping -n 10 127.0.0.1 >nul"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn stop windows child");
    #[cfg(not(windows))]
    let stop_child = Command::new("sleep")
        .arg("30")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn stop unix child");
    if let Some(tree) = stop_child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("s-stop".to_string(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("s-stop".to_string(), stop_child);
    state.stop_sync();

    // 4) Exercise find_codex_command & do_codex_cli_detect (non-fatal regardless of host install).
    let _ = find_codex_command().await;
    let _ = do_codex_cli_detect().await;
}

struct FailingAsyncRead;

impl tokio::io::AsyncRead for FailingAsyncRead {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        _buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Err(std::io::Error::other("simulated stdout read failure")))
    }
}

#[tokio::test]
async fn batch_c_spawn_validation_timeout_kill_and_output_error_branches() {
    let tmp = TempDirGuard::new("batch-c");
    let state = CodexCliState::default();

    // 1) Direct do_codex_cli_spawn_with_bin guards: empty prompt, bad model, missing bin.
    let empty_err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(MockCodexEmitter::default()),
        "s-empty-direct".to_string(),
        String::new(),
        "   ".to_string(),
        false,
        None,
        tmp.path.join("codex-unused"),
    )
    .await
    .expect_err("empty prompt must fail");
    assert!(empty_err.contains("No prompt"), "{empty_err}");

    let bad_model_res = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(MockCodexEmitter::default()),
        "s-bad-model".to_string(),
        "--bad-flag".to_string(),
        "hello".to_string(),
        false,
        None,
        tmp.path.join("codex-unused"),
    )
    .await;
    assert!(bad_model_res.is_err());

    let missing_bin_res = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(MockCodexEmitter::default()),
        "s-missing-bin".to_string(),
        "gpt-5".to_string(),
        "hello".to_string(),
        true,
        Some(1),
        tmp.path.join("definitely-missing-codex-bin"),
    )
    .await;
    assert!(missing_bin_res.is_err());

    // 2) Timeout task actually kills a live child and terminates attached process tree.
    #[cfg(windows)]
    let timeout_child = Command::new("cmd")
        .args(["/C", "ping -n 10 127.0.0.1 >nul"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn timeout windows child");
    #[cfg(not(windows))]
    let timeout_child = Command::new("sleep")
        .arg("30")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn timeout unix child");
    if let Some(tree) = timeout_child.id().and_then(process_tree::attach_pid) {
        state
            .jobs
            .lock()
            .await
            .insert("s-timeout".to_string(), tree);
    }
    state
        .children
        .lock()
        .await
        .insert("s-timeout".to_string(), timeout_child);
    let timed_out = Arc::new(AtomicBool::new(false));
    spawn_codex_timeout_task(&state, "s-timeout", 0, &timed_out);
    let killed = tokio::time::timeout(Duration::from_secs(3), async {
        while !timed_out.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(killed.is_ok(), "timeout task must fire and kill live child");

    // 3) Output task reports stdout read error with stderr separator and code -1.
    let em_err = MockCodexEmitter::default();
    let (mut err_w, err_r) = tokio::io::duplex(256);
    err_w
        .write_all(b"stderr-before-fail\n")
        .await
        .expect("write stderr");
    drop(err_w);
    let n_err = em_err.notify.notified();
    spawn_codex_output_task_with_limits(
        &state,
        Arc::new(em_err.clone()),
        "s-stdout-err".to_string(),
        Box::new(FailingAsyncRead),
        Box::new(err_r),
        Arc::new(AtomicBool::new(false)),
        1,
        1024,
        1024,
    );
    tokio::time::timeout(Duration::from_secs(5), n_err)
        .await
        .expect("stdout error done");
    let done_err = em_err.done.lock().expect("done err").clone();
    assert_eq!(done_err[0].1, Some(-1));
    assert!(
        done_err[0].2.contains("stderr-before-fail")
            && done_err[0].2.contains("\nstdout-read-error:"),
        "unexpected stderr: {:?}",
        done_err[0].2
    );

    // 4) Output task marks stdout truncated via injectable limit without 64MB allocation.
    let em_trunc = MockCodexEmitter::default();
    let (mut out_w, out_r) = tokio::io::duplex(256);
    let (err_w2, err_r2) = tokio::io::duplex(64);
    out_w
        .write_all(b"0123456789abcdef\n")
        .await
        .expect("write stdout");
    drop(out_w);
    drop(err_w2);
    let n_trunc = em_trunc.notify.notified();
    spawn_codex_output_task_with_limits(
        &state,
        Arc::new(em_trunc.clone()),
        "s-stdout-trunc".to_string(),
        Box::new(out_r),
        Box::new(err_r2),
        Arc::new(AtomicBool::new(false)),
        1,
        8,
        1024,
    );
    tokio::time::timeout(Duration::from_secs(5), n_trunc)
        .await
        .expect("stdout trunc done");
    let done_trunc = em_trunc.done.lock().expect("done trunc").clone();
    assert!(done_trunc[0].3.ends_with("\n[stdout truncated]"));
}

#[tokio::test]
async fn w3c_output_task_timer_flush_and_nonzero_exit_preserve_diagnostics() {
    let state = CodexCliState::default();
    let emitter = MockCodexEmitter::default();
    let (mut out_w, out_r) = tokio::io::duplex(256);
    let (err_w, err_r) = tokio::io::duplex(64);
    drop(err_w);

    // Emit a short line and pause longer than EmitBatcher's 24ms flush window so
    // the timer closure inside `next_line_with_flush` fires before EOF.
    let writer = tokio::spawn(async move {
        out_w.write_all(b"first-line\n").await.expect("write first");
        out_w.flush().await.expect("flush first");
        tokio::time::sleep(Duration::from_millis(80)).await;
        out_w
            .write_all(b"second-line\n")
            .await
            .expect("write second");
        drop(out_w);
    });

    let done_wait = emitter.notify.notified();
    spawn_codex_output_task(
        &state,
        Arc::new(emitter.clone()),
        "s-timer-flush".to_string(),
        Box::new(out_r),
        Box::new(err_r),
        Arc::new(AtomicBool::new(false)),
        5,
    );
    writer.await.expect("writer join");
    tokio::time::timeout(Duration::from_secs(5), done_wait)
        .await
        .expect("done emitted");
    let chunks = emitter.data.lock().expect("data").clone();
    assert!(
        chunks.len() >= 2,
        "expected timer flush to split delayed lines, got {chunks:?}"
    );
    assert!(chunks[0].1.contains("first-line"));

    // stdout read error with empty stderr and a real non-zero child exit code.
    let em_nz = MockCodexEmitter::default();
    #[cfg(windows)]
    let nz_child = Command::new("cmd")
        .args(["/C", "exit /b 7"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn exit 7 windows");
    #[cfg(not(windows))]
    let nz_child = Command::new("sh")
        .args(["-c", "exit 7"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn exit 7 unix");
    // Deliberately skip inserting into state.jobs here so terminate_async() does not kill
    // the short-lived `exit 7` child before child.wait() observes exit code 7 on Windows.
    state
        .children
        .lock()
        .await
        .insert("s-nz-err".to_string(), nz_child);
    let (_err_w2, err_r2) = tokio::io::duplex(64);
    drop(_err_w2);
    let nz_wait = em_nz.notify.notified();
    spawn_codex_output_task_with_limits(
        &state,
        Arc::new(em_nz.clone()),
        "s-nz-err".to_string(),
        Box::new(FailingAsyncRead),
        Box::new(err_r2),
        Arc::new(AtomicBool::new(false)),
        1,
        1024,
        1024,
    );
    tokio::time::timeout(Duration::from_secs(5), nz_wait)
        .await
        .expect("nonzero done");
    let done_nz = em_nz.done.lock().expect("done nz").clone();
    assert_eq!(done_nz[0].1, Some(7));
    assert!(done_nz[0].2.starts_with("stdout-read-error:"));
}

#[test]
fn w3c_tauri_codex_emitter_runs_through_output_task_dyn() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial};
    let _serial = global_test_serial();
    let (app, _win) = build_mock_app(|b| b.manage(CodexCliState::default()));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async move {
        let state = CodexCliState::default();
        let emitter = TauriCodexEmitter::new(app.handle().clone());
        let (mut out_w, out_r) = tokio::io::duplex(128);
        let (err_w, err_r) = tokio::io::duplex(64);
        out_w.write_all(b"dyn-ok\n").await.expect("write");
        drop(out_w);
        drop(err_w);
        spawn_codex_output_task(
            &state,
            Arc::new(emitter),
            "s-tauri-dyn".to_string(),
            Box::new(out_r),
            Box::new(err_r),
            Arc::new(AtomicBool::new(false)),
            1,
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    });
}

#[cfg(unix)]
#[tokio::test]
async fn w3c_unix_parity_codex_spawn_stream_stderr_exit_and_kill() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempDirGuard::new("unix-parity");
    crate::agent_gate::set_gate_project_root(tmp.path.clone());
    crate::agent_gate::__reset_state_for_test();
    let write_sh = |name: &str, body: &str| {
        let path = tmp.path.join(name);
        std::fs::write(&path, body).expect("write sh");
        let mut perms = std::fs::metadata(&path).expect("stat").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod");
        path
    };

    // Non-zero exit with stderr and stdout.
    let nz_bin = write_sh(
        "codex-nz",
        "#!/bin/sh\ncat >/dev/null\necho '{\"type\":\"partial\"}'\necho 'boom stderr' >&2\nexit 5\n",
    );
    let state = CodexCliState::default();
    let emitter = MockCodexEmitter::default();
    let wait_done = emitter.notify.notified();
    do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(emitter.clone()),
        "s-unix-nz".to_string(),
        String::new(),
        "prompt".to_string(),
        true,
        Some(1),
        nz_bin,
    )
    .await
    .expect("unix spawn nz");
    tokio::time::timeout(Duration::from_secs(5), wait_done)
        .await
        .expect("unix nz done");
    let done = emitter.done.lock().expect("done").clone();
    assert_eq!(done[0].1, Some(5));
    assert!(done[0].2.contains("boom stderr"));
    assert!(done[0].3.contains("partial"));

    // Long-running script cancelled via do_codex_cli_kill.
    let sleep_bin = write_sh(
        "codex-sleep",
        "#!/bin/sh\ncat >/dev/null\necho 'started'\nexec sleep 30\n",
    );
    let em_kill = MockCodexEmitter::default();
    let wait_kill = em_kill.notify.notified();
    do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(em_kill.clone()),
        "s-unix-kill".to_string(),
        String::new(),
        "prompt".to_string(),
        false,
        Some(1),
        sleep_bin,
    )
    .await
    .expect("unix spawn sleep");
    tokio::time::sleep(Duration::from_millis(80)).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        do_codex_cli_kill(&state, "s-unix-kill"),
    )
    .await
    .expect("unix kill timeout")
    .expect("unix kill");
    tokio::time::timeout(Duration::from_secs(5), wait_kill)
        .await
        .expect("unix kill done");
    assert_eq!(em_kill.done.lock().expect("done").len(), 1);
}
