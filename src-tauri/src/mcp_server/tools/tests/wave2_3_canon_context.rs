use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::tools::canon::{
    parse_canon_episodes_args, parse_canon_facts_known_by_args, ParsedCanonEpisodesArgs,
    ParsedCanonFactsKnownByArgs, CANON_POV_MAX_CHARS,
};
use crate::mcp_server::tools::skills_deduction::{
    build_deduction_list_query, build_deduction_read_query, build_skills_get_query,
    build_skills_list_query, SKILLS_MAX_QUERY_CHARS, SKILLS_MAX_SELECTOR_ITEMS,
};
use crate::mcp_server::tools::*;
use serde_json::{json, Value};
use std::path::PathBuf;

#[tokio::test]
async fn wave2_four_readonly_tools_enforce_strict_schemas_null_tolerance_and_read_scope() {
    let reg = build_registry();
    assert_eq!(reg.len(), 54, "全量注册表应为 54 个工具");
    assert_eq!(
        reg.privileged_tools().len(),
        28,
        "privileged 工具数必须严格锁定 28"
    );
    assert_eq!(
        reg.required_scope("draft.accept"),
        Some(SessionScope::Full),
        "draft.accept 必须严格锁定 SessionScope::Full"
    );
    assert!(!ToolProfile::Reviewer.allows("draft.accept"));

    let write_like = crate::mcp_server::contains_write_like_tool(&reg);
    for name in ["skills.read", "canon.query"] {
        assert_eq!(
            reg.required_scope(name),
            Some(SessionScope::Read),
            "{name} 必须严格为 SessionScope::Read"
        );
        assert!(
            !reg.privileged_tools().contains(&name),
            "{name} 不得进入 privileged 列表"
        );
        assert!(!write_like.contains(&name), "WRITE_HINTS 不得误报 {name}");
    }
    for (alias, canonical) in [
        ("skills.list", "skills.read"),
        ("skills.get", "skills.read"),
        ("canon.facts_known_by", "canon.query"),
        ("canon.episodes", "canon.query"),
    ] {
        assert_eq!(
            reg.resolve_call(alias, &json!({}))
                .expect("legacy alias")
                .0
                .name(),
            canonical
        );
    }

    for schema in [
        SkillsListTool.input_schema(),
        SkillsGetTool.input_schema(),
        CanonFactsKnownByTool.input_schema(),
        CanonEpisodesTool.input_schema(),
    ] {
        assert_eq!(schema["type"], json!("object"));
        assert_eq!(schema["additionalProperties"], json!(false));
    }

    // 1. skills.list: empty, full, and explicit optional nulls
    let q_list_empty = build_skills_list_query(&json!({})).expect("skills.list empty ok");
    assert_eq!(q_list_empty.op, "skills-list");
    assert_eq!(q_list_empty.params, Some(json!({})));

    let q_list_nulls = build_skills_list_query(&json!({
        "stage": null,
        "kind": null,
        "includeDeAi": null,
        "includeBuiltin": null,
        "enabledOnly": null,
        "query": null,
        "offset": null,
        "limit": null
    }))
    .expect("skills.list optional nulls ok");
    assert_eq!(q_list_nulls.params, Some(json!({})));

    let q_list_full = build_skills_list_query(&json!({
        "stage": "outline",
        "kind": "writing",
        "includeDeAi": false,
        "includeBuiltin": true,
        "enabledOnly": true,
        "query": "  节奏  ",
        "offset": 0,
        "limit": 50
    }))
    .expect("skills.list full ok");
    assert_eq!(
        q_list_full.params,
        Some(json!({
            "stage": "outline",
            "kind": "writing",
            "includeDeAi": false,
            "includeBuiltin": true,
            "enabledOnly": true,
            "query": "节奏",
            "offset": 0,
            "limit": 50
        }))
    );

    // 2. skills.get: ids/names/stage selectors, dedup/trim, optional nulls
    let q_get_ids = build_skills_get_query(&json!({
        "ids": [" skill-a ", "skill-a", "skill-b"],
        "names": null,
        "stage": null,
        "includeDeAi": null,
        "includeDisabled": true,
        "stripFrontmatter": false,
        "maxCharsPerSkill": 6000,
        "maxTotalChars": 18000
    }))
    .expect("skills.get ids ok");
    assert_eq!(q_get_ids.op, "skills-get");
    assert_eq!(
        q_get_ids.params,
        Some(json!({
            "ids": ["skill-a", "skill-b"],
            "includeDisabled": true,
            "stripFrontmatter": false,
            "maxCharsPerSkill": 6000,
            "maxTotalChars": 18000
        }))
    );

    let q_get_stage = build_skills_get_query(&json!({
        "stage": "review",
        "ids": null,
        "names": null,
        "maxCharsPerSkill": null,
        "maxTotalChars": null
    }))
    .expect("skills.get stage ok");
    assert_eq!(q_get_stage.params, Some(json!({ "stage": "review" })));

    // 3. canon.facts_known_by: required pov + default limit=50 + optional nulls
    let parsed_pov_default = parse_canon_facts_known_by_args(&json!({
        "pov": "  林澈  ",
        "atChapter": null,
        "includeInvalidated": null,
        "offset": null,
        "limit": null
    }))
    .expect("canon.facts_known_by defaults ok");
    assert_eq!(
        parsed_pov_default,
        ParsedCanonFactsKnownByArgs {
            pov: "林澈".to_string(),
            at_chapter: None,
            include_invalidated: None,
            offset: None,
            limit: Some(50),
        }
    );

    let parsed_pov_full = parse_canon_facts_known_by_args(&json!({
        "pov": "alice",
        "atChapter": 12,
        "includeInvalidated": true,
        "offset": 5,
        "limit": 200
    }))
    .expect("canon.facts_known_by full ok");
    assert_eq!(
        parsed_pov_full,
        ParsedCanonFactsKnownByArgs {
            pov: "alice".to_string(),
            at_chapter: Some(12),
            include_invalidated: Some(true),
            offset: Some(5),
            limit: Some(200),
        }
    );

    // 4. canon.episodes: required chapterNumber + default limit=50 + optional nulls
    let parsed_ep_default = parse_canon_episodes_args(&json!({
        "chapterNumber": 7,
        "offset": null,
        "limit": null
    }))
    .expect("canon.episodes defaults ok");
    assert_eq!(
        parsed_ep_default,
        ParsedCanonEpisodesArgs {
            chapter_number: 7,
            offset: None,
            limit: Some(50),
        }
    );

    let parsed_ep_full = parse_canon_episodes_args(&json!({
        "chapterNumber": 100_000,
        "offset": 10,
        "limit": 1
    }))
    .expect("canon.episodes full ok");
    assert_eq!(
        parsed_ep_full,
        ParsedCanonEpisodesArgs {
            chapter_number: 100_000,
            offset: Some(10),
            limit: Some(1),
        }
    );

    // Fail-closed validation across all 4 tools before touching bridge or AppHandle
    let ctx = ToolContext::for_test();
    let over_pov = "a".repeat(CANON_POV_MAX_CHARS + 1);
    let over_query = "q".repeat(SKILLS_MAX_QUERY_CHARS + 1);
    let too_many_ids: Vec<String> = (0..=SKILLS_MAX_SELECTOR_ITEMS)
        .map(|i| format!("id-{i}"))
        .collect();
    let bad_cases: [(&dyn McpTool, Value); 31] = [
        // skills.list
        (&SkillsListTool, json!({ "unknown": null })),
        (&SkillsListTool, json!({ "stage": "bogus" })),
        (&SkillsListTool, json!({ "kind": "invalid" })),
        (&SkillsListTool, json!({ "enabledOnly": "true" })),
        (&SkillsListTool, json!({ "query": "   " })),
        (&SkillsListTool, json!({ "query": "line1\nline2" })),
        (&SkillsListTool, json!({ "query": over_query })),
        (&SkillsListTool, json!({ "limit": 0 })),
        (&SkillsListTool, json!({ "limit": 201 })),
        (&SkillsListTool, json!({ "offset": 100_001 })),
        // skills.get
        (&SkillsGetTool, json!({})),
        (
            &SkillsGetTool,
            json!({ "ids": null, "names": null, "stage": null }),
        ),
        (&SkillsGetTool, json!({ "stage": "review", "extra": null })),
        (&SkillsGetTool, json!({ "ids": [] })),
        (&SkillsGetTool, json!({ "ids": ["   "] })),
        (&SkillsGetTool, json!({ "ids": ["a\nb"] })),
        (&SkillsGetTool, json!({ "ids": too_many_ids })),
        (
            &SkillsGetTool,
            json!({ "stage": "review", "maxCharsPerSkill": 199 }),
        ),
        (
            &SkillsGetTool,
            json!({ "stage": "review", "maxCharsPerSkill": 20_001 }),
        ),
        (
            &SkillsGetTool,
            json!({ "stage": "review", "maxTotalChars": 499 }),
        ),
        (
            &SkillsGetTool,
            json!({ "stage": "review", "maxTotalChars": 30_001 }),
        ),
        // canon.facts_known_by
        (&CanonFactsKnownByTool, json!({})),
        (&CanonFactsKnownByTool, json!({ "pov": null })),
        (&CanonFactsKnownByTool, json!({ "pov": "   " })),
        (&CanonFactsKnownByTool, json!({ "pov": "alice\nbob" })),
        (&CanonFactsKnownByTool, json!({ "pov": over_pov })),
        (
            &CanonFactsKnownByTool,
            json!({ "pov": "alice", "atChapter": 0 }),
        ),
        (
            &CanonFactsKnownByTool,
            json!({ "pov": "alice", "limit": 201 }),
        ),
        (
            &CanonFactsKnownByTool,
            json!({ "pov": "alice", "unknown": null }),
        ),
        // canon.episodes
        (&CanonEpisodesTool, json!({ "chapterNumber": 0 })),
        (
            &CanonEpisodesTool,
            json!({ "chapterNumber": 1, "unknown": null }),
        ),
    ];
    for (tool, bad) in bad_cases {
        let err = tool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{} must reject bad args: {bad}",
            tool.name()
        );
    }
    // Additional canon.episodes missing / negative / out-of-range checks
    for bad in [
        json!({}),
        json!({ "chapterNumber": null }),
        json!({ "chapterNumber": -1 }),
        json!({ "chapterNumber": 100_001 }),
        json!({ "chapterNumber": 1, "limit": 0 }),
        json!({ "chapterNumber": 1, "limit": 201 }),
        json!({ "chapterNumber": 1, "offset": 100_001 }),
    ] {
        let err = CanonEpisodesTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "canon.episodes must reject bad args: {bad}"
        );
    }
}

#[tokio::test]
async fn wave3_deduction_read_tools_enforce_strict_schemas_null_tolerance_and_sec4_sandbox() {
    let reg = build_registry();
    assert_eq!(reg.len(), 54, "全量注册表应为 54 个工具");
    assert_eq!(
        reg.privileged_tools().len(),
        28,
        "privileged 工具数必须严格锁定 28"
    );
    assert_eq!(
        reg.required_scope("skills.read"),
        Some(crate::mcp_server::session::SessionScope::Read),
        "skills.read 必须严格锁定 SessionScope::Read"
    );
    assert!(
        !reg.privileged_tools().contains(&"skills.read"),
        "skills.read 不得进入 privileged_tools"
    );
    for alias in ["deduction.list", "deduction.read"] {
        assert_eq!(
            reg.resolve_call(alias, &json!({}))
                .expect("legacy alias")
                .0
                .name(),
            "skills.read"
        );
    }

    // Strict schemas disallow additionalProperties
    for schema in [
        DeductionListTool.input_schema(),
        DeductionReadTool.input_schema(),
    ] {
        assert_eq!(schema["additionalProperties"], json!(false));
    }

    // deduction.list: empty, explicit optional nulls, and full valid params
    let q_list_empty = build_deduction_list_query(&json!({})).expect("deduction.list empty ok");
    assert_eq!(q_list_empty.op, "deduction-list");
    let q_list_nulls = build_deduction_list_query(&json!({
        "category": null,
        "query": null,
        "offset": null,
        "limit": null
    }))
    .expect("deduction.list explicit optional nulls ok");
    assert_eq!(q_list_nulls.op, "deduction-list");
    let q_list_full = build_deduction_list_query(&json!({
        "category": "results",
        "query": "  alpha  ",
        "offset": 10,
        "limit": 25
    }))
    .expect("deduction.list full ok");
    let list_params = q_list_full.params.as_ref().expect("deduction.list params");
    assert_eq!(list_params["category"], json!("results"));
    assert_eq!(list_params["query"], json!("alpha"));
    assert_eq!(list_params["offset"], json!(10));
    assert_eq!(list_params["limit"], json!(25));

    // deduction.read: valid relative paths and optional slicing
    let q_read = build_deduction_read_query(&json!({
        "relativePath": "results/fw-alpha/result-001.json",
        "offset": 0,
        "limit": 4096
    }))
    .expect("deduction.read valid ok");
    assert_eq!(q_read.op, "deduction-read");
    assert_eq!(
        q_read.params.as_ref().expect("deduction.read params")["relativePath"],
        json!("results/fw-alpha/result-001.json")
    );
    let q_read_nulls = build_deduction_read_query(&json!({
        "relativePath": "frameworks/fw-1.md",
        "offset": null,
        "limit": null
    }))
    .expect("deduction.read optional nulls ok");
    assert_eq!(
        q_read_nulls
            .params
            .as_ref()
            .expect("deduction.read nulls params")["relativePath"],
        json!("frameworks/fw-1.md")
    );

    // Reject invalid parameters & SEC-4 attacks before reaching state bridge
    let ctx = ToolContext::for_test();
    let bad_cases: Vec<(&dyn McpTool, Value)> = vec![
        (&DeductionListTool, json!([])),
        (&DeductionListTool, json!({ "unknown": null })),
        (&DeductionListTool, json!({ "category": "scripts" })),
        (&DeductionListTool, json!({ "query": "   " })),
        (&DeductionListTool, json!({ "query": "a\nb" })),
        (&DeductionListTool, json!({ "query": "x".repeat(201) })),
        (&DeductionListTool, json!({ "offset": 100_001 })),
        (&DeductionListTool, json!({ "limit": 0 })),
        (&DeductionListTool, json!({ "limit": 201 })),
        (&DeductionReadTool, json!({})),
        (&DeductionReadTool, json!({ "relativePath": null })),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/fw.md", "extra": null }),
        ),
        (&DeductionReadTool, json!({ "relativePath": "" })),
        (
            &DeductionReadTool,
            json!({ "relativePath": " frameworks/fw.md" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "../secret.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/../../secret.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "..\\secret.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "%2e%2e/secret.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "%252e%252e/secret.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks%2ffw.md" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks%5cfw.md" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/fw.md\0.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "/etc/passwd.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "C:/secret.json" }),
        ),
        (&DeductionReadTool, json!({ "relativePath": "C:rel.json" })),
        (
            &DeductionReadTool,
            json!({ "relativePath": "//server/share/x.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/.hidden.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": ".niko-buddy/simulations/fw.md" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/CON.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/payload.exe" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/.json" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks//fw.md" }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/fw.md", "limit": 0 }),
        ),
        (
            &DeductionReadTool,
            json!({ "relativePath": "frameworks/fw.md", "limit": 50_001 }),
        ),
    ];

    for (tool, args) in bad_cases {
        let err = tool
            .call(&ctx, &args)
            .await
            .expect_err("must reject invalid deduction args");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{} must return INVALID_PARAMS for {args}, got: {err:?}",
            tool.name()
        );
    }
}

#[tokio::test]
async fn canon_facts_known_by_and_episodes_verify_real_temp_canon_store() {
    use crate::canon::commands::CanonCommandState;
    use crate::canon::commands_core::{
        canon_facts_known_by_impl, canon_ingest_episode_impl, canon_query_episodes_impl,
    };
    use crate::canon::store::CanonStore;
    use crate::canon::types::{CanonEdge, CanonEpisode, EdgeKind};

    struct TempCanonDir(PathBuf);
    impl Drop for TempCanonDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let dir = TempCanonDir(std::env::temp_dir().join(format!(
        "nb-mcp-canon-read-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    std::fs::create_dir_all(&dir.0).expect("create temp canon dir");
    let project_id = dir.0.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // Seed real CanonStore with POV-isolated edges + chapter episodes
    let store = CanonStore::open(&project_id).await.expect("open store");
    let make_edge = |id: &str, v: Option<i32>, inv: Option<i32>, povs: &[&str]| {
        let mut e = CanonEdge::new(
            id,
            "hero",
            "artifact",
            "knows_location",
            EdgeKind::WorldFact,
        );
        e.valid_at = v;
        e.invalid_at = inv;
        e.source_chapter = v;
        e.known_by = povs.iter().map(|s| s.to_string()).collect();
        e
    };
    store
        .upsert_edge(make_edge("e_alice_only", Some(1), None, &["alice"]))
        .await
        .expect("upsert alice edge");
    store
        .upsert_edge(make_edge("e_bob_only", Some(1), None, &["bob"]))
        .await
        .expect("upsert bob edge");
    store
        .upsert_edge(make_edge(
            "e_shared_capped",
            Some(1),
            Some(5),
            &["alice", "bob"],
        ))
        .await
        .expect("upsert shared capped edge");
    drop(store);

    for (ep_id, chapter, digest) in [
        ("ep_ch3_1", 3, "digest-3-1"),
        ("ep_ch3_2", 3, "digest-3-2"),
        ("ep_ch3_3", 3, "digest-3-3"),
        ("ep_ch4_1", 4, "digest-4-1"),
    ] {
        canon_ingest_episode_impl(
            &state,
            project_id.clone(),
            CanonEpisode::new(ep_id, chapter, "alice", digest),
        )
        .await
        .expect("ingest episode");
    }
    let rev_after_ingest = state.current_revision(&project_id);
    assert_eq!(rev_after_ingest, 4);

    // 1) POV alice @ chapter 4: sees e_alice_only + e_shared_capped, strictly excludes e_bob_only
    let p1 = parse_canon_facts_known_by_args(&json!({
        "pov": "alice",
        "atChapter": 4
    }))
    .expect("parse pov ch4");
    let r1 = canon_facts_known_by_impl(
        &state,
        project_id.clone(),
        p1.pov,
        p1.at_chapter,
        p1.include_invalidated,
        p1.offset,
        p1.limit,
    )
    .await
    .expect("facts known by alice ch4");
    let r1_ids: Vec<&str> = r1.edges.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(r1.total, 2);
    assert!(r1_ids.contains(&"e_alice_only"));
    assert!(r1_ids.contains(&"e_shared_capped"));
    assert!(!r1_ids.contains(&"e_bob_only"), "严禁泄露非 alice 已知事实");
    assert_eq!(r1.max_revision, rev_after_ingest, "纯读不得自增 revision");

    // 2) POV alice @ chapter 6 without invalidated: only e_alice_only survives
    let p2 = parse_canon_facts_known_by_args(&json!({
        "pov": "alice",
        "atChapter": 6,
        "includeInvalidated": false
    }))
    .expect("parse pov ch6 active");
    let r2 = canon_facts_known_by_impl(
        &state,
        project_id.clone(),
        p2.pov,
        p2.at_chapter,
        p2.include_invalidated,
        p2.offset,
        p2.limit,
    )
    .await
    .expect("facts known by alice ch6");
    assert_eq!(r2.total, 1);
    assert_eq!(r2.edges.len(), 1);
    assert_eq!(r2.edges[0].id, "e_alice_only");

    // 3) POV alice pagination + includeInvalidated=true still isolates bob's exclusive fact
    let p3 = parse_canon_facts_known_by_args(&json!({
        "pov": "alice",
        "includeInvalidated": true,
        "offset": 0,
        "limit": 1
    }))
    .expect("parse pov paged");
    let r3 = canon_facts_known_by_impl(
        &state,
        project_id.clone(),
        p3.pov,
        p3.at_chapter,
        p3.include_invalidated,
        p3.offset,
        p3.limit,
    )
    .await
    .expect("facts known by alice paged");
    assert_eq!(r3.total, 2);
    assert_eq!(r3.edges.len(), 1);
    assert_ne!(r3.edges[0].id, "e_bob_only");

    // 4) Unrelated POV carol sees zero facts
    let r_carol = canon_facts_known_by_impl(
        &state,
        project_id.clone(),
        "carol".to_string(),
        None,
        Some(true),
        None,
        Some(50),
    )
    .await
    .expect("carol empty");
    assert_eq!(r_carol.total, 0);
    assert!(r_carol.edges.is_empty());

    // 5) canon.episodes pagination for chapter 3 (total=3, page1=2, page2=1) and chapter 4 (total=1)
    let ep_p1 = parse_canon_episodes_args(&json!({
        "chapterNumber": 3,
        "offset": 0,
        "limit": 2
    }))
    .expect("parse episodes ch3 p1");
    let ep_r1 = canon_query_episodes_impl(
        &state,
        project_id.clone(),
        ep_p1.chapter_number,
        ep_p1.offset,
        ep_p1.limit,
    )
    .await
    .expect("query episodes ch3 p1");
    assert_eq!(ep_r1.total, 3);
    assert_eq!(ep_r1.episodes.len(), 2);
    assert!(ep_r1.episodes.iter().all(|ep| ep.chapter_number == 3));
    assert_eq!(ep_r1.max_revision, rev_after_ingest);

    let ep_p2 = parse_canon_episodes_args(&json!({
        "chapterNumber": 3,
        "offset": 2,
        "limit": 2
    }))
    .expect("parse episodes ch3 p2");
    let ep_r2 = canon_query_episodes_impl(
        &state,
        project_id.clone(),
        ep_p2.chapter_number,
        ep_p2.offset,
        ep_p2.limit,
    )
    .await
    .expect("query episodes ch3 p2");
    assert_eq!(ep_r2.total, 3);
    assert_eq!(ep_r2.episodes.len(), 1);
    assert_eq!(ep_r2.episodes[0].chapter_number, 3);

    let ep_ch4 =
        parse_canon_episodes_args(&json!({ "chapterNumber": 4 })).expect("parse episodes ch4");
    let ep_r4 = canon_query_episodes_impl(
        &state,
        project_id.clone(),
        ep_ch4.chapter_number,
        ep_ch4.offset,
        ep_ch4.limit,
    )
    .await
    .expect("query episodes ch4");
    assert_eq!(ep_r4.total, 1);
    assert_eq!(ep_r4.episodes.len(), 1);
    assert_eq!(ep_r4.episodes[0].id, "ep_ch4_1");

    // Verify JSON serialization succeeds cleanly for both responses
    let facts_json = serde_json::to_value(&r1).expect("serialize facts response");
    assert_eq!(facts_json["total"], json!(2));
    let ep_json = serde_json::to_value(&ep_r1).expect("serialize episodes response");
    assert_eq!(ep_json["total"], json!(3));
}

#[tokio::test]
async fn tool_context_project_path_binds_unbound_session_accepts_path_variants_and_rejects_drift() {
    let sessions = Arc::new(crate::mcp_server::session::SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        None,
    );

    #[cfg(windows)]
    let (one, two, variant) = (
        r"C:\Work\NovelOne",
        r"C:\Work\NovelTwo",
        r"\\?\c:/work/novelone/",
    );
    #[cfg(not(windows))]
    let (one, two, variant) = ("/work/NovelOne", "/work/NovelTwo", "/work/NovelOne/");

    // 1. 首次调用在会话未绑定时自动初始化绑定（generation 0 -> 1）
    let p1 = ctx
        .project_path_with(|| async { Ok(json!({ "projectPath": one })) })
        .await
        .expect("unbound session should bind to active project");
    assert_eq!(p1, one);
    assert_eq!(sessions.bound_project_of(&sid).as_deref(), Some(one));
    assert_eq!(sessions.project_generation_of(&sid), Some(1));

    // 2. 同一项目的等价路径写法（正反斜杠、末尾斜杠、Windows 大小写及 \\?\ 前缀）不得误判漂移
    let p2 = ctx
        .project_path_with(|| async move { Ok(json!({ "projectPath": variant })) })
        .await
        .expect("normalized path variants must be accepted");
    assert_eq!(p2, variant);
    assert_eq!(sessions.project_generation_of(&sid), Some(1));

    // 3. 当活动项目切换到另一本小说时，既有会话必须阻断跨会话漂移
    let err_drift = ctx
        .project_path_with(|| async { Ok(json!({ "projectPath": two })) })
        .await
        .expect_err("cross-session drift must fail closed");
    assert_eq!(
        err_drift.code,
        crate::mcp_server::protocol::PERMISSION_DENIED
    );
    assert!(err_drift.message.contains("SESSION_PROJECT_MISMATCH"));
    assert!(err_drift.message.contains("project.switch"));

    // 4. `bridge_query` 前置守卫也必须拦下对已绑定会话的项目级桥查询
    let err_bridge_guard = ctx
        .ensure_bound_session_not_drifted_with(|| async { Ok(json!({ "projectPath": two })) })
        .await
        .expect_err("bound session drift guard must block switched UI project");
    assert_eq!(
        err_bridge_guard.code,
        crate::mcp_server::protocol::PERMISSION_DENIED
    );
}
