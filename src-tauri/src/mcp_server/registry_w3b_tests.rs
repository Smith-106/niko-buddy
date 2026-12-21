// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn registry_default_is_empty_and_transitions_on_register() {
    let mut reg = ToolRegistry::default();
    assert!(reg.is_empty());
    assert_eq!(reg.len(), 0);

    reg.register(Arc::new(PingTool));
    assert!(!reg.is_empty());
    assert_eq!(reg.len(), 1);
}

#[test]
fn profile_blocked_guidance_covers_fallback_arms() {
    let cases = [
        (ToolProfile::FullLegacy, "chapter.write"),
        (ToolProfile::FullLegacy, "draft.patch"),
        (ToolProfile::FullLegacy, "draft.record_review"),
        (ToolProfile::WriterSub, "style.exemplars"),
        (ToolProfile::WriterSub, "draft.diff"),
        (ToolProfile::WriterSub, "review.update_anti_ai_rule"),
        (ToolProfile::WriterSub, "ops.export_book"),
        (ToolProfile::WriterSub, "unknown.custom_tool"),
    ];
    for (profile, tool_name) in cases {
        let (replacements, msg) = profile.blocked_guidance(tool_name);
        assert!(!replacements.is_empty(), "{profile:?} / {tool_name}");
        assert!(!msg.trim().is_empty(), "{profile:?} / {tool_name}");
    }
}
