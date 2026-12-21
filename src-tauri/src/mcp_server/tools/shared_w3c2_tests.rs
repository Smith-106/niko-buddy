// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c2_active_gate_root_matches_bound_edge_cases() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    assert!(!active_gate_root_matches_bound("/tmp/../escape"));

    crate::agent_gate::__reset_state_for_test();
    assert!(!active_gate_root_matches_bound("/tmp/some-project"));

    let dir = std::env::temp_dir().join(format!(
        "nb-shared-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let canon = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(
        &std::fs::canonicalize(&dir).unwrap(),
    );
    crate::agent_gate::set_gate_project_root(canon.clone());
    assert!(active_gate_root_matches_bound(&canon.to_string_lossy()));
    #[cfg(windows)]
    {
        let upper = canon
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_uppercase();
        assert!(active_gate_root_matches_bound(&upper));
    }
    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}
