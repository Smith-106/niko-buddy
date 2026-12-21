// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::state_bridge::BridgeOutcome;

type RecordedOps = Arc<Mutex<Vec<(String, Value)>>>;

fn recording_ops_ctx() -> (ToolContext, RecordedOps) {
    let calls: RecordedOps = Arc::new(Mutex::new(Vec::new()));
    let calls_ref = Arc::clone(&calls);
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
        let op = payload
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let params = payload.get("params").cloned().unwrap_or(Value::Null);
        calls_ref.lock().unwrap().push((op, params));
        bridge.resolve(
            id,
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "ok": true })),
                error: None,
            },
        );
        Ok(())
    }));
    (ctx, calls)
}

#[test]
fn w3c7_validate_safe_project_rel_path_cases() {
    assert_eq!(
        validate_safe_project_rel_path("./exports/book.md", "ops.export_book", "exportPath")
            .unwrap(),
        "exports/book.md"
    );
    assert_eq!(
        validate_safe_project_rel_path(r"exports\sub\book.txt", "ops.export_book", "exportPath")
            .unwrap(),
        "exports/sub/book.txt"
    );

    for bad in [
        "",
        "   ",
        "exports/a\nb.md",
        "/etc/passwd",
        "exports/",
        "C:/book.md",
        "exports/../secret.md",
        "exports/./book.md",
        "exports//book.md",
        "./",
    ] {
        let err = validate_safe_project_rel_path(bad, "ops.export_book", "exportPath")
            .expect_err(&format!("expected error for {bad:?}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad:?}");
    }
}

#[tokio::test]
async fn w3c7_steward_ops_nav_tools_metadata_and_validation() {
    let (ctx, calls) = recording_ops_ctx();

    let read_tools: [(&dyn McpTool, &str); 5] = [
        (&OpsWorkbenchOverviewTool, "ops.workbench_overview"),
        (&OpsStatusDashboardTool, "ops.status_dashboard"),
        (&OpsExportReadinessTool, "ops.export_readiness"),
        (&OpsDiagnosticsTool, "ops.diagnostics"),
        (&OpsListBackupsTool, "ops.list_backups"),
    ];
    for (tool, expected_name) in read_tools {
        assert_eq!(tool.name(), expected_name);
        assert!(!tool.description().is_empty());
        assert_eq!(tool.required_scope(), SessionScope::Read);
        assert_eq!(tool.input_schema()["type"], "object");
        assert!(tool.call(&ctx, &json!({})).await.is_ok());
        assert_eq!(
            tool.call(&ctx, &json!({ "extra": true }))
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS
        );
    }

    assert_eq!(OpsExportBookTool.name(), "ops.export_book");
    assert_eq!(OpsExportBookTool.required_scope(), SessionScope::Project);
    assert!(!OpsExportBookTool.description().is_empty());
    assert_eq!(OpsExportBookTool.input_schema()["type"], "object");
    assert!(OpsExportBookTool
        .call(
            &ctx,
            &json!({
                "format": "markdown",
                "mode": "range",
                "exportPath": "./exports/out.md",
                "startChapter": 1,
                "endChapter": 5,
                "includeDrafts": false,
                "title": "Demo",
                "author": "Author"
            })
        )
        .await
        .is_ok());
    assert!(OpsExportBookTool.call(&ctx, &json!({})).await.is_ok());
    for bad in [
        json!("bad"),
        json!({ "format": "pdf" }),
        json!({ "mode": "partial" }),
        json!({ "exportPath": "" }),
        json!({ "exportPath": "exports/a\nb.md" }),
        json!({ "exportPath": "exports/" }),
        json!({ "exportPath": "chapters/1.md" }),
        json!({ "exportPath": "exports/../escape.md" }),
        json!({ "startChapter": 0 }),
        json!({ "includeDrafts": "yes" }),
        json!({ "title": "" }),
        json!({ "author": 123 }),
    ] {
        assert_eq!(
            OpsExportBookTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(UiListViewsTool.name(), "ui.list_views");
    assert_eq!(UiListViewsTool.required_scope(), SessionScope::Read);
    assert!(!UiListViewsTool.description().is_empty());
    assert_eq!(UiListViewsTool.input_schema()["type"], "object");
    assert!(UiListViewsTool.call(&ctx, &json!({})).await.is_ok());
    assert!(UiListViewsTool
        .call(&ctx, &json!({ "domain": "ops" }))
        .await
        .is_ok());
    for bad in [json!(42), json!({ "domain": "unknown" })] {
        assert_eq!(
            UiListViewsTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(UiNavigateTool.name(), "ui.navigate");
    assert_eq!(UiNavigateTool.required_scope(), SessionScope::Project);
    assert!(!UiNavigateTool.description().is_empty());
    assert_eq!(UiNavigateTool.input_schema()["type"], "object");
    assert!(UiNavigateTool
        .call(&ctx, &json!({ "action": "open_view", "view": "ops" }))
        .await
        .is_ok());
    assert!(UiNavigateTool
        .call(
            &ctx,
            &json!({ "action": "open_file", "filePath": "./QM/chapters/ch01.md" })
        )
        .await
        .is_ok());
    for bad in [
        json!([]),
        json!({ "action": null }),
        json!({ "action": "delete_all" }),
        json!({ "action": "open_view" }),
        json!({ "action": "open_view", "view": "" }),
        json!({ "action": "open_view", "view": 9 }),
        json!({ "action": "open_file" }),
        json!({ "action": "open_file", "filePath": "" }),
        json!({ "action": "open_file", "filePath": "../secret.md" }),
    ] {
        assert_eq!(
            UiNavigateTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 11);
}
