// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::*;
use crate::mcp_server::session::{SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile};
use crate::mcp_server::state_bridge::{BridgeOutcome, StateQuery};
use crate::mcp_server::tools::build_registry;
use crate::mcp_server::tools::shared::is_project_drift_exempt_op;

fn capturing_ctx(reply: Value) -> (ToolContext, Arc<Mutex<Vec<StateQuery>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen);
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"]
            .as_str()
            .ok_or_else(|| "missing id".to_string())?
            .to_string();
        let op = payload["op"]
            .as_str()
            .ok_or_else(|| "missing op".to_string())?
            .to_string();
        let mut q = StateQuery::new(&op);
        if let Some(params) = payload.get("params").filter(|v| !v.is_null()) {
            q.params = Some(params.clone());
        }
        seen_clone.lock().unwrap().push(q);
        bridge.resolve(
            &id,
            BridgeOutcome {
                ok: true,
                value: Some(reply.clone()),
                error: None,
            },
        );
        Ok(())
    }));
    (ctx, seen)
}

#[test]
fn knowledge_and_web_tools_are_read_only_visible_across_all_profiles_and_compact() {
    let reg = build_registry();
    let names = ["knowledge.query", "web.fetch"];

    for name in names {
        assert_eq!(
            reg.required_scope(name),
            Some(SessionScope::Read),
            "{name} must be SessionScope::Read"
        );
        assert!(
            !reg.privileged_tools().contains(&name),
            "{name} must not be privileged"
        );
        for profile in ToolProfile::ALL {
            assert!(profile.allows(name), "{profile:?} must allow {name}");
            // 知识库与联网检索收敛为按需通过 tools.describe / tools.invoke 调用，保首屏紧凑
            let compact = reg.list_for_style_and_mode(
                SessionScope::Project,
                profile,
                ToolNamingStyle::Dot,
                ToolExposureMode::Compact,
            );
            let compact_names: Vec<&str> = compact["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v["name"].as_str())
                .collect();
            assert!(!compact_names.contains(&name));
        }
    }
    for (alias, canonical) in [
        ("knowledge.search", "knowledge.query"),
        ("knowledge.list", "knowledge.query"),
        ("knowledge.read", "knowledge.query"),
        ("web.search", "web.fetch"),
        ("web.read_page", "web.fetch"),
    ] {
        assert_eq!(
            reg.resolve_call(alias, &json!({}))
                .expect("legacy alias")
                .0
                .name(),
            canonical
        );
    }

    for op in [
        "knowledge-search",
        "knowledge-list",
        "knowledge-read",
        "web-search",
        "web-read-page",
    ] {
        assert!(
            StateQuery::new(op).is_read_only(),
            "StateQuery({op}) must be read-only"
        );
    }
    assert!(is_project_drift_exempt_op("web-search"));
    assert!(is_project_drift_exempt_op("web-read-page"));
    assert!(!is_project_drift_exempt_op("knowledge-search"));
    assert!(!is_project_drift_exempt_op("knowledge-list"));
    assert!(!is_project_drift_exempt_op("knowledge-read"));
}

#[tokio::test]
async fn knowledge_search_forwards_sanitized_params_and_rejects_bad_inputs() {
    let (ctx, seen) = capturing_ctx(json!({ "query": "玄铁剑", "totalHits": 1, "hits": [] }));
    let tool = KnowledgeSearchTool;

    let out = tool
        .call(
            &ctx,
            &json!({
                "query": "  玄铁剑  ",
                "topK": 6,
                "pathPrefix": "./wiki/entities/",
                "includeVector": true,
                "includeRelated": false
            }),
        )
        .await
        .expect("knowledge.search should succeed");
    assert_eq!(out["totalHits"], json!(1));
    {
        let captured = seen.lock().unwrap();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].op, "knowledge-search");
        assert_eq!(
            captured[0].params,
            Some(json!({
                "query": "玄铁剑",
                "topK": 6,
                "pathPrefix": "wiki/entities",
                "includeVector": true,
                "includeRelated": false
            }))
        );
    }

    // Reject unknown field, empty query, and unsafe prefixes
    assert!(tool
        .call(&ctx, &json!({ "query": "x", "extra": 1 }))
        .await
        .is_err());
    assert!(tool.call(&ctx, &json!({ "query": "   " })).await.is_err());
    for bad_prefix in [
        "../secret",
        "/etc/passwd",
        "C:/Windows/System32",
        "wiki/../.git/config",
        "wiki/.git/HEAD",
        "private/notes",
    ] {
        assert!(
            tool.call(&ctx, &json!({ "query": "hero", "pathPrefix": bad_prefix }))
                .await
                .is_err(),
            "prefix `{bad_prefix}` must be rejected"
        );
    }
}

#[tokio::test]
async fn knowledge_list_and_read_enforce_sandbox_and_bounds() {
    let (ctx, seen) = capturing_ctx(json!({ "ok": true }));
    let list_tool = KnowledgeListTool;
    let read_tool = KnowledgeReadTool;

    list_tool
        .call(&ctx, &json!({}))
        .await
        .expect("empty args list should succeed");
    list_tool
        .call(
            &ctx,
            &json!({ "pathPrefix": "sources", "includeIndexSummary": false, "limit": 50 }),
        )
        .await
        .expect("sources prefix list should succeed");
    assert!(list_tool
        .call(&ctx, &json!({ "limit": 201 }))
        .await
        .is_err());
    assert!(list_tool
        .call(&ctx, &json!({ "pathPrefix": ".novel" }))
        .await
        .is_err());

    read_tool
        .call(
            &ctx,
            &json!({ "relativePath": "wiki/entities/lin-chuan.md", "offset": 100, "maxChars": 4000 }),
        )
        .await
        .expect("wiki file read should succeed");
    read_tool
        .call(&ctx, &json!({ "relativePath": "purpose.md" }))
        .await
        .expect("purpose.md read should succeed");
    read_tool
        .call(&ctx, &json!({ "relativePath": "sources/ref.txt" }))
        .await
        .expect("sources file read should succeed");

    for bad_path in [
        "wiki/",
        "wiki",
        "../secret.md",
        "wiki/../secret.md",
        "/wiki/a.md",
        "C:\\wiki\\a.md",
        "wiki/.git/config",
        ".novel/status.json",
        "wiki/a\nb.md",
    ] {
        assert!(
            read_tool
                .call(&ctx, &json!({ "relativePath": bad_path }))
                .await
                .is_err(),
            "relativePath `{bad_path}` must be rejected"
        );
    }
    assert!(read_tool
        .call(
            &ctx,
            &json!({ "relativePath": "purpose.md", "maxChars": 100 })
        )
        .await
        .is_err());
    assert!(read_tool
        .call(
            &ctx,
            &json!({ "relativePath": "purpose.md", "maxChars": 30001 })
        )
        .await
        .is_err());

    let ops: Vec<String> = seen
        .lock()
        .unwrap()
        .iter()
        .map(|q| q.op.to_string())
        .collect();
    assert_eq!(
        ops,
        vec![
            "knowledge-list",
            "knowledge-list",
            "knowledge-read",
            "knowledge-read",
            "knowledge-read"
        ]
    );
}

#[tokio::test]
async fn web_search_and_read_page_validate_ssrf_and_forward_clean_params() {
    let (ctx, seen) = capturing_ctx(json!({ "status": "ok" }));
    let search_tool = WebSearchTool;
    let read_tool = WebReadPageTool;

    search_tool
        .call(&ctx, &json!({ "query": "唐代府兵制", "maxResults": 5 }))
        .await
        .expect("web.search should succeed");
    assert!(search_tool
        .call(&ctx, &json!({ "query": "", "maxResults": 5 }))
        .await
        .is_err());
    assert!(search_tool
        .call(&ctx, &json!({ "query": "ok", "maxResults": 11 }))
        .await
        .is_err());
    assert!(search_tool
        .call(&ctx, &json!({ "query": "ok", "unknown": true }))
        .await
        .is_err());

    read_tool
        .call(
            &ctx,
            &json!({ "url": "https://example.com/article", "maxChars": 4000 }),
        )
        .await
        .expect("public https url should pass Rust pre-check");

    for bad_url in [
        "http://127.0.0.1:45871/mcp",
        "http://localhost:8080/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal",
        "file:///etc/passwd",
        "https://user:pass@example.com/secret",
        "ftp://example.com/file",
    ] {
        assert!(
            read_tool
                .call(&ctx, &json!({ "url": bad_url }))
                .await
                .is_err(),
            "SSRF/non-public url `{bad_url}` must be rejected at MCP boundary"
        );
    }
    assert!(read_tool
        .call(
            &ctx,
            &json!({ "url": "https://example.com/", "maxChars": 50 })
        )
        .await
        .is_err());

    let captured = seen.lock().unwrap();
    assert_eq!(captured.len(), 2);
    assert_eq!(captured[0].op, "web-search");
    assert_eq!(
        captured[0].params,
        Some(json!({ "query": "唐代府兵制", "maxResults": 5 }))
    );
    assert_eq!(captured[1].op, "web-read-page");
    assert_eq!(
        captured[1].params,
        Some(json!({ "url": "https://example.com/article", "maxChars": 4000 }))
    );
}

#[tokio::test]
async fn knowledge_and_web_tools_cover_metadata_and_every_param_error_closure() {
    let (ctx, _) = capturing_ctx(json!({ "ok": true }));
    let ks = KnowledgeSearchTool;
    let kl = KnowledgeListTool;
    let kr = KnowledgeReadTool;
    let ws = WebSearchTool;
    let wr = WebReadPageTool;

    for t in [
        &ks as &dyn McpTool,
        &kl as &dyn McpTool,
        &kr as &dyn McpTool,
        &ws as &dyn McpTool,
        &wr as &dyn McpTool,
    ] {
        assert!(!t.name().is_empty());
        assert!(!t.description().is_empty());
        assert!(t.input_schema().is_object());
    }

    // knowledge.search invalid types & ranges
    assert!(ks.call(&ctx, &json!({ "query": 123 })).await.is_err());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "topK": 0 }))
        .await
        .is_err());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "pathPrefix": 42 }))
        .await
        .is_err());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "pathPrefix": "   " }))
        .await
        .is_ok());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "pathPrefix": "./" }))
        .await
        .is_err());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "pathPrefix": "wiki//sub" }))
        .await
        .is_err());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "includeVector": "yes" }))
        .await
        .is_err());
    assert!(ks
        .call(&ctx, &json!({ "query": "ok", "includeRelated": "no" }))
        .await
        .is_err());

    // knowledge.list invalid args
    assert!(kl.call(&ctx, &json!({ "unknown": true })).await.is_err());
    assert!(kl
        .call(&ctx, &json!({ "includeIndexSummary": "yes" }))
        .await
        .is_err());

    // knowledge.read invalid args
    assert!(kr
        .call(&ctx, &json!({ "relativePath": "purpose.md", "extra": 1 }))
        .await
        .is_err());
    assert!(kr
        .call(&ctx, &json!({ "relativePath": 999 }))
        .await
        .is_err());
    assert!(kr
        .call(
            &ctx,
            &json!({ "relativePath": "purpose.md", "offset": "bad" })
        )
        .await
        .is_err());

    // web.search invalid query type
    assert!(ws.call(&ctx, &json!({ "query": 999 })).await.is_err());

    // web.read_page invalid args
    assert!(wr
        .call(
            &ctx,
            &json!({ "url": "https://example.com/", "extra": true })
        )
        .await
        .is_err());
    assert!(wr.call(&ctx, &json!({ "url": 999 })).await.is_err());
    assert!(wr
        .call(&ctx, &json!({ "url": "https://example.com/\nline2" }))
        .await
        .is_err());
}

#[tokio::test]
async fn issue_90_knowledge_tools_accept_both_qm_and_wiki_prefixes_while_preserving_guards() {
    let (ctx, seen) = capturing_ctx(json!({ "ok": true }));
    let ks = KnowledgeSearchTool;
    let kl = KnowledgeListTool;
    let kr = KnowledgeReadTool;

    // QM/ 与 QM 目录前缀在 search / list / read 均合法
    ks.call(
        &ctx,
        &json!({ "query": "茶壶", "pathPrefix": "./QM/entities/" }),
    )
    .await
    .expect("knowledge.search must accept QM/ pathPrefix");
    kl.call(&ctx, &json!({ "pathPrefix": "QM" }))
        .await
        .expect("knowledge.list must accept QM directory prefix");
    kr.call(
        &ctx,
        &json!({ "relativePath": "QM/entities/items/teapot.md" }),
    )
    .await
    .expect("knowledge.read must accept QM/ file path");

    // 大小写敏感与穿越守卫仍严格拦截
    for bad in [
        "QM",
        "QM/",
        "qm/entities/items/teapot.md",
        "QM/../secret.md",
        "QM/.git/config",
        "/QM/entities/a.md",
    ] {
        assert!(
            kr.call(&ctx, &json!({ "relativePath": bad }))
                .await
                .is_err(),
            "knowledge.read must reject `{bad}`"
        );
    }
    assert!(ks
        .call(&ctx, &json!({ "query": "x", "pathPrefix": "qm/entities" }))
        .await
        .is_err());

    let captured = seen.lock().unwrap();
    assert_eq!(captured.len(), 3);
    assert_eq!(
        captured[0].params.as_ref().unwrap()["pathPrefix"],
        "QM/entities"
    );
    assert_eq!(captured[1].params.as_ref().unwrap()["pathPrefix"], "QM");
    assert_eq!(
        captured[2].params.as_ref().unwrap()["relativePath"],
        "QM/entities/items/teapot.md"
    );
}
