// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

use super::*;

#[test]
fn validate_prompt_images_enforces_mime_base64_and_limits() {
    assert!(validate_prompt_images(None).unwrap().is_empty());
    assert!(validate_prompt_images(Some(&[])).unwrap().is_empty());

    let valid = vec![AcpPromptImageAttachment {
        mime_type: " IMAGE/PNG ".to_string(),
        data_base64: " iVBORw0KGgo=\n".to_string(),
        name: Some("  scene.png  ".to_string()),
    }];
    let out = validate_prompt_images(Some(&valid)).expect("valid png");
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].mime_type, "image/png");
    assert_eq!(out[0].data_base64, "iVBORw0KGgo=");
    assert_eq!(out[0].name.as_deref(), Some("scene.png"));

    let blank_name = vec![AcpPromptImageAttachment {
        mime_type: "image/gif".to_string(),
        data_base64: "R0lGODlh".to_string(),
        name: Some("   ".to_string()),
    }];
    let gif_out = validate_prompt_images(Some(&blank_name)).expect("valid gif");
    assert_eq!(gif_out[0].name, None);

    let empty_b64 = vec![AcpPromptImageAttachment {
        mime_type: "image/png".to_string(),
        data_base64: " \n\t ".to_string(),
        name: None,
    }];
    assert!(validate_prompt_images(Some(&empty_b64))
        .unwrap_err()
        .contains("cannot be empty"));

    let huge_b64 = vec![AcpPromptImageAttachment {
        mime_type: "image/png".to_string(),
        data_base64: "A".repeat(MAX_PROMPT_IMAGE_BASE64_BYTES + 1),
        name: None,
    }];
    assert!(validate_prompt_images(Some(&huge_b64))
        .unwrap_err()
        .contains("exceeds maximum encoded size"));

    let bad_mime = vec![AcpPromptImageAttachment {
        mime_type: "image/svg+xml".to_string(),
        data_base64: "PHN2Zz4=".to_string(),
        name: None,
    }];
    assert!(validate_prompt_images(Some(&bad_mime))
        .unwrap_err()
        .contains("Unsupported image"));

    let bad_b64 = vec![AcpPromptImageAttachment {
        mime_type: "image/jpeg".to_string(),
        data_base64: "not valid base64!!!".to_string(),
        name: None,
    }];
    assert!(validate_prompt_images(Some(&bad_b64))
        .unwrap_err()
        .contains("invalid base64"));

    let too_many = vec![valid[0].clone(); MAX_PROMPT_IMAGES + 1];
    assert!(validate_prompt_images(Some(&too_many))
        .unwrap_err()
        .contains("Too many image"));
}

#[test]
fn validate_extra_contexts_and_build_prompt_blocks_full_order() {
    assert!(validate_extra_contexts(None).unwrap().is_empty());
    assert!(validate_extra_contexts(Some(&[])).unwrap().is_empty());

    let too_many_extras = vec![
        AcpPromptFileContext {
            title: "f.md".to_string(),
            text: "ok".to_string(),
        };
        MAX_EXTRA_CONTEXT_FILES + 1
    ];
    assert!(validate_extra_contexts(Some(&too_many_extras))
        .unwrap_err()
        .contains("Too many extra file contexts"));

    let huge_single = vec![AcpPromptFileContext {
        title: "big.md".to_string(),
        text: "x".repeat(MAX_CONTEXT_TEXT_BYTES + 1),
    }];
    assert!(validate_extra_contexts(Some(&huge_single))
        .unwrap_err()
        .contains("exceeds maximum size"));

    let half_plus = "y".repeat(MAX_TOTAL_EXTRA_CONTEXT_BYTES / 2 + 1024);
    let huge_total = vec![
        AcpPromptFileContext {
            title: "a.md".to_string(),
            text: half_plus.clone(),
        },
        AcpPromptFileContext {
            title: "b.md".to_string(),
            text: half_plus,
        },
    ];
    assert!(validate_extra_contexts(Some(&huge_total))
        .unwrap_err()
        .contains("Total extra file context exceeds"));

    let extras = vec![
        AcpPromptFileContext {
            title: "notes.md".to_string(),
            text: "Outline details".to_string(),
        },
        AcpPromptFileContext {
            title: "blank.md".to_string(),
            text: "   ".to_string(),
        },
    ];
    let valid_extras = validate_extra_contexts(Some(&extras)).expect("valid extras");
    assert_eq!(valid_extras.len(), 1);

    let images = vec![AcpPromptImageAttachment {
        mime_type: "image/webp".to_string(),
        data_base64: "UklGRg==".to_string(),
        name: Some("ref.webp".to_string()),
    }];
    // Also pass an unvalidated whitespace-only extra directly to cover build_prompt_blocks_full skip.
    let mixed_extras = vec![
        valid_extras[0].clone(),
        AcpPromptFileContext {
            title: "skip.md".to_string(),
            text: "   ".to_string(),
        },
    ];
    let blocks = build_prompt_blocks_full(
        Some("Chapter 1".to_string()),
        Some("Opening text".to_string()),
        &mixed_extras,
        &images,
        "Describe this image".to_string(),
    );
    assert_eq!(blocks.len(), 4);
    assert_eq!(blocks[0]["type"], json!("text"));
    assert!(blocks[0]["text"]
        .as_str()
        .unwrap()
        .contains("[Attached context: Chapter 1]"));
    assert!(blocks[1]["text"]
        .as_str()
        .unwrap()
        .contains("[Attached context: notes.md]"));
    assert_eq!(
        blocks[2],
        json!({ "type": "image", "mimeType": "image/webp", "data": "UklGRg==" })
    );
    assert_eq!(
        blocks[3],
        json!({ "type": "text", "text": "Describe this image" })
    );

    // Image-only prompt without text omits blank trailing text block.
    let img_only = build_prompt_blocks_full(None, None, &[], &images, "   ".to_string());
    assert_eq!(img_only.len(), 1);
    assert_eq!(img_only[0]["type"], json!("image"));

    // Completely empty prompt falls back to emitting a single text block.
    let empty_all = build_prompt_blocks_full(None, None, &[], &[], String::new());
    assert_eq!(empty_all.len(), 1);
    assert_eq!(empty_all[0], json!({ "type": "text", "text": "" }));
}

#[test]
fn validate_agent_name_and_slot_mode_change_enforce_security() {
    assert_eq!(validate_agent_name(None).unwrap(), None);
    assert_eq!(validate_agent_name(Some("   ")).unwrap(), None);
    assert_eq!(
        validate_agent_name(Some(" novel-architect:v1 ")).unwrap(),
        Some("novel-architect:v1".to_string())
    );
    assert!(validate_agent_name(Some(&"a".repeat(MAX_AGENT_NAME_CHARS + 1))).is_err());
    assert!(validate_agent_name(Some("--dangerously-skip-permissions")).is_err());
    assert!(validate_agent_name(Some("bad agent")).is_err());

    assert!(validate_slot_mode_change(AcpRoleSlot::Writer, "   ").is_err());
    assert!(
        validate_slot_mode_change(AcpRoleSlot::Writer, &"m".repeat(MAX_MODE_ID_CHARS + 1)).is_err()
    );
    assert!(validate_slot_mode_change(AcpRoleSlot::Writer, "pl\nan").is_err());

    // Reviewer [RO] locks against write-escalating modes while allowing read-only modes.
    for allowed in [
        "default",
        "plan",
        "read-only",
        "readonly",
        "review",
        "ask",
        "inspect",
    ] {
        assert_eq!(
            validate_slot_mode_change(AcpRoleSlot::Reviewer, allowed).unwrap(),
            allowed
        );
    }
    assert!(validate_slot_mode_change(AcpRoleSlot::Reviewer, "accept-edits").is_err());
    assert!(validate_slot_mode_change(AcpRoleSlot::Reviewer, "auto").is_err());
    assert!(validate_slot_mode_change(AcpRoleSlot::Reviewer, "yolo").is_err());
    assert!(validate_slot_mode_change(AcpRoleSlot::Reviewer, "bypass").is_err());

    // Writer & Architect can switch to official modes.
    assert_eq!(
        validate_slot_mode_change(AcpRoleSlot::Writer, "accept-edits").unwrap(),
        "accept-edits"
    );
    assert_eq!(
        validate_slot_mode_change(AcpRoleSlot::Architect, "auto").unwrap(),
        "auto"
    );
}

#[test]
fn validate_additional_dirs_validates_and_deduplicates() {
    assert!(validate_additional_dirs(None).unwrap().is_empty());
    assert!(validate_additional_dirs(Some(&[])).unwrap().is_empty());

    let tmp = std::env::temp_dir().join(format!("niko-acp-add-dirs-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();
    let file = tmp.join("a.txt");
    std::fs::write(&file, b"x").unwrap();

    let dir_str = tmp.to_string_lossy().to_string();
    let valid =
        validate_additional_dirs(Some(&["   ".to_string(), dir_str.clone(), dir_str.clone()]))
            .unwrap();
    assert_eq!(valid, vec![dir_str]);

    assert!(validate_additional_dirs(Some(&["/tmp/bad\x07dir".to_string()])).is_err());
    assert!(validate_additional_dirs(Some(&["relative/dir".to_string()])).is_err());
    assert!(validate_additional_dirs(Some(&[file.to_string_lossy().to_string()])).is_err());
    assert!(validate_additional_dirs(Some(&[tmp
        .join("missing-subdir")
        .to_string_lossy()
        .to_string()]))
    .is_err());

    let mut nine_dirs = Vec::new();
    for idx in 0..=MAX_ADDITIONAL_DIRS {
        let sub = tmp.join(format!("d{idx}"));
        std::fs::create_dir_all(&sub).unwrap();
        nine_dirs.push(sub.to_string_lossy().to_string());
    }
    assert!(validate_additional_dirs(Some(&nine_dirs))
        .unwrap_err()
        .contains("Too many additional workspace directories"));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn extract_initial_mode_reads_modes_then_config_options() {
    assert_eq!(
        extract_initial_mode(&json!({
            "modes": { "currentModeId": "plan" },
            "configOptions": [{ "id": "mode", "currentValue": "default" }]
        })),
        Some("plan".to_string())
    );
    assert_eq!(
        extract_initial_mode(&json!({
            "modes": { "current_mode_id": "review" }
        })),
        Some("review".to_string())
    );
    assert_eq!(
        extract_initial_mode(&json!({
            "modes": { "currentModeId": "   " },
            "configOptions": [
                { "id": "model", "category": "model", "currentValue": "pro" },
                { "id": "custom", "category": "mode", "currentValue": "accept-edits" }
            ]
        })),
        Some("accept-edits".to_string())
    );
    assert_eq!(
        extract_initial_mode(&json!({
            "configOptions": [{ "id": "mode", "currentValue": "   " }]
        })),
        None
    );
    assert_eq!(extract_initial_mode(&json!({})), None);
}

#[test]
fn build_acp_args_with_options_includes_add_dir_agent_sandbox_and_never_dangerous_flags() {
    assert_eq!(build_acp_args(true), vec!["acp", "--process-per-session"]);
    assert_eq!(build_acp_args(false), vec!["acp"]);

    let args = build_acp_args_with_options(
        true,
        &[
            "C:\\books\\extra1".to_string(),
            "  ".to_string(),
            "C:\\books\\extra2".to_string(),
        ],
        Some(" novel-architect "),
        true,
    );
    assert_eq!(
        args,
        vec![
            "acp",
            "--process-per-session",
            "--add-dir",
            "C:\\books\\extra1",
            "--add-dir",
            "C:\\books\\extra2",
            "--agent",
            "novel-architect",
            "--sandbox",
        ]
    );
    for forbidden in [
        "--dangerously-skip-permissions",
        "--override_user_agent_name",
        "--yolo",
    ] {
        assert!(!args.iter().any(|a| a == forbidden));
    }

    let minimal = build_acp_args_with_options(false, &[], Some("  "), false);
    assert_eq!(minimal, vec!["acp"]);
}

#[test]
fn parse_agent_capabilities_extracts_all_allround_flags() {
    assert_eq!(
        parse_agent_capabilities(&json!({})),
        ParsedAgentCapabilities::default()
    );

    let top_load_false = parse_agent_capabilities(&json!({
        "agentCapabilities": {
            "loadSession": false,
            "sessionCapabilities": { "load": {} }
        }
    }));
    assert_eq!(top_load_false.supports_load_session, Some(false));

    let camel = parse_agent_capabilities(&json!({
        "agentCapabilities": {
            "mcpCapabilities": { "http": true },
            "promptCapabilities": { "image": true },
            "sessionCapabilities": {
                "load": {},
                "close": {},
                "list": {},
                "fork": {},
                "additionalDirectories": {}
            }
        }
    }));
    assert_eq!(camel.supports_http_mcp, Some(true));
    assert_eq!(camel.supports_load_session, Some(true));
    assert_eq!(camel.supports_close_session, Some(true));
    assert_eq!(camel.supports_image_prompt, Some(true));
    assert_eq!(camel.supports_list_sessions, Some(true));
    assert_eq!(camel.supports_fork_session, Some(true));
    assert_eq!(camel.supports_additional_directories, Some(true));

    let snake = parse_agent_capabilities(&json!({
        "agent_capabilities": {
            "prompt_capabilities": { "image": false },
            "session_capabilities": {
                "list": true,
                "fork": false,
                "additional_directories": true
            }
        }
    }));
    assert_eq!(snake.supports_image_prompt, Some(false));
    assert_eq!(snake.supports_list_sessions, Some(true));
    assert_eq!(snake.supports_fork_session, Some(false));
    assert_eq!(snake.supports_additional_directories, Some(true));
}
