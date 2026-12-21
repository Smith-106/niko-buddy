// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::BridgeOutcome;

fn sd_mock_bridge_ctx<F>(handler: F) -> ToolContext
where
    F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
{
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(std::sync::Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let op = payload["op"].as_str().unwrap_or_default();
        let outcome = match handler(op, &payload) {
            Ok(v) => BridgeOutcome {
                ok: true,
                value: Some(v),
                error: None,
            },
            Err(e) => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(e),
            },
        };
        bridge.resolve(id, outcome);
        Ok(())
    }));
    ctx
}

#[test]
fn w3b_parse_skill_selector_array_and_skills_list_query() {
    assert_eq!(
        parse_optional_skill_selector_array(&json!({}), "skills.get", "ids").unwrap(),
        None
    );
    assert_eq!(
        parse_optional_skill_selector_array(&json!({ "ids": null }), "skills.get", "ids").unwrap(),
        None
    );
    assert_eq!(
        parse_optional_skill_selector_array(
            &json!({ "ids": ["  alpha  ", "beta", "alpha"] }),
            "skills.get",
            "ids"
        )
        .unwrap(),
        Some(vec!["alpha".to_string(), "beta".to_string()])
    );

    let too_many: Vec<String> = (0..=SKILLS_MAX_SELECTOR_ITEMS)
        .map(|i| format!("s{i}"))
        .collect();
    for bad in [
        json!({ "ids": "not-array" }),
        json!({ "ids": [] }),
        json!({ "ids": too_many }),
        json!({ "ids": ["ok", 42] }),
        json!({ "ids": ["line1\nline2"] }),
        json!({ "ids": ["   "] }),
    ] {
        let err = parse_optional_skill_selector_array(&bad, "skills.get", "ids")
            .expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let list_ok = build_skills_list_query(&json!({
        "stage": "planning",
        "kind": "de_ai",
        "includeDeAi": false,
        "includeBuiltin": true,
        "enabledOnly": true,
        "query": "  pacing  ",
        "offset": 10,
        "limit": 25
    }))
    .unwrap();
    assert_eq!(list_ok.op, "skills-list");
    let lp = list_ok.params.as_ref().unwrap();
    assert_eq!(lp["stage"], "planning");
    assert_eq!(lp["kind"], "de_ai");
    assert_eq!(lp["includeDeAi"], false);
    assert_eq!(lp["includeBuiltin"], true);
    assert_eq!(lp["enabledOnly"], true);
    assert_eq!(lp["query"], "pacing");
    assert_eq!(lp["offset"], 10);
    assert_eq!(lp["limit"], 25);

    for bad in [
        json!({ "query": 123 }),
        json!({ "query": "bad\nquery" }),
        json!({ "query": "a".repeat(SKILLS_MAX_QUERY_CHARS + 1) }),
        json!({ "stage": "invalid" }),
        json!({ "kind": "invalid" }),
        json!({ "extra": true }),
    ] {
        let err = build_skills_list_query(&bad).expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[test]
fn w3b_build_skills_get_query_validation_and_all_fields() {
    let err_missing = build_skills_get_query(&json!({})).unwrap_err();
    assert_eq!(err_missing.code, INVALID_PARAMS);
    assert!(err_missing.message.contains("至少需要提供"));

    assert_eq!(
        build_skills_get_query(&json!({ "ids": ["s1"] }))
            .unwrap()
            .op,
        "skills-get"
    );
    assert_eq!(
        build_skills_get_query(&json!({ "names": ["hook"] }))
            .unwrap()
            .op,
        "skills-get"
    );
    assert_eq!(
        build_skills_get_query(&json!({ "stage": "drafting" }))
            .unwrap()
            .op,
        "skills-get"
    );

    let full = build_skills_get_query(&json!({
        "ids": ["id-1", "id-1"],
        "names": [" name-1 "],
        "stage": "review",
        "includeDeAi": false,
        "includeDisabled": true,
        "stripFrontmatter": false,
        "maxCharsPerSkill": 500,
        "maxTotalChars": 2000
    }))
    .unwrap();
    let fp = full.params.as_ref().unwrap();
    assert_eq!(fp["ids"], json!(["id-1"]));
    assert_eq!(fp["names"], json!(["name-1"]));
    assert_eq!(fp["stage"], "review");
    assert_eq!(fp["includeDeAi"], false);
    assert_eq!(fp["includeDisabled"], true);
    assert_eq!(fp["stripFrontmatter"], false);
    assert_eq!(fp["maxCharsPerSkill"], 500);
    assert_eq!(fp["maxTotalChars"], 2000);

    for bad in [
        json!({ "ids": ["s1"], "maxCharsPerSkill": 100 }),
        json!({ "ids": ["s1"], "maxTotalChars": 999_999 }),
        json!({ "ids": ["s1"], "includeDisabled": "yes" }),
        json!({ "ids": ["s1"], "unknown": 1 }),
    ] {
        let err = build_skills_get_query(&bad).expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[test]
fn w3b_deduction_path_safety_and_query_builders() {
    for unsafe_tok in ["%2e", "%2F", "%5c", "%25", "%00", "%1f", "%7f"] {
        assert!(
            has_unsafe_encoded_path_tokens(unsafe_tok),
            "expected unsafe: {unsafe_tok}"
        );
    }
    for safe_tok in ["plain.md", "a%20b.md", "trailing%2", "nonhex%zz.md"] {
        assert!(
            !has_unsafe_encoded_path_tokens(safe_tok),
            "expected safe: {safe_tok}"
        );
    }

    let too_long = format!("frameworks/{}.md", "a".repeat(DEDUCTION_MAX_REL_PATH_CHARS));
    for bad in [
        "",
        "   ",
        " frameworks/a.md",
        "frameworks/a.md ",
        too_long.as_str(),
        "frameworks/a\nb.md",
        "frameworks/a\x00b.md",
        "frameworks/%2e%2e/x.md",
        "frameworks\\a.md",
        "C:frameworks/a.md",
        "/frameworks/a.md",
        "~/frameworks/a.md",
        "frameworks//a.md",
        "./frameworks/a.md",
        "../frameworks/a.md",
        ".hidden/a.md",
        "frameworks/.hidden.md",
        "frameworks/notes.txt",
        ".md",
        ".json",
        "frameworks/.md",
        "frameworks/.json",
    ] {
        let err = validate_safe_simulation_relative_path(bad, "deduction.read", "relativePath")
            .expect_err(&format!("expected rejection for {bad:?}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad:?}");
    }

    assert_eq!(
        validate_safe_simulation_relative_path(
            "frameworks/a%20plan.MD",
            "deduction.read",
            "relativePath"
        )
        .unwrap(),
        "frameworks/a%20plan.MD"
    );
    assert_eq!(
        validate_safe_simulation_relative_path(
            "results/out.JSON",
            "deduction.read",
            "relativePath"
        )
        .unwrap(),
        "results/out.JSON"
    );

    let dl = build_deduction_list_query(&json!({
        "category": "frameworks",
        "query": "  arc  ",
        "offset": 1,
        "limit": 20
    }))
    .unwrap();
    assert_eq!(dl.op, "deduction-list");
    let dlp = dl.params.as_ref().unwrap();
    assert_eq!(dlp["category"], "frameworks");
    assert_eq!(dlp["query"], "arc");
    assert_eq!(dlp["offset"], 1);
    assert_eq!(dlp["limit"], 20);
    assert_eq!(
        build_deduction_list_query(&json!({ "query": 123 }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        build_deduction_list_query(&json!({ "category": "bogus" }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    let dr = build_deduction_read_query(&json!({
        "relativePath": "results/run.json",
        "offset": 4,
        "limit": 512
    }))
    .unwrap();
    assert_eq!(dr.op, "deduction-read");
    let drp = dr.params.as_ref().unwrap();
    assert_eq!(drp["relativePath"], "results/run.json");
    assert_eq!(drp["offset"], 4);
    assert_eq!(drp["limit"], 512);
    assert_eq!(
        build_deduction_read_query(&json!({})).unwrap_err().code,
        INVALID_PARAMS
    );
    assert_eq!(
        build_deduction_read_query(&json!({ "relativePath": "../escape.md" }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        build_deduction_read_query(&json!({ "relativePath": "a/b.md", "limit": 0 }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}

#[tokio::test]
async fn w3b_skills_and_deduction_tools_metadata_and_call() {
    let cases: [(&dyn McpTool, &str, SessionScope); 4] = [
        (&SkillsListTool, "skills.list", SessionScope::Read),
        (&SkillsGetTool, "skills.get", SessionScope::Read),
        (&DeductionListTool, "deduction.list", SessionScope::Read),
        (&DeductionReadTool, "deduction.read", SessionScope::Read),
    ];
    for (tool, expected_name, expected_scope) in cases {
        assert_eq!(tool.name(), expected_name);
        assert!(!tool.description().is_empty());
        assert_eq!(tool.input_schema()["type"], "object");
        assert_eq!(tool.required_scope(), expected_scope);
    }

    let ctx =
        sd_mock_bridge_ctx(|op, payload| Ok(json!({ "op": op, "params": payload["params"] })));

    let sl = SkillsListTool
        .call(&ctx, &json!({ "kind": "all" }))
        .await
        .unwrap();
    assert_eq!(sl["op"], "skills-list");

    let sg = SkillsGetTool
        .call(&ctx, &json!({ "stage": "writing" }))
        .await
        .unwrap();
    assert_eq!(sg["op"], "skills-get");

    let dl = DeductionListTool
        .call(&ctx, &json!({ "category": "exports" }))
        .await
        .unwrap();
    assert_eq!(dl["op"], "deduction-list");

    let dr = DeductionReadTool
        .call(&ctx, &json!({ "relativePath": "exports/final.md" }))
        .await
        .unwrap();
    assert_eq!(dr["op"], "deduction-read");

    assert_eq!(
        SkillsListTool
            .call(&ctx, &json!({ "bad": 1 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        SkillsGetTool.call(&ctx, &json!({})).await.unwrap_err().code,
        INVALID_PARAMS
    );
    assert_eq!(
        DeductionListTool
            .call(&ctx, &json!({ "query": [] }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        DeductionReadTool
            .call(&ctx, &json!({ "relativePath": "bad.exe" }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}

#[test]
fn w3c7_skills_and_deduction_invalid_optional_param_propagation() {
    for bad in [
        json!({ "includeDeAi": "no" }),
        json!({ "includeBuiltin": 1 }),
    ] {
        let err = build_skills_list_query(&bad).expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    for bad in [
        json!({ "names": [] }),
        json!({ "stage": "bogus" }),
        json!({ "ids": ["s1"], "includeDeAi": 1 }),
        json!({ "ids": ["s1"], "stripFrontmatter": "yes" }),
    ] {
        let err = build_skills_get_query(&bad).expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err = build_deduction_read_query(&json!({ "relativePath": "a/b.md", "offset": -1 }))
        .expect_err("negative offset must fail");
    assert_eq!(err.code, INVALID_PARAMS);
}
