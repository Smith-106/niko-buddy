// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[cfg(windows)]
#[test]
fn w3c5_windows_prefer_direct_claude_exe_without_parent() {
    let bare = PathBuf::from("claude.cmd");
    assert_eq!(prefer_direct_claude_exe(bare.clone()), bare);
}

#[cfg(unix)]
#[test]
fn w3c5_unix_select_claude_cli_input_mode_all_branches() {
    assert_eq!(
        prefer_direct_claude_exe(PathBuf::from("/usr/bin/claude")),
        PathBuf::from("/usr/bin/claude")
    );

    // 0 turns and 2 turns -> StreamJson.
    assert_eq!(
        select_claude_cli_input_mode(&[]),
        ClaudeCliInputMode::StreamJson
    );
    let two_turns = vec![
        (
            "user".to_string(),
            vec![serde_json::json!({"type": "text", "text": "a"})],
        ),
        (
            "assistant".to_string(),
            vec![serde_json::json!({"type": "text", "text": "b"})],
        ),
    ];
    assert_eq!(
        select_claude_cli_input_mode(&two_turns),
        ClaudeCliInputMode::StreamJson
    );

    // Non-user role -> StreamJson.
    let assistant_only = vec![(
        "assistant".to_string(),
        vec![serde_json::json!({"type": "text", "text": "b"})],
    )];
    assert_eq!(
        select_claude_cli_input_mode(&assistant_only),
        ClaudeCliInputMode::StreamJson
    );

    // Missing type, non-text type, missing text -> StreamJson.
    let missing_type = vec![("user".to_string(), vec![serde_json::json!({"text": "hi"})])];
    assert_eq!(
        select_claude_cli_input_mode(&missing_type),
        ClaudeCliInputMode::StreamJson
    );
    let image_block = vec![(
        "user".to_string(),
        vec![serde_json::json!({"type": "image", "source": {}})],
    )];
    assert_eq!(
        select_claude_cli_input_mode(&image_block),
        ClaudeCliInputMode::StreamJson
    );
    let missing_text = vec![(
        "user".to_string(),
        vec![serde_json::json!({"type": "text"})],
    )];
    assert_eq!(
        select_claude_cli_input_mode(&missing_text),
        ClaudeCliInputMode::StreamJson
    );

    // Oversized single user text -> StreamJson.
    let big = "a".repeat(CLAUDE_CLI_TEXT_STDIN_MAX_BYTES + 1);
    let oversized = vec![(
        "user".to_string(),
        vec![serde_json::json!({"type": "text", "text": big})],
    )];
    assert_eq!(
        select_claude_cli_input_mode(&oversized),
        ClaudeCliInputMode::StreamJson
    );

    // Valid short single user text turn -> TextStdin.
    let short = vec![(
        "user".to_string(),
        vec![serde_json::json!({"type": "text", "text": "hello world"})],
    )];
    assert_eq!(
        select_claude_cli_input_mode(&short),
        ClaudeCliInputMode::TextStdin("hello world".to_string())
    );
}

#[test]
fn w3c5_build_claude_cli_args_with_json_schema_and_temp_guard_drop() {
    let schema = serde_json::json!({"type": "object", "properties": {"ok": {"type": "boolean"}}});
    let args = build_claude_cli_args(
        "sonnet",
        false,
        Some(&schema),
        None,
        &ClaudeCliInputMode::StreamJson,
    )
    .expect("args with schema");
    assert!(args.iter().any(|a| a == "--json-schema"));

    let guard = TempFileGuard::write_json("nb-w3c5-claude-guard", EMPTY_MCP_CONFIG_JSON)
        .expect("write temp json");
    let created = guard.path().to_path_buf();
    assert!(created.is_file());
    drop(guard);
    assert!(!created.exists());
}
