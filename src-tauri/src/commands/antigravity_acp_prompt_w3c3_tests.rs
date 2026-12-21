// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::antigravity_acp_demux::RunningConnectionFuture;
use crate::mcp_server::{LocalMcpBinding, ToolProfile};
use std::future::Future;
use std::pin::Pin;

struct IdleMcpSource;

impl McpAttachmentSource for IdleMcpSource {
    fn running_binding_fingerprint<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
        Box::pin(async { None })
    }

    fn running_connection_info_with_binding(
        &self,
        _profile: ToolProfile,
    ) -> RunningConnectionFuture<'_> {
        Box::pin(async { None })
    }
}

#[tokio::test]
async fn w3c3_prompt_on_disconnected_container_fails_closed() {
    let state = AntigravityAcpState::default();
    let container = Arc::clone(state.slot_container(AcpRoleSlot::Writer));
    let mcp = IdleMcpSource;
    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let target = AcpEventTarget::TestSink(sink);

    let err = prompt_on_container(
        &state,
        &container,
        &mcp,
        &target,
        "sid-missing".to_string(),
        "hello".to_string(),
        None,
        None,
    )
    .await
    .expect_err("disconnected container must fail closed");
    assert!(err.contains("not connected"), "got: {err}");
}

#[test]
fn w3c3_build_prompt_blocks_and_emit_stale_event() {
    let blocks_no_ctx = build_prompt_blocks(
        Some("ignored".to_string()),
        Some("   ".to_string()),
        "write".to_string(),
    );
    assert_eq!(blocks_no_ctx.len(), 1);
    assert_eq!(blocks_no_ctx[0]["text"], "write");

    let blocks_ctx = build_prompt_blocks(
        Some("Chapter\n1\tDraft".to_string()),
        Some("  body text  ".to_string()),
        "continue".to_string(),
    );
    assert_eq!(blocks_ctx.len(), 2);
    let attached = blocks_ctx[0]["text"].as_str().unwrap();
    assert!(attached.contains("Chapter 1 Draft"), "got: {attached}");
    assert!(attached.contains("body text"), "got: {attached}");

    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&sink));
    emit_local_mcp_stale_event(
        &target,
        AcpRoleSlot::Reviewer,
        "sid-stale",
        "server_restarted",
        "restarted",
    );
    let events = sink.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], "local_mcp_stale");
    assert_eq!(events[0]["slot"], "reviewer");
}
