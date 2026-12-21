// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

type DoneEvents = Arc<std::sync::Mutex<Vec<(Option<i32>, String)>>>;

#[derive(Clone, Default)]
struct CaptureClaudeEmitter {
    events: Arc<std::sync::Mutex<Vec<String>>>,
    done: DoneEvents,
}

impl CliEmitter for CaptureClaudeEmitter {
    fn emit_data(&self, _stream_id: &str, data: String) {
        self.events.lock().unwrap().push(data);
    }
    fn emit_done(&self, _stream_id: &str, code: Option<i32>, stderr: String) {
        self.done.lock().unwrap().push((code, stderr));
    }
}

#[test]
fn w3c2_combine_io_errors_matrix() {
    assert_eq!(combine_io_errors(None, None), None);
    assert_eq!(
        combine_io_errors(Some("out".into()), None).as_deref(),
        Some("out")
    );
    assert_eq!(
        combine_io_errors(None, Some("wait".into())).as_deref(),
        Some("wait")
    );
    assert_eq!(
        combine_io_errors(Some("out".into()), Some("wait".into())).as_deref(),
        Some("out; wait")
    );
}

#[tokio::test]
async fn w3c2_claude_spawn_output_overflow_and_bad_binary() {
    let state = ClaudeCliState::default();
    let emitter = CaptureClaudeEmitter::default();
    let saw = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));

    let payload = b"1234567890abcdef\n1234567890abcdef\n";
    let stdout = std::io::Cursor::new(payload.to_vec());
    let stderr = std::io::Cursor::new(Vec::<u8>::new());
    spawn_claude_output_task_with_limit(
        &state,
        emitter.clone(),
        "s-ovf".to_string(),
        stdout,
        stderr,
        Arc::clone(&saw),
        Arc::clone(&timed_out),
        10,
    );

    tokio::time::timeout(Duration::from_secs(3), async {
        while emitter.done.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("done event must arrive");

    assert!(saw.load(Ordering::SeqCst));
    assert!(emitter
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e.contains("stdout-buffer-overflow")));

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-claude-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let params = ClaudeCliSpawnParams {
        stream_id: "s-bad-bin".to_string(),
        model: "claude-sonnet-4-5".to_string(),
        messages: vec![],
        isolate_local_config: false,
        json_schema: None,
        retry_attempt: 0,
    };
    let err = do_claude_cli_spawn_with_binary(
        &state,
        emitter,
        params,
        vec![],
        ClaudeCliInputMode::TextStdin("hi".to_string()),
        PathBuf::from("/nonexistent-claude-w3c2-dir/claude"),
    )
    .await
    .unwrap_err();
    assert!(!err.is_empty());

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}
