// SPDX-License-Identifier: GPL-3.0-only

//! Claude CLI 子进程 stderr 读取与启动 stdin 失败清理辅助（从 `claude_cli.rs` 拆分）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tokio::io::BufReader;

use super::{
    append_capped_line, append_launch_debug_context, collect_startup_io_failure,
    read_bounded_line, BoundedNextLine, ClaudeCliState, ClaudeLaunchDebugSpec, CliEmitterDyn,
    CLAUDE_MAX_STDERR_LINE_BYTES, CLAUDE_STDERR_LIMIT_BYTES,
};

pub(super) async fn cleanup_claude_stdin_failure(
    state: &ClaudeCliState,
    stream_id: &str,
    stream_gen: u64,
    suppress_done: &AtomicBool,
    debug_spec: &ClaudeLaunchDebugSpec<'_>,
    phase: &str,
    io_err: std::io::Error,
) -> String {
    suppress_done.store(true, Ordering::SeqCst);
    let gen_matches = {
        let mut gens = state.generations.lock().await;
        if gens.get(stream_id).copied() == Some(stream_gen) {
            gens.remove(stream_id);
            true
        } else {
            false
        }
    };
    let (tree, child_opt) = if gen_matches {
        if let Some(abort) = state.timeout_tasks.lock().await.remove(stream_id) {
            abort.abort();
        }
        let tree = state.jobs.lock().await.remove(stream_id);
        let child_opt = state.children.lock().await.remove(stream_id);
        (tree, child_opt)
    } else {
        (None, None)
    };
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    let launch_debug = debug_spec.build_lazy().await;
    if let Some(running) = child_opt {
        return collect_startup_io_failure(running.child, phase, io_err, &launch_debug).await;
    }
    append_launch_debug_context(format!("Failed to {phase}: {io_err}"), &launch_debug)
}

pub(super) fn spawn_claude_stderr_reader_task(
    stderr: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
    saw_output_for_stderr: Arc<AtomicBool>,
    stderr_stream_id: String,
    stderr_emitter: Arc<dyn CliEmitterDyn>,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut stderr_reader = BufReader::new(stderr);
        let mut collected = String::new();
        loop {
            match read_bounded_line(&mut stderr_reader, CLAUDE_MAX_STDERR_LINE_BYTES).await {
                Ok(BoundedNextLine::Line(line)) => {
                    let safe_line =
                        crate::commands::antigravity_acp::redact_sensitive_text(&line);
                    log::debug!("[claude-cli stderr] {safe_line}");
                    saw_output_for_stderr.store(true, Ordering::SeqCst);
                    stderr_emitter.emit_data_dyn(
                        &stderr_stream_id,
                        serde_json::json!({
                            "type": "stderr",
                            "text": safe_line,
                        })
                        .to_string(),
                    );
                    append_capped_line(&mut collected, &safe_line, CLAUDE_STDERR_LIMIT_BYTES);
                }
                Ok(BoundedNextLine::Oversized) => {
                    append_capped_line(
                        &mut collected,
                        "[stderr line truncated]",
                        CLAUDE_STDERR_LIMIT_BYTES,
                    );
                }
                Ok(BoundedNextLine::Eof) | Err(_) => break,
            }
        }
        collected
    })
}
