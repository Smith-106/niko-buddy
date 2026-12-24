// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncWriteExt, ReadBuf};

type DoneEvents = Arc<std::sync::Mutex<Vec<(Option<i32>, String)>>>;

#[derive(Clone, Default)]
struct CaptureW3c3Emitter {
    data: Arc<std::sync::Mutex<Vec<String>>>,
    done: DoneEvents,
}

impl CliEmitter for CaptureW3c3Emitter {
    fn emit_data(&self, _stream_id: &str, data: String) {
        self.data.lock().unwrap().push(data);
    }
    fn emit_done(&self, _stream_id: &str, code: Option<i32>, stderr: String) {
        self.done.lock().unwrap().push((code, stderr));
    }
}

struct FailingAsyncRead;

impl AsyncRead for FailingAsyncRead {
    fn poll_read(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        _buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Poll::Ready(Err(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "simulated stdout pipe error",
        )))
    }
}

#[tokio::test]
async fn w3c3_claude_output_task_handles_stdout_read_error_and_batch_flush() {
    let state = ClaudeCliState::default();

    // 1) stdout read error surfaces as non-zero done code with stdout-read-error detail.
    let em_err = CaptureW3c3Emitter::default();
    spawn_claude_output_task_with_limit(
        &state,
        em_err.clone(),
        "w3c3-read-err".to_string(),
        FailingAsyncRead,
        std::io::Cursor::new(Vec::<u8>::new()),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        1024,
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        while em_err.done.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("done event on read error");
    let done_err = em_err.done.lock().unwrap().clone();
    assert_eq!(done_err[0].0, Some(-1));
    assert!(
        done_err[0].1.contains("stdout-read-error"),
        "got: {:?}",
        done_err[0].1
    );

    // 2) Batcher idle flush fires the closure inside `next_line_with_flush` when next line pauses.
    let em_flush = CaptureW3c3Emitter::default();
    let (mut out_w, out_r) = tokio::io::duplex(256);
    let (err_w, err_r) = tokio::io::duplex(64);
    let writer = tokio::spawn(async move {
        let _ = out_w.write_all(b"first-chunk\n").await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = out_w.write_all(b"second-chunk\n").await;
        drop(out_w);
        drop(err_w);
    });
    spawn_claude_output_task_with_limit(
        &state,
        em_flush.clone(),
        "w3c3-flush".to_string(),
        out_r,
        err_r,
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        4096,
    );
    writer.await.expect("writer join");
    tokio::time::timeout(Duration::from_secs(3), async {
        while em_flush.done.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("done event on flush");
    let emitted = em_flush.data.lock().unwrap().join("\n");
    assert!(emitted.contains("first-chunk"), "got: {emitted}");
    assert!(emitted.contains("second-chunk"), "got: {emitted}");
}

#[tokio::test]
async fn w3c3_claude_detect_from_covers_missing_and_spawn_error() {
    let missing = do_claude_cli_detect_from(
        LocalCliConfigInfo::default(),
        Err("claude not found".to_string()),
        Duration::from_secs(1),
    )
    .await;
    assert!(!missing.installed);
    assert_eq!(missing.error.as_deref(), Some("claude not found"));

    let bad_bin = do_claude_cli_detect_from(
        LocalCliConfigInfo::default(),
        Ok(PathBuf::from("/nonexistent-claude-w3c3-dir/claude")),
        Duration::from_secs(1),
    )
    .await;
    assert!(!bad_bin.installed);
    assert!(bad_bin
        .error
        .unwrap_or_default()
        .contains("Failed to spawn `claude`"));
}

#[tokio::test]
async fn w3c3_claude_spawn_stdin_write_failure_on_immediate_exit() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;

    let dir = std::env::temp_dir().join(format!(
        "nb-claude-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    #[cfg(windows)]
    let fast_exit = {
        let p = dir.join("fast_exit.cmd");
        std::fs::write(&p, "@echo off\r\nexit /b 3\r\n").expect("write cmd");
        p
    };
    #[cfg(not(windows))]
    let fast_exit = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("fast_exit.sh");
        std::fs::write(&p, "#!/bin/sh\nexit 3\n").expect("write sh");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        p
    };

    let state = ClaudeCliState::default();
    let em = CaptureW3c3Emitter::default();
    let big_text = "x".repeat(256 * 1024);

    // 1) TextStdin large write to immediate-exit child -> hits stdin error branch.
    let model_a = format!("w3c3-txt-{}", uuid::Uuid::new_v4().simple());
    let params_a = ClaudeCliSpawnParams {
        stream_id: "w3c3-stdin-txt".to_string(),
        model: model_a,
        messages: vec![],
        isolate_local_config: true,
        json_schema: None,
        retry_attempt: 0,
    };
    let _ = do_claude_cli_spawn_with_binary(
        &state,
        em.clone(),
        params_a,
        vec![],
        ClaudeCliInputMode::TextStdin(big_text.clone()),
        fast_exit.clone(),
    )
    .await;

    // 2) StreamJson large write to immediate-exit child -> hits stream-json stdin error branch.
    let model_b = format!("w3c3-json-{}", uuid::Uuid::new_v4().simple());
    let params_b = ClaudeCliSpawnParams {
        stream_id: "w3c3-stdin-json".to_string(),
        model: model_b,
        messages: vec![],
        isolate_local_config: true,
        json_schema: None,
        retry_attempt: 0,
    };
    let _ = do_claude_cli_spawn_with_binary(
        &state,
        em,
        params_b,
        vec![(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": big_text })],
        )],
        ClaudeCliInputMode::StreamJson,
        fast_exit,
    )
    .await;

    state.stop_sync();
    let _ = std::fs::remove_dir_all(&dir);
    crate::agent_gate::__reset_state_for_test();
}
