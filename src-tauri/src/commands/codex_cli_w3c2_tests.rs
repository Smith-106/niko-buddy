// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct NoopCodexEmitter;

impl CodexEmitterDyn for NoopCodexEmitter {
    fn emit_data_dyn(&self, _stream_id: &str, _data: String) {}
    fn emit_done_dyn(
        &self,
        _stream_id: &str,
        _code: Option<i32>,
        _stderr: String,
        _stdout: String,
    ) {
    }
}

#[tokio::test]
async fn w3c2_codex_spawn_rejects_empty_prompt_and_bad_binary() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = CodexCliState::default();
    let emitter: Arc<dyn CodexEmitterDyn> = Arc::new(NoopCodexEmitter);

    let empty_err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::clone(&emitter),
        "s-empty".to_string(),
        "gpt-5".to_string(),
        "   ".to_string(),
        false,
        None,
        std::path::PathBuf::from("nonexistent-codex-w3c2-bin"),
    )
    .await
    .unwrap_err();
    assert!(empty_err.contains("No prompt"), "got: {empty_err}");

    let bad_bin_err = do_codex_cli_spawn_with_bin(
        &state,
        emitter,
        "s-bad".to_string(),
        "gpt-5".to_string(),
        "hello codex".to_string(),
        true,
        Some(1),
        std::path::PathBuf::from("/nonexistent-codex-w3c2-dir/codex"),
    )
    .await
    .unwrap_err();
    assert!(
        bad_bin_err.contains("Failed to spawn codex") || bad_bin_err.contains("GATE_"),
        "got: {bad_bin_err}"
    );

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}
