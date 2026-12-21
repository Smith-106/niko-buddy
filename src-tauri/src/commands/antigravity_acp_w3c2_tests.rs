// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::antigravity_acp_types::{AcpPendingPermission, AcpRoleSlot};
use std::collections::HashMap;
use tokio::sync::Mutex;

fn make_perm_entry(request_id: &str) -> PendingPermissionEntry {
    PendingPermissionEntry {
        rpc_id: json!(request_id),
        info: AcpPendingPermission {
            request_id: request_id.to_string(),
            session_id: "sess-1".to_string(),
            slot: Some("writer".to_string()),
            title: "Allow write?".to_string(),
            options: vec![],
            tool_kind: None,
            locations: vec![],
            raw_input_summary: None,
            raw_params: json!({}),
        },
    }
}

#[tokio::test]
async fn w3c2_take_pending_permission_entry_exact_trim_and_ambiguity() {
    let map: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    {
        let mut g = map.lock().await;
        g.insert("n:7".to_string(), make_perm_entry("n:7"));
        g.insert("s:7".to_string(), make_perm_entry("s:7"));
        g.insert("s:9".to_string(), make_perm_entry("s:9"));
        g.insert("exact".to_string(), make_perm_entry("exact"));
    }

    // Ambiguous unprefixed "7" (both n:7 and s:7 present) -> None (fail-closed)
    assert!(take_pending_permission_entry(&map, "7").await.is_none());

    // Unique unprefixed "9" -> matches "s:9"
    let (k9, _) = take_pending_permission_entry(&map, "9")
        .await
        .expect("unique s:9 match");
    assert_eq!(k9, "s:9");

    // Whitespace-padded " exact " trims and matches "exact"
    let (ke, _) = take_pending_permission_entry(&map, " exact ")
        .await
        .expect("trimmed match");
    assert_eq!(ke, "exact");

    // Explicit prefix still works even with ambiguity
    let (kn, _) = take_pending_permission_entry(&map, "n:7")
        .await
        .expect("prefixed n:7 match");
    assert_eq!(kn, "n:7");
}

#[tokio::test]
async fn w3c2_prepare_new_and_load_session_request_validation() {
    let state = AntigravityAcpState::default();
    let dir = std::env::temp_dir().join(format!(
        "nb-acp-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let cwd = dir.to_string_lossy().to_string();

    let (slot, _prof, allow_full, clean_cwd, _warn) =
        prepare_new_session_request(&state, cwd.clone(), None, Some("writer"), Some(false))
            .await
            .expect("valid new session request");
    assert_eq!(slot, AcpRoleSlot::Writer);
    assert!(!allow_full);
    assert!(!clean_cwd.is_empty());

    let empty_sid_err =
        prepare_load_session_request(&state, "   ".to_string(), cwd.clone(), None, None, None)
            .await
            .unwrap_err();
    assert!(empty_sid_err.contains("empty"), "got: {empty_sid_err}");

    let (lslot, lfull, lsid, _) = prepare_load_session_request(
        &state,
        "  sid-42  ".to_string(),
        cwd,
        None,
        Some("writer"),
        Some(false),
    )
    .await
    .expect("valid load session request");
    assert_eq!(lslot, AcpRoleSlot::Writer);
    assert!(!lfull);
    assert_eq!(lsid, "sid-42");

    let _ = std::fs::remove_dir_all(&dir);
}
