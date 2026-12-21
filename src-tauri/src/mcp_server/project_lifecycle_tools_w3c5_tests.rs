// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_map_open_trust_error_classifies_missing_non_dir_and_permission() {
    let missing = map_open_trust_error("Trusted workspace directory does not exist".to_string());
    assert_eq!(missing.code, crate::mcp_server::protocol::INVALID_PARAMS);

    let not_dir = map_open_trust_error("Trusted workspace path is not a directory".to_string());
    assert_eq!(not_dir.code, crate::mcp_server::protocol::INVALID_PARAMS);

    let denied = map_open_trust_error("Symlink or reparse point rejected".to_string());
    assert_eq!(denied.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(denied.message.contains("受信任工作区校验拒绝路径"));
}

#[test]
fn w3c5_validate_project_name_rejects_disallowed_chars_and_whitespace() {
    for bad in [
        "", "  ", "lead ", " trail", "a/b", "a\\b", "a*b", "a?b", "a.", "CON",
    ] {
        assert!(
            validate_project_name(bad).is_err(),
            "expected err for {bad:?}"
        );
    }
    assert_eq!(validate_project_name("book-01").unwrap(), "book-01");
}
