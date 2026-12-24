// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c7_append_profile_query_handles_empty_fragments_and_existing_params() {
    let default_writer = append_profile_query("   ", "writer-sub");
    assert_eq!(
        default_writer,
        format!("{DUAL_PROFILE_MCP_DEFAULT_ENDPOINT}?profile=writer-sub&compact=1")
    );

    let merged = append_profile_query(
        "http://127.0.0.1:45871/mcp?foo=1&&profile=old&PROFILE=dup&flag&bar=2&#sec",
        "reviewer",
    );
    assert_eq!(
        merged,
        "http://127.0.0.1:45871/mcp?foo=1&flag&bar=2&profile=reviewer&compact=1#sec"
    );

    let frag_only = append_profile_query("http://127.0.0.1:45871/mcp#top", "writer-sub");
    assert_eq!(
        frag_only,
        "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1#top"
    );

    let keep_compact_zero =
        append_profile_query("http://127.0.0.1:45871/mcp?compact=0", "writer-sub");
    assert_eq!(
        keep_compact_zero,
        "http://127.0.0.1:45871/mcp?compact=0&profile=writer-sub"
    );

    let keep_exposure_full =
        append_profile_query("http://127.0.0.1:45871/mcp?exposure=full", "reviewer");
    assert_eq!(
        keep_exposure_full,
        "http://127.0.0.1:45871/mcp?exposure=full&profile=reviewer"
    );
}

#[test]
fn w3c7_dual_profile_mcp_and_plugin_bundle_builders() {
    let fallback_cfg = build_dual_profile_antigravity_mcp_config("", Some("   "));
    let servers = fallback_cfg["mcpServers"].as_object().expect("mcpServers");
    assert_eq!(
        servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["headers"]["Authorization"],
        format!("Bearer {DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER}")
    );
    assert_eq!(
        servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["timeoutSeconds"],
        DUAL_PROFILE_MCP_TIMEOUT_SECONDS
    );

    let rendered = render_dual_profile_antigravity_mcp_config_json(
        "http://127.0.0.1:45871/mcp?a=1#h",
        Some("  secret-tok  "),
    );
    assert!(rendered.ends_with('\n'));
    let parsed: Value = serde_json::from_str(&rendered).expect("valid json");
    assert_eq!(
        parsed["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
        "http://127.0.0.1:45871/mcp?a=1&profile=writer-sub&compact=1#h"
    );
    assert_eq!(
        parsed["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]["Authorization"],
        "Bearer secret-tok"
    );

    let m_none: Value =
        serde_json::from_str(&render_plugin_manifest(None)).expect("manifest without disabled");
    assert!(m_none.get("disabled").is_none());
    let m_true: Value =
        serde_json::from_str(&render_plugin_manifest(Some(true))).expect("manifest disabled=true");
    assert_eq!(m_true["disabled"], true);

    let bundle = build_plugin_bundle(Some(false));
    assert_eq!(bundle.len(), 2 + STATIC_PLUGIN_MARKDOWN_FILES.len());
    assert_eq!(bundle[0].0, "plugin.json");
    assert_eq!(bundle[1].0, DUAL_PROFILE_MCP_EXAMPLE_FILENAME);
}
