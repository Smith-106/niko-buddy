use super::{append_test_write, TempProject};
use crate::mcp_server::protocol::SERVER_VERSION;
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::tools::app_settings::{value_hash, ExternalWriteAudit};
use crate::mcp_server::tools::direct_write::{open_audit_log, sync_audit_line, DirectWriteAudit};
use crate::mcp_server::tools::*;
use serde_json::json;

#[test]
fn registry_contains_expected_tools() {
    let r = build_registry();
    assert_eq!(r.len(), 54);
    assert_eq!(
        r.names(),
        vec![
            "app.info",
            "tools.describe",
            "tools.invoke",
            "settings.manage",
            "mcp.admin",
            "project.state",
            "project.manage",
            "ui.navigate",
            "workflow.next",
            "workflow.prepare_chapter_bundle",
            "workflow.settle_arc",
            "chapter.read",
            "chapter.write",
            "chapter.commit_bundle",
            "draft.read",
            "draft.patch",
            "draft.rollback_if_regressed",
            "draft.record_review",
            "draft.archive",
            "draft.accept",
            "context.prepare_write",
            "rules.get",
            "rules.upsert",
            "review.update_anti_ai_rule",
            "gate.check",
            "review.audit_bundle",
            "review.analyze",
            "audit.read",
            "audit.resolve",
            "editorial.list_annotations",
            "editorial.compile_patch_plan",
            "canon.query",
            "canon.write",
            "snapshot.stage_candidate",
            "snapshot.commit",
            "snapshot.maintenance",
            "outline.read",
            "outline.write",
            "planning.read",
            "planning.upsert",
            "world.read",
            "world.upsert",
            "character.read",
            "character.upsert",
            "knowledge.query",
            "web.fetch",
            "skills.read",
            "reference.query",
            "creative.book_analysis_read",
            "creative.book_analysis_write",
            "ops.read",
            "ops.lease",
            "ops.create_backup",
            "ops.export_book",
        ]
    );
}

#[test]
fn orchestration_tools_appear_in_tools_list_payload() {
    let r = build_registry();
    let payload = r.list();
    let names: Vec<&str> = payload["tools"]
        .as_array()
        .expect("tools 必须是数组")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for name in [
        "outline.write",
        "character.upsert",
        "planning.upsert",
        "world.upsert",
        "ops.export_book",
    ] {
        assert!(
            names.contains(&name),
            "tools/list 的 JSON 结果里没有 {name}；说明 build_registry() 漏注册",
        );
    }
    assert_eq!(names.len(), r.len(), "list() 与 registry 长度不一致");
}

#[test]
fn no_registered_tool_requires_auto_scope() {
    // satisfies(Auto) 自反是偏序语义：被要求时自己当然满足自己。
    // 真正要守的是「没有任何工具把 Auto 当 required」——只有这条能让组合档
    // 变成「被要求方」，从而出现语义歧义。
    let r = build_registry();
    let offenders: Vec<&'static str> = r
        .names()
        .into_iter()
        .filter(|n| r.required_scope(n) == Some(crate::mcp_server::session::SessionScope::Auto))
        .collect();
    assert!(
        offenders.is_empty(),
        "这些工具要求了 auto 档；auto 只能作被满足方：{offenders:?}"
    );
}

#[test]
fn every_tool_declares_object_schema() {
    // 客户端按 schema 生成参数；非 object 会让 MCP 客户端拒绝调用。
    let r = build_registry();
    let list = r.list();
    for tool in list["tools"].as_array().expect("array") {
        assert_eq!(
            tool["inputSchema"]["type"], "object",
            "tool {} schema must be object",
            tool["name"]
        );
        assert!(
            tool["description"]
                .as_str()
                .map(|d| !d.trim().is_empty())
                .unwrap_or(false),
            "tool {} must have a description",
            tool["name"]
        );
    }
}

// ── app.status / chapter.write 元数据 ───────────────────────────

#[tokio::test]
async fn app_status_defaults_to_read_only() {
    // 默认上下文（无调用方）就是最小权限：readOnly=true、scope=read、profile=full-legacy，
    // 且 version / mode / listen 三个既有字段的名称与结构都不变。
    let ctx = ToolContext::for_test();
    let out = AppStatusTool
        .call(&ctx, &json!({}))
        .await
        .expect("app.status 不依赖 AppHandle，必须成功");
    assert_eq!(out["readOnly"], json!(true), "{out}");
    assert_eq!(out["scope"], json!("read"), "{out}");
    assert_eq!(out["profile"], json!("full-legacy"), "{out}");
    assert_eq!(out["version"], json!(SERVER_VERSION), "{out}");
    assert_eq!(out["listen"], json!("127.0.0.1:0"), "{out}");
    assert!(out["mode"].is_string(), "mode 必须保留: {out}");

    let sub_ctx = ctx.for_caller_with_profile(SessionScope::Project, ToolProfile::WriterSub);
    let sub_out = AppStatusTool.call(&sub_ctx, &json!({})).await.expect("ok");
    assert_eq!(sub_out["scope"], json!("project"));
    assert_eq!(sub_out["profile"], json!("writer-sub"));
    assert_eq!(ctx.caller_profile, ToolProfile::FullLegacy);
}

#[tokio::test]
async fn app_status_read_only_tracks_the_request_scope() {
    use crate::mcp_server::session::SessionScope;
    let shared = ToolContext::for_test();
    for (caller, read_only) in [
        (SessionScope::Read, true),
        (SessionScope::Settings, false),
        (SessionScope::Project, false),
        (SessionScope::Auto, false),
        (SessionScope::Full, false),
    ] {
        let out = AppStatusTool
            .call(&shared.for_caller(caller), &json!({}))
            .await
            .expect("ok");
        assert_eq!(out["readOnly"], json!(read_only), "{caller:?}: {out}");
        assert_eq!(
            out["scope"],
            json!(caller.as_str()),
            "{caller:?} 的 scope 字符串不对: {out}"
        );
    }
    // 请求局部副本不得污染共享上下文：派生之后共享句柄仍是 Read，
    // 随后一次「没有调用方」的调用仍必须回到只读。
    assert_eq!(shared.caller_scope, SessionScope::Read);
    let after = AppStatusTool.call(&shared, &json!({})).await.expect("ok");
    assert_eq!(after["readOnly"], json!(true), "共享上下文被污染: {after}");
    assert_eq!(after["scope"], json!("read"), "{after}");
}

#[test]
fn chapter_write_metadata_points_at_qm_drafts() {
    // 描述是客户端看到的唯一目录线索：写的是 .qm-drafts 就不能说 .novel/drafts。
    let r = build_registry();
    let payload = r.list();
    let tool = payload["tools"]
        .as_array()
        .expect("tools 必须是数组")
        .iter()
        .find(|t| t["name"].as_str() == Some("chapter.write"))
        .expect("chapter.write 必须在 tools/list 里");
    let desc = tool["description"].as_str().expect("description");
    assert!(
        desc.contains(".qm-drafts"),
        "草稿目录是 .qm-drafts，描述却没写出来: {desc}"
    );
    assert!(
        !desc.contains(".novel/drafts"),
        "描述里不得再出现 .novel/drafts: {desc}"
    );
    // 只改文档字符串：权限仍是 Project（本次不动任何权限语义）。
    assert_eq!(
        r.required_scope("chapter.write"),
        Some(crate::mcp_server::session::SessionScope::Project)
    );
}

#[test]
fn settings_get_requires_key_argument() {
    // 参数校验不依赖 AppHandle，因此可以在无 tauri 环境里直接断言错误码。
    let tool = SettingsGetTool;
    assert_eq!(tool.input_schema()["required"], json!(["key"]));
}

// ── 编排写工具权限检查 ─────────────────────────────────────────

#[test]
fn orchestration_tools_require_project_scope() {
    let r = build_registry();
    for name in [
        "outline.write",
        "character.upsert",
        "planning.upsert",
        "world.upsert",
        "ops.export_book",
    ] {
        assert_eq!(
            r.required_scope(name),
            Some(crate::mcp_server::session::SessionScope::Project),
            "{name} 必须要求 Project 档（auto 档也应能满足它）"
        );
        assert!(
            crate::mcp_server::session::SessionScope::Auto
                .satisfies(r.required_scope(name).expect("scope")),
            "{name} 必须在 auto 档下可调"
        );
        assert!(
            !crate::mcp_server::session::SessionScope::Read
                .satisfies(r.required_scope(name).expect("scope")),
            "{name} 不得在只读档下可调"
        );
    }
}

#[tokio::test]
async fn character_upsert_rejects_unknown_role_before_bridge() {
    // 校验在状态桥之前完成：坏参数不应该先去碰项目文件。
    let ctx = ToolContext::for_test();
    let err = CharacterUpsertTool
        .call(
            &ctx,
            &json!({ "name": "甲", "role": "villain", "desire": "x", "flaw": "y" }),
        )
        .await
        .expect_err("role 不是三档之一必须报参数错");
    assert_eq!(err.code, crate::mcp_server::protocol::INVALID_PARAMS);
}

#[test]
fn chapter_read_requires_chapter_argument() {
    let tool = ChapterReadTool;
    assert_eq!(tool.input_schema()["required"], json!(["chapter"]));
}

#[test]
fn only_settings_set_is_write_like_and_it_declares_write_scope() {
    // 名字像写 + 声明写权限 = 一致；名字像写但 scope 仍是 Read 才是最危险的组合。
    let r = build_registry();
    let write_like = crate::mcp_server::contains_write_like_tool(&r);
    let privileged = r.privileged_tools();
    for name in &write_like {
        assert!(privileged.contains(name), "{name} 名字像写却没声明权限");
    }
    assert_eq!(
        privileged,
        vec![
            "settings.manage",
            "mcp.admin",
            "project.manage",
            "ui.navigate",
            "workflow.settle_arc",
            "chapter.write",
            "chapter.commit_bundle",
            "draft.patch",
            "draft.rollback_if_regressed",
            "draft.record_review",
            "draft.archive",
            "draft.accept",
            "rules.upsert",
            "review.update_anti_ai_rule",
            "audit.resolve",
            "editorial.compile_patch_plan",
            "canon.write",
            "snapshot.stage_candidate",
            "snapshot.commit",
            "snapshot.maintenance",
            "outline.write",
            "planning.upsert",
            "world.upsert",
            "character.upsert",
            "creative.book_analysis_write",
            "ops.lease",
            "ops.create_backup",
            "ops.export_book",
        ]
    );
    assert_eq!(
        r.required_scope("mcp.admin"),
        Some(crate::mcp_server::session::SessionScope::Settings)
    );
    assert_eq!(
        r.required_scope("settings.manage"),
        Some(crate::mcp_server::session::SessionScope::Settings)
    );
    assert_eq!(
        r.required_scope("app.info"),
        Some(crate::mcp_server::session::SessionScope::Read)
    );
    assert_eq!(r.required_scope("no.such.tool"), None);
}

#[test]
fn settings_audit_reports_a_write_failure() {
    let project = TempProject::new("settings-audit-failure");
    let (file, path) = open_audit_log(&project.0).expect("audit open");
    drop(file);
    let mut read_only = std::fs::File::open(&path).expect("audit readable");
    let record = ExternalWriteAudit {
        ts: "2026-01-01T00:00:00Z".into(),
        source: "external_agent",
        tool: "settings.set",
        key: "theme",
        before_hash: value_hash(&json!("before")),
        after_hash: value_hash(&json!("after")),
    };
    assert!(sync_audit_line(&mut read_only, &record).is_err());
    assert_eq!(std::fs::metadata(path).unwrap().len(), 0);
}

#[test]
fn audit_log_creates_dir_and_appends_one_line_per_write() {
    let project = TempProject::new("audit");
    append_test_write(&project, "/p/canon/a.md", Some("snap_1"));
    append_test_write(&project, "/p/canon/b.md", None);
    let audit = project
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let text = std::fs::read_to_string(&audit).expect("audit readable");
    assert_eq!(text.lines().count(), 2, "每次写入一行，append-only");
    assert!(text.contains("\"snapshot_ref\":\"snap_1\""));
    assert!(
        text.contains("\"snapshot_ref\":null"),
        "无快照要显式写 null"
    );
}

#[test]
fn direct_write_audit_serializes_all_required_fields() {
    // 验收要求：审计条目必须含 before_hash / after_hash / snapshot_ref。
    let record = DirectWriteAudit {
        ts: "t".to_string(),
        source: "external_agent",
        tool: "draft.accept",
        kind: "formal_commit",
        path: "/p/canon/a.md",
        before_hash: "b".to_string(),
        after_hash: "a".to_string(),
        snapshot_ref: Some("snap_x".to_string()),
    };
    let json = serde_json::to_value(&record).expect("serialize");
    for field in [
        "ts",
        "source",
        "tool",
        "kind",
        "path",
        "before_hash",
        "after_hash",
        "snapshot_ref",
    ] {
        assert!(json.get(field).is_some(), "审计缺字段 {field}: {json}");
    }
    assert_eq!(json["source"], "external_agent");
    assert_eq!(json["kind"], "formal_commit");
}

#[test]
fn settings_set_requires_key_and_value_in_schema() {
    let tool = SettingsSetTool;
    assert_eq!(tool.input_schema()["required"], json!(["key", "value"]));
}

#[test]
fn value_hash_is_stable_and_distinguishes_types() {
    assert_eq!(value_hash(&json!("1")), value_hash(&json!("1")));
    assert_ne!(value_hash(&json!("1")), value_hash(&json!(1)));
    assert_ne!(value_hash(&json!(null)), value_hash(&json!(false)));
}

#[test]
fn aud_a10_cached_tool_names_matches_build_registry_and_reuses_slice() {
    let first = crate::mcp_server::tools::cached_tool_names();
    let second = crate::mcp_server::tools::cached_tool_names();
    assert_eq!(first.as_ptr(), second.as_ptr());
    assert_eq!(first, build_registry().names().as_slice());
    assert_eq!(first.len(), 54);
}
