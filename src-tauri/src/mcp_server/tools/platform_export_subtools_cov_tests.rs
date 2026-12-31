// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS, PERMISSION_DENIED};
use crate::mcp_server::state_bridge::BridgeOutcome;
use crate::mcp_server::tools::build_registry;

fn make_temp_project(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-platform-export-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(dir.join("wiki").join("chapters")).expect("mkdir chapters");
    dir
}

struct DirCleanup(PathBuf);

impl Drop for DirCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn ctx_with_project_path(root: &Path) -> ToolContext {
    let root_str = root.to_string_lossy().to_string();
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
        let op = payload.get("op").and_then(Value::as_str).unwrap_or("");
        let value = if op == "project" {
            json!({ "projectPath": root_str })
        } else {
            json!({ "ok": true, "op": op, "params": payload.get("params") })
        };
        bridge.resolve(
            id,
            BridgeOutcome {
                ok: true,
                value: Some(value),
                error: None,
            },
        );
        Ok(())
    }));
    ctx
}

#[tokio::test]
async fn registry_freezes_54_28_and_ops_export_book_keeps_backward_compat_and_strict_schema() {
    let reg = build_registry();
    assert_eq!(reg.len(), 54);
    assert_eq!(reg.privileged_tools().len(), 28);

    let tool = reg
        .resolve_tool("ops.export_book")
        .expect("ops.export_book");
    let schema = tool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));
    assert!(schema.get("required").is_none());

    let root = make_temp_project("compat");
    let ctx = ctx_with_project_path(&root);

    // 无 action 调用默认走 export_book 向下兼容
    let res = tool
        .call(
            &ctx,
            &json!({ "format": "markdown", "mode": "all", "exportPath": "exports/book.md" }),
        )
        .await
        .expect("legacy ops.export_book call without action must succeed");
    assert_eq!(res["params"]["action"], json!("export_book"));
    assert_eq!(res["params"]["format"], json!("markdown"));

    // 非法 exportPath 仍被严格拦截
    let err = tool
        .call(&ctx, &json!({ "exportPath": "../escape.md" }))
        .await
        .expect_err("path traversal must fail");
    assert_eq!(err.code, INVALID_PARAMS);

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn ops_read_export_platform_preflight_detects_gaps_artifacts_and_runway() {
    let root = make_temp_project("preflight");
    std::fs::write(
        root.join("wiki/chapters/ch01.md"),
        "---\nchapter_number: 1\nchapter_status: final\n---\n<!-- /beat 钩子 -->\n林渊手持**青霜剑**走入[[青云宗]]。\n",
    )
    .unwrap();
    std::fs::write(
        root.join("wiki/chapters/ch03.md"),
        "---\nchapter_number: 3\nchapter_status: final\n---\n第三章正文。\n",
    )
    .unwrap();
    std::fs::write(
        root.join("wiki/chapters/ch04.md"),
        "---\nchapter_number: 4\nchapter_status: draft\n---\n草稿不计入正式章。\n",
    )
    .unwrap();

    let reg = build_registry();
    let ops_read = reg.resolve_tool("ops.read").expect("ops.read");
    let ctx = ctx_with_project_path(&root);

    let out = ops_read
        .call(
            &ctx,
            &json!({
                "action": "export_platform_preflight",
                "platform": "zongheng",
                "dailyReleaseChapters": 2,
                "warningThresholdDays": 7
            }),
        )
        .await
        .expect("preflight must succeed");

    assert_eq!(out["platform"], json!("zongheng"));
    assert_eq!(out["readOnly"], json!(true));
    assert_eq!(out["ready"], json!(false));
    assert_eq!(out["chapters"]["finalCount"], json!(2));
    assert_eq!(out["chapters"]["draftCount"], json!(1));
    assert_eq!(out["numberingAudit"]["missingChapters"], json!([2]));
    assert!(out["artifacts"]["htmlComments"].as_u64().unwrap() >= 1);
    assert!(out["artifacts"]["wikilinks"].as_u64().unwrap() >= 1);
    assert_eq!(out["bufferRunway"]["level"], json!("critical"));

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn batch_replace_requires_preview_enforces_gate_and_caps_200_files() {
    let root = make_temp_project("replace");
    let rel = "wiki/chapters/ch01.md".to_string();
    std::fs::write(root.join(&rel), "林舟拔出长剑，林舟转身离去。\n").unwrap();

    let reg = build_registry();
    let tool = reg
        .resolve_tool("ops.export_book")
        .expect("ops.export_book");
    let ctx = ctx_with_project_path(&root);

    // 1. 未经 preview 伪造 token -> INVALID_PARAMS 且原文件零改动
    let forged_err = tool
        .call(
            &ctx,
            &json!({
                "action": "batch_replace_apply",
                "files": [rel],
                "find": "林舟",
                "replace": "陆沉",
                "confirmToken": "brp_00000000000000000000000000000000"
            }),
        )
        .await
        .expect_err("forged token must fail");
    assert_eq!(forged_err.code, INVALID_PARAMS);
    assert_eq!(
        std::fs::read_to_string(root.join(&rel)).unwrap(),
        "林舟拔出长剑，林舟转身离去。\n"
    );

    // 2. 超 200 文件上限直接拒绝
    let over_limit: Vec<String> = (0..=MAX_FILES_PER_BATCH)
        .map(|i| format!("wiki/chapters/c{i}.md"))
        .collect();
    let cap_err = tool
        .call(
            &ctx,
            &json!({
                "action": "batch_replace_preview",
                "files": over_limit,
                "find": "林舟",
                "replace": "陆沉"
            }),
        )
        .await
        .expect_err("over 200 files must fail");
    assert_eq!(cap_err.code, INVALID_PARAMS);

    // 3. 合法 preview 签发 confirmToken 且零写盘
    let preview = tool
        .call(
            &ctx,
            &json!({
                "action": "batch_replace_preview",
                "files": [rel],
                "find": "林舟",
                "replace": "陆沉"
            }),
        )
        .await
        .expect("preview must succeed");
    assert_eq!(preview["dryRun"], json!(true));
    assert_eq!(preview["totalReplacements"], json!(2));
    let token = preview["confirmToken"].as_str().expect("token").to_string();

    // 4. AgentGate 拒绝 -> PERMISSION_DENIED 且整批零副作用
    let deny_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> {
        Err(BatchReplaceError::GateRejected("denied by policy".into()))
    };
    let rule = ReplaceRule {
        find: "林舟".to_string(),
        replace: "陆沉".to_string(),
        case_sensitive: false,
    };
    let gate_err = execute_batch_replace_apply_with_gate(
        &root,
        std::slice::from_ref(&rel),
        &rule,
        &token,
        Some(&deny_gate),
    )
    .expect_err("gate rejection must block apply");
    assert_eq!(gate_err.code, PERMISSION_DENIED);
    assert_eq!(
        std::fs::read_to_string(root.join(&rel)).unwrap(),
        "林舟拔出长剑，林舟转身离去。\n"
    );

    // 5. 原子一次性令牌在步骤 4 尝试后即被消费，重新 preview 后放行提交，且二次重放被拒绝
    let preview2 = tool
        .call(
            &ctx,
            &json!({
                "action": "batch_replace_preview",
                "files": [rel],
                "find": "林舟",
                "replace": "陆沉"
            }),
        )
        .await
        .expect("second preview must succeed");
    let token2 = preview2["confirmToken"]
        .as_str()
        .expect("token2")
        .to_string();
    let allow_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let report = execute_batch_replace_apply_with_gate(
        &root,
        std::slice::from_ref(&rel),
        &rule,
        &token2,
        Some(&allow_gate),
    )
    .expect("apply must succeed when gate allows");
    assert_eq!(report.total_replacements, 2);
    assert!(!report.backup_root.is_empty());
    assert_eq!(
        std::fs::read_to_string(root.join(&rel)).unwrap(),
        "陆沉拔出长剑，陆沉转身离去。\n"
    );

    let replay_err = execute_batch_replace_apply_with_gate(
        &root,
        std::slice::from_ref(&rel),
        &rule,
        &token2,
        Some(&allow_gate),
    )
    .expect_err("reused token must be rejected");
    assert_eq!(replay_err.code, INVALID_PARAMS);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn batch_replace_apply_rejects_concurrent_and_second_replay_of_same_token() {
    let root = make_temp_project("concurrent-replay");
    let rel = "wiki/chapters/ch01.md".to_string();
    std::fs::write(root.join(&rel), "甲甲\n").unwrap();

    let rule = ReplaceRule {
        find: "甲".to_string(),
        replace: "乙甲".to_string(),
        case_sensitive: false,
    };
    let preview = execute_batch_replace_preview(&root, std::slice::from_ref(&rel), &rule)
        .expect("preview must succeed");
    let token = preview["confirmToken"].as_str().expect("token").to_string();

    let barrier = Arc::new(std::sync::Barrier::new(2));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let b = Arc::clone(&barrier);
        let root_c = root.clone();
        let rel_c = rel.clone();
        let rule_c = rule.clone();
        let token_c = token.clone();
        handles.push(std::thread::spawn(move || {
            b.wait();
            let allow_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
            execute_batch_replace_apply_with_gate(
                &root_c,
                std::slice::from_ref(&rel_c),
                &rule_c,
                &token_c,
                Some(&allow_gate),
            )
        }));
    }

    let mut ok_count = 0usize;
    let mut invalid_params_count = 0usize;
    for handle in handles {
        match handle.join().expect("thread join") {
            Ok(_) => ok_count += 1,
            Err(err) => {
                assert_eq!(err.code, INVALID_PARAMS);
                invalid_params_count += 1;
            }
        }
    }
    assert_eq!(
        ok_count, 1,
        "exactly one concurrent apply may consume confirmToken"
    );
    assert_eq!(
        invalid_params_count, 1,
        "concurrent replay must fail with INVALID_PARAMS"
    );
    // 若发生并发双执行，正文会变成 "乙乙甲乙乙甲\n"；单次执行必须精确为 "乙甲乙甲\n"
    assert_eq!(
        std::fs::read_to_string(root.join(&rel)).unwrap(),
        "乙甲乙甲\n"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn batch_replace_apply_fail_closed_when_disk_changes_after_preview() {
    let root = make_temp_project("sha-drift");
    let rel1 = "wiki/chapters/ch01.md".to_string();
    let rel2 = "wiki/chapters/ch02.md".to_string();
    std::fs::write(root.join(&rel1), "旧剑出鞘。\n").unwrap();
    std::fs::write(root.join(&rel2), "旧剑归鞘。\n").unwrap();

    let files = vec![rel1.clone(), rel2.clone()];
    let rule = ReplaceRule {
        find: "旧剑".to_string(),
        replace: "青霜剑".to_string(),
        case_sensitive: false,
    };
    let preview =
        execute_batch_replace_preview(&root, &files, &rule).expect("preview must succeed");
    let token = preview["confirmToken"].as_str().expect("token").to_string();

    // preview 后外部篡改 ch01 正文
    std::fs::write(root.join(&rel1), "旧剑出鞘（已被外部修改）。\n").unwrap();

    let allow_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let err =
        execute_batch_replace_apply_with_gate(&root, &files, &rule, &token, Some(&allow_gate))
            .expect_err("drifted file hash must fail-closed");
    assert_eq!(err.code, INVALID_PARAMS);
    assert!(
        err.message.contains("batch_replace_preview"),
        "msg={}",
        err.message
    );

    // 零部分落盘：ch01 与 ch02 均保持原样，且未创建 batch-replace 备份目录
    assert_eq!(
        std::fs::read_to_string(root.join(&rel1)).unwrap(),
        "旧剑出鞘（已被外部修改）。\n"
    );
    assert_eq!(
        std::fs::read_to_string(root.join(&rel2)).unwrap(),
        "旧剑归鞘。\n"
    );
    assert!(!root.join(".novel/drafts/batch-replace").exists());

    let _ = std::fs::remove_dir_all(&root);
}

// ── 新增覆盖率补测 ────────────────────────────────────────────────────────────

#[test]
fn normalize_root_key_and_validate_rel_target_path_edge_cases() {
    let root = make_temp_project("norm-path");
    let _cleanup = DirCleanup(root.clone());

    let key_existing = normalize_root_key(&root);
    assert!(!key_existing.contains('\\'));
    let key_missing = normalize_root_key(&root.join("nonexistent-sub"));
    assert!(key_missing.ends_with("/nonexistent-sub"));

    // 正常相对路径：反斜杠与 ./ 规范化
    assert_eq!(
        validate_rel_target_path("./wiki\\chapters\\ch01.md", "t").unwrap(),
        "wiki/chapters/ch01.md"
    );
    assert_eq!(
        validate_rel_target_path("  wiki/chapters/ch02.md  ", "t").unwrap(),
        "wiki/chapters/ch02.md"
    );

    // 非法路径全量拦截
    for bad in [
        "",
        "./",
        "/etc/passwd",
        "wiki/chapters/",
        "C:/book/ch01.md",
        "wiki//ch01.md",
        "wiki/./ch01.md",
        "wiki/../secret.md",
        "wiki/a\nb.md",
    ] {
        let err = validate_rel_target_path(bad, "ops.batch_replace_preview").unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "expected reject for {bad:?}");
    }
    let too_long = format!("wiki/{}.md", "a".repeat(MAX_REL_PATH_CHARS));
    assert_eq!(
        validate_rel_target_path(&too_long, "t").unwrap_err().code,
        INVALID_PARAMS
    );
}

#[test]
fn parse_replace_inputs_covers_all_validation_errors_and_empty_replace() {
    let tool = "ops.batch_replace_preview";

    // 允许空字符串 replace（用于批量删除术语）及 caseSensitive=true
    let (files, rule) = parse_replace_inputs(
        &json!({
            "files": ["wiki/chapters/ch01.md"],
            "find": "冗余词",
            "replace": "",
            "caseSensitive": true
        }),
        tool,
    )
    .expect("empty replace must be allowed");
    assert_eq!(files, vec!["wiki/chapters/ch01.md".to_string()]);
    assert_eq!(rule.find, "冗余词");
    assert_eq!(rule.replace, "");
    assert!(rule.case_sensitive);

    // 全部非法入参分支
    let bad_cases = [
        json!({ "find": "a", "replace": "b" }),
        json!({ "files": "not-array", "find": "a", "replace": "b" }),
        json!({ "files": [], "find": "a", "replace": "b" }),
        json!({ "files": [123], "find": "a", "replace": "b" }),
        json!({ "files": ["wiki/a.md"], "replace": "b" }),
        json!({ "files": ["wiki/a.md"], "find": "", "replace": "b" }),
        json!({ "files": ["wiki/a.md"], "find": "a\0b", "replace": "b" }),
        json!({
            "files": ["wiki/a.md"],
            "find": "x".repeat(MAX_REPLACE_TERM_CHARS + 1),
            "replace": "b"
        }),
        json!({ "files": ["wiki/a.md"], "find": "a" }),
        json!({ "files": ["wiki/a.md"], "find": "a", "replace": "b\0c" }),
        json!({
            "files": ["wiki/a.md"],
            "find": "a",
            "replace": "y".repeat(MAX_REPLACE_TERM_CHARS + 1)
        }),
        json!({
            "files": ["wiki/a.md"],
            "find": "a",
            "replace": "b",
            "caseSensitive": "true"
        }),
    ];
    for case in bad_cases {
        let err = parse_replace_inputs(&case, tool).unwrap_err();
        assert_eq!(
            err.code, INVALID_PARAMS,
            "expected INVALID_PARAMS for {case}"
        );
    }
}

#[test]
fn map_batch_replace_error_maps_all_six_variants_to_expected_codes() {
    assert_eq!(
        map_batch_replace_error(BatchReplaceError::InvalidRule("r".into())).code,
        INVALID_PARAMS
    );
    assert_eq!(
        map_batch_replace_error(BatchReplaceError::InvalidTarget("t".into())).code,
        INVALID_PARAMS
    );
    let too_many = map_batch_replace_error(BatchReplaceError::TooManyFiles(205));
    assert_eq!(too_many.code, INVALID_PARAMS);
    assert!(too_many.message.contains("BATCH_REPLACE_TOO_MANY_FILES"));
    assert_eq!(
        map_batch_replace_error(BatchReplaceError::GateRejected("g".into())).code,
        PERMISSION_DENIED
    );
    assert_eq!(
        map_batch_replace_error(BatchReplaceError::Io("io".into())).code,
        INTERNAL_ERROR
    );
    assert_eq!(
        map_batch_replace_error(BatchReplaceError::RolledBack("rb".into())).code,
        INTERNAL_ERROR
    );
}

#[test]
fn preview_token_rejects_root_files_and_rule_mismatches() {
    let root_a = make_temp_project("tok-a");
    let root_b = make_temp_project("tok-b");
    let _ca = DirCleanup(root_a.clone());
    let _cb = DirCleanup(root_b.clone());

    let rel = "wiki/chapters/ch01.md".to_string();
    std::fs::write(root_a.join(&rel), "旧名出现。\n").unwrap();
    let rule = ReplaceRule {
        find: "旧名".to_string(),
        replace: "新名".to_string(),
        case_sensitive: false,
    };
    let preview = execute_batch_replace_preview(&root_a, std::slice::from_ref(&rel), &rule)
        .expect("preview ok");
    let token = preview["confirmToken"].as_str().unwrap().to_string();

    // 1. 项目根不匹配 -> INVALID_PARAMS 且令牌不消费
    let root_err =
        take_and_validate_preview_token(&token, &root_b, std::slice::from_ref(&rel), &rule)
            .unwrap_err();
    assert_eq!(root_err.code, INVALID_PARAMS);
    assert!(root_err.message.contains("不匹配"));

    // 2. 文件清单不匹配 -> INVALID_PARAMS
    let other_files = vec!["wiki/chapters/ch02.md".to_string()];
    let files_err =
        take_and_validate_preview_token(&token, &root_a, &other_files, &rule).unwrap_err();
    assert_eq!(files_err.code, INVALID_PARAMS);

    // 3. 替换规则不匹配（case_sensitive 变化） -> INVALID_PARAMS
    let other_rule = ReplaceRule {
        case_sensitive: true,
        ..rule.clone()
    };
    let rule_err =
        take_and_validate_preview_token(&token, &root_a, std::slice::from_ref(&rel), &other_rule)
            .unwrap_err();
    assert_eq!(rule_err.code, INVALID_PARAMS);

    // 4. 正确参数成功消费一次，第二次即失效
    let rec = take_and_validate_preview_token(&token, &root_a, std::slice::from_ref(&rel), &rule)
        .expect("matching token should succeed");
    assert_eq!(rec.normalized_files, vec![rel.clone()]);
    assert_eq!(
        take_and_validate_preview_token(&token, &root_a, std::slice::from_ref(&rel), &rule)
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}

#[test]
fn compute_target_file_hashes_handles_missing_file_and_unix_symlink() {
    let root = make_temp_project("hashes");
    let _cleanup = DirCleanup(root.clone());

    let missing_err =
        compute_target_file_hashes(&root, &["wiki/chapters/absent.md".to_string()]).unwrap_err();
    assert_eq!(missing_err.code, INTERNAL_ERROR);

    let ok_rel = "wiki/chapters/ok.md".to_string();
    std::fs::write(root.join(&ok_rel), "hello").unwrap();
    let hashes = compute_target_file_hashes(&root, std::slice::from_ref(&ok_rel)).unwrap();
    assert_eq!(hashes.len(), 1);
    assert_eq!(hashes.values().next().unwrap().len(), 64);

    #[cfg(unix)]
    {
        let sym_rel = "wiki/chapters/link.md".to_string();
        std::os::unix::fs::symlink(root.join(&ok_rel), root.join(&sym_rel)).unwrap();
        let sym_err =
            compute_target_file_hashes(&root, std::slice::from_ref(&sym_rel)).unwrap_err();
        assert_eq!(sym_err.code, INVALID_PARAMS);
        assert!(sym_err.message.contains("符号链接"));
    }
}

#[test]
fn parse_chapter_frontmatter_and_extract_number_and_count_artifacts_cover_all_branches() {
    // 1. 无 frontmatter
    assert_eq!(
        parse_chapter_frontmatter("纯正文"),
        (None, "final".to_string(), "纯正文")
    );
    // 2. BOM + CRLF + 带引号的 chapter_number 与 chapter_status
    let (num, st, body) = parse_chapter_frontmatter(
        "\u{FEFF}---\r\nchapter_number: \"7\"\r\nchapter_status: 'done'\r\n---\r\n正文内容",
    );
    assert_eq!(num, Some(7));
    assert_eq!(st, "done");
    assert_eq!(body, "正文内容");
    // 3. chapter_number: 0 与空 chapter_status 保持默认
    let (num0, st0, _) =
        parse_chapter_frontmatter("---\nchapter_number: 0\nchapter_status:   \n---\nbody");
    assert_eq!(num0, None);
    assert_eq!(st0, "final");
    // 4. 未闭合 frontmatter
    let (num_u, st_u, body_u) = parse_chapter_frontmatter("---\nchapter_number: 9\nno closing");
    assert_eq!(num_u, None);
    assert_eq!(st_u, "final");
    assert!(body_u.contains("no closing"));

    // extract_chapter_number_from_name
    assert_eq!(extract_chapter_number_from_name("ch012.md"), Some(12));
    assert_eq!(extract_chapter_number_from_name("chapter_000.md"), None);
    assert_eq!(extract_chapter_number_from_name("prologue.md"), None);
    assert_eq!(extract_chapter_number_from_name("vol2_ch5.md"), Some(2));

    // count_platform_artifacts
    assert_eq!(count_platform_artifacts("干净无标记的正文。"), (0, 0, 0, 0));
    let dirty = "# 标题\n> 引用\n```rust\n<!-- note --> [[实体]] **加粗**\u{200B}\u{2060}\u{FEFF}";
    let (hc, wl, md, zw) = count_platform_artifacts(dirty);
    assert_eq!(hc, 1);
    assert_eq!(wl, 1);
    assert_eq!(md, 5); // 3 markdown lines (#, >, ```) + 2 "**" tokens
    assert_eq!(zw, 3);
}

#[test]
fn run_platform_preflight_on_disk_covers_empty_archived_done_duplicates_unnumbered_warning_healthy_and_clamping(
) {
    // 1. 缺失 wiki/chapters 目录 -> 零章 critical，不报错
    let root_missing = std::env::temp_dir().join(format!(
        "nb-platform-export-nocap-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root_missing).unwrap();
    let _c0 = DirCleanup(root_missing.clone());
    let empty_out = run_platform_preflight_on_disk(&root_missing, "fanqie", 0, 1).unwrap();
    assert_eq!(empty_out["ready"], json!(false));
    assert_eq!(empty_out["chapters"]["finalCount"], json!(0));
    assert_eq!(empty_out["bufferRunway"]["dailyReleaseChapters"], json!(1));
    assert_eq!(empty_out["bufferRunway"]["warningThresholdDays"], json!(3));
    assert_eq!(empty_out["bufferRunway"]["level"], json!("critical"));

    // 2. 涵盖 archived 忽略、done 视为正式章、嵌套子目录、非 .md 忽略、重复章号、无编号章、全角空格不计字数
    let root_issues = make_temp_project("preflight-issues");
    let _c1 = DirCleanup(root_issues.clone());
    std::fs::create_dir_all(root_issues.join("wiki/chapters/vol1")).unwrap();
    std::fs::write(root_issues.join("wiki/chapters/readme.txt"), "ignored").unwrap();
    std::fs::write(
        root_issues.join("wiki/chapters/ch01.md"),
        "---\nchapter_status: done\n---\n正\u{3000}文一",
    )
    .unwrap();
    std::fs::write(
        root_issues.join("wiki/chapters/vol1/ch02_a.md"),
        "---\nchapter_number: 2\nchapter_status: final\n---\n二A",
    )
    .unwrap();
    std::fs::write(
        root_issues.join("wiki/chapters/vol1/ch02_b.md"),
        "---\nchapter_number: 2\nchapter_status: final\n---\n二B",
    )
    .unwrap();
    std::fs::write(
        root_issues.join("wiki/chapters/prologue.md"),
        "无编号正式章",
    )
    .unwrap();
    std::fs::write(
        root_issues.join("wiki/chapters/ch99_archived.md"),
        "---\nchapter_number: 99\nchapter_status: archived\n---\n归档不计入",
    )
    .unwrap();

    let issues_out = run_platform_preflight_on_disk(&root_issues, "qidian", 2, 7).unwrap();
    assert_eq!(issues_out["ready"], json!(false));
    assert_eq!(issues_out["chapters"]["finalCount"], json!(4));
    assert_eq!(issues_out["chapters"]["draftCount"], json!(0));
    assert_eq!(issues_out["chapters"]["totalWords"], json!(3 + 2 + 2 + 6));
    assert_eq!(issues_out["numberingAudit"]["isContiguous"], json!(false));
    assert_eq!(
        issues_out["numberingAudit"]["duplicateChapters"],
        json!([2])
    );
    assert_eq!(issues_out["numberingAudit"]["unnumberedCount"], json!(1));

    // 3. 连续 8 章：daily=2, warn=7 -> runway=4.0 -> warning + shortfall=6；daily=1, warn=7 -> runway=8.0 -> healthy + shortfall=0
    let root_ok = make_temp_project("preflight-healthy");
    let _c2 = DirCleanup(root_ok.clone());
    for n in 1..=8 {
        std::fs::write(
            root_ok.join(format!("wiki/chapters/ch{n:02}.md")),
            format!("第{n}章正文内容。"),
        )
        .unwrap();
    }
    let warn_out = run_platform_preflight_on_disk(&root_ok, "weread", 2, 7).unwrap();
    assert_eq!(warn_out["ready"], json!(true));
    assert_eq!(warn_out["bufferRunway"]["level"], json!("warning"));
    assert_eq!(warn_out["bufferRunway"]["shortfallChapters"], json!(6));

    let healthy_out = run_platform_preflight_on_disk(&root_ok, "print", 1, 7).unwrap();
    assert_eq!(healthy_out["ready"], json!(true));
    assert_eq!(healthy_out["bufferRunway"]["level"], json!("healthy"));
    assert_eq!(healthy_out["bufferRunway"]["shortfallChapters"], json!(0));

    // 4. Unix 下符号链接章节目录被安全拒绝，章节目录内的符号链接文件被跳过
    #[cfg(unix)]
    {
        let sym_file = root_ok.join("wiki/chapters/ch99_link.md");
        std::os::unix::fs::symlink(root_ok.join("wiki/chapters/ch01.md"), &sym_file).unwrap();
        let after_sym = run_platform_preflight_on_disk(&root_ok, "print", 1, 7).unwrap();
        assert_eq!(after_sym["chapters"]["finalCount"], json!(8));

        let root_sym_dir = std::env::temp_dir().join(format!(
            "nb-platform-export-symdir-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root_sym_dir.join("wiki")).unwrap();
        let _c3 = DirCleanup(root_sym_dir.clone());
        std::os::unix::fs::symlink(
            root_ok.join("wiki/chapters"),
            root_sym_dir.join("wiki/chapters"),
        )
        .unwrap();
        let err = run_platform_preflight_on_disk(&root_sym_dir, "zongheng", 2, 7).unwrap_err();
        assert!(err.contains("安全拒绝"));
    }
}

#[tokio::test]
async fn ops_export_platform_preflight_tool_metadata_defaults_profiles_and_validation_errors() {
    let tool = OpsExportPlatformPreflightTool;
    assert_eq!(tool.name(), "ops.export_platform_preflight");
    assert!(!tool.description().is_empty());
    let schema = tool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));

    let root = make_temp_project("preflight-tool");
    let _cleanup = DirCleanup(root.clone());
    std::fs::write(root.join("wiki/chapters/ch01.md"), "第一章正文。").unwrap();
    let ctx = ctx_with_project_path(&root);

    // 默认参数调用
    let default_res = tool
        .call(&ctx, &json!({}))
        .await
        .expect("default preflight");
    assert_eq!(default_res["platform"], json!("zongheng"));
    assert_eq!(
        default_res["bufferRunway"]["dailyReleaseChapters"],
        json!(2)
    );
    assert_eq!(
        default_res["bufferRunway"]["warningThresholdDays"],
        json!(7)
    );

    // 各非法参数拒绝
    for bad in [
        json!({ "platform": "unknown_site" }),
        json!({ "dailyReleaseChapters": 0 }),
        json!({ "dailyReleaseChapters": 21 }),
        json!({ "warningThresholdDays": 0 }),
        json!({ "warningThresholdDays": 91 }),
        json!({ "extraField": true }),
    ] {
        let err = tool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "expected reject for {bad}");
    }
}

#[tokio::test]
async fn ops_batch_replace_preview_and_apply_tools_metadata_validation_and_case_sensitive_delete() {
    let preview_tool = OpsBatchReplacePreviewTool;
    let apply_tool = OpsBatchReplaceApplyTool;

    assert_eq!(preview_tool.name(), "ops.batch_replace_preview");
    assert!(!preview_tool.description().is_empty());
    assert_eq!(preview_tool.required_scope(), SessionScope::Project);
    assert_eq!(
        preview_tool.input_schema()["additionalProperties"],
        json!(false)
    );

    assert_eq!(apply_tool.name(), "ops.batch_replace_apply");
    assert!(!apply_tool.description().is_empty());
    assert_eq!(apply_tool.required_scope(), SessionScope::Project);
    assert_eq!(
        apply_tool.input_schema()["additionalProperties"],
        json!(false)
    );

    let root = make_temp_project("tools-direct");
    let _cleanup = DirCleanup(root.clone());
    let rel = "wiki/chapters/ch01.md";
    std::fs::write(root.join(rel), "Sword sword SWORD\n").unwrap();
    let ctx = ctx_with_project_path(&root);

    // 区分大小写 + 空替换串（仅命中精确大小写 "Sword" 1 次）
    let prev = preview_tool
        .call(
            &ctx,
            &json!({
                "files": [rel],
                "find": "Sword",
                "replace": "",
                "caseSensitive": true
            }),
        )
        .await
        .expect("case-sensitive preview ok");
    assert_eq!(prev["totalReplacements"], json!(1));
    assert_eq!(prev["matchedFiles"], json!(1));

    // preview 工具非法参数
    assert_eq!(
        preview_tool
            .call(
                &ctx,
                &json!({ "files": [rel], "find": "a", "replace": "b", "extra": 1 })
            )
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    // apply 工具缺失 confirmToken / 非字符串 / 非 ASCII confirmToken
    for bad in [
        json!({ "files": [rel], "find": "Sword", "replace": "" }),
        json!({ "files": [rel], "find": "Sword", "replace": "", "confirmToken": 123 }),
        json!({ "files": [rel], "find": "Sword", "replace": "", "confirmToken": "令牌非法!" }),
        json!({ "files": [rel], "find": "Sword", "replace": "", "confirmToken": "brp_12345678", "extra": 1 }),
    ] {
        let err = apply_tool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "expected reject for {bad}");
    }
}

#[tokio::test]
async fn ops_batch_replace_apply_tool_call_routes_through_spawn_blocking_and_agent_gate() {
    let _gate_serial = crate::agent_gate::gate_test_serial_async().await;
    let root = make_temp_project("apply-call-gate");
    let _cleanup = DirCleanup(root.clone());
    let rel = "wiki/chapters/ch01.md";
    std::fs::write(root.join(rel), "旧剑出鞘。\n").unwrap();
    let ctx = ctx_with_project_path(&root);

    let prev = OpsBatchReplacePreviewTool
        .call(
            &ctx,
            &json!({
                "files": [rel],
                "find": "旧剑",
                "replace": "青霜剑"
            }),
        )
        .await
        .expect("preview ok");
    let token = prev["confirmToken"].as_str().unwrap().to_string();

    // 真实 AgentGate 对 Agent 执行破坏性 batchReplace 受保护目录 wiki/ 必须 fail-closed 返回 PERMISSION_DENIED
    let err = OpsBatchReplaceApplyTool
        .call(
            &ctx,
            &json!({
                "files": [rel],
                "find": "旧剑",
                "replace": "青霜剑",
                "confirmToken": token
            }),
        )
        .await
        .expect_err("real AgentGate must reject unconfirmed Agent batchReplace on wiki/");
    assert_eq!(err.code, PERMISSION_DENIED);
    assert_eq!(
        std::fs::read_to_string(root.join(rel)).unwrap(),
        "旧剑出鞘。\n"
    );
}
