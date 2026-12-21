// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;

use super::*;
use crate::credential_vault::VaultBackend;
use crate::tauri_test_harness::global_test_serial;

struct FailingVault;

impl VaultBackend for FailingVault {
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        Err("vault set unavailable".to_string())
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        Err("vault get unavailable".to_string())
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        Err("vault delete unavailable".to_string())
    }
}

struct FailingVaultGuard;

impl FailingVaultGuard {
    fn install() -> Self {
        crate::credential_vault::__set_test_backend(Some(Arc::new(FailingVault)));
        Self
    }
}

impl Drop for FailingVaultGuard {
    fn drop(&mut self) {
        crate::credential_vault::__set_test_backend(None);
    }
}

#[tokio::test]
async fn handle_idle_and_poisoned_mutex_accessors_and_binding_for_profile() {
    let handle = McpServerHandle::default();
    assert!(handle
        .running_connection_info_with_binding_for_profile(session::ToolProfile::Reviewer)
        .await
        .is_none());

    let poisoned = catch_unwind(AssertUnwindSafe(|| {
        let _guard = handle.inner.lock().expect("acquire inner lock");
        panic!("simulate mutex poison");
    }));
    assert!(poisoned.is_err());

    assert_eq!(handle.port(), None);
    assert_eq!(handle.scope(), None);
    assert!(handle.sessions().is_empty());
    assert!(handle.with_state(|_| 1u8).is_none());
    assert!(handle
        .running_connection_info_with_binding_for_profile(session::ToolProfile::WriterSub)
        .await
        .is_none());
}

#[tokio::test]
async fn handle_write_antigravity_config_join_error_and_explicit_profiles() {
    let handle = McpServerHandle::default();

    let join_err = write_antigravity_config_with_handle(
        &handle,
        Some("reviewer".to_string()),
        Box::new(|_, _| panic!("writer panic")),
    )
    .await;
    match join_err {
        Err(msg) => assert!(msg.contains("blocking task join error"), "{msg}"),
        Ok(_) => panic!("panicking writer must surface join error"),
    }

    let ok = write_antigravity_config_with_handle(
        &handle,
        Some("  architect  ".to_string()),
        Box::new(|port, profile| {
            Ok(AntigravityMcpConfigWriteResult {
                config_path: "mcp_config.json".to_string(),
                server_name: "niko-buddy".to_string(),
                endpoint: format!("http://127.0.0.1:{port}/mcp"),
                profile: profile.as_str().to_string(),
                token_status: build_token_status(Some("nb_secret_token_99999")),
            })
        }),
    )
    .await
    .expect("trimmed profile succeeds");
    assert_eq!(ok.profile, "architect");
}

#[test]
fn handle_token_status_sync_propagates_vault_error() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault = FailingVaultGuard::install();

    let res = token_status_sync();
    assert!(res.is_err());
    if let Err(err) = res {
        assert!(err.contains("vault get unavailable"), "{err}");
    }
}

#[tokio::test]
async fn w3c10_handle_poisoned_running_accessors_recover_state() {
    let tokens = auth::ProfileTokens {
        writer_sub: "w3c10-handle-writer-sub-token-0001".to_string(),
        reviewer: "w3c10-handle-reviewer-token-0002".to_string(),
        architect: "w3c10-handle-architect-token-0003".to_string(),
        full_legacy: "w3c10-handle-full-legacy-token-0004".to_string(),
    };
    let server = crate::mcp_server::start_headless_for_test(tokens, session::SessionScope::Read)
        .await
        .expect("start headless server");
    let expected_port = server.port;
    let _sid = server.state.sessions.create(session::SessionScope::Read);

    let handle = McpServerHandle::default();
    handle.replace(Some(server));

    let poisoned = catch_unwind(AssertUnwindSafe(|| {
        let _guard = handle.inner.lock().expect("acquire inner lock");
        panic!("simulate mutex poison with running server");
    }));
    assert!(poisoned.is_err());

    assert_eq!(handle.sessions().len(), 1);
    assert_eq!(handle.port(), Some(expected_port));
    assert_eq!(handle.scope(), Some(session::SessionScope::Read));
    assert_eq!(handle.with_state(|_| 1u8), Some(1u8));

    handle.stop();
}
