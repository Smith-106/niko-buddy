// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::agent_gate::Decision;

fn temp_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "nb-batch-replace-{}-{}-{}",
        tag,
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(root.join("book")).expect("mkdir");
    root
}

fn seed(root: &Path, rel: &str, body: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("mkdir parent");
    }
    std::fs::write(path, body).expect("seed");
}

fn rule(find: &str, replace: &str) -> ReplaceRule {
    ReplaceRule {
        find: find.to_string(),
        replace: replace.to_string(),
        case_sensitive: false,
    }
}

fn allow_all(_target: &Path, _actor: GateActor) -> Result<(), BatchReplaceError> {
    Ok(())
}

#[test]
fn error_display_and_target_rule_helpers_cover_all_variants() {
    assert!(BatchReplaceError::InvalidRule("r".into())
        .to_string()
        .contains("BATCH_REPLACE_INVALID_RULE"));
    assert!(BatchReplaceError::InvalidTarget("t".into())
        .to_string()
        .contains("BATCH_REPLACE_INVALID_TARGET"));
    assert!(BatchReplaceError::TooManyFiles(MAX_FILES_PER_BATCH + 1)
        .to_string()
        .contains("BATCH_REPLACE_TOO_MANY_FILES"));
    assert!(BatchReplaceError::Io("io".into())
        .to_string()
        .contains("BATCH_REPLACE_IO"));
    assert!(BatchReplaceError::GateRejected("g".into())
        .to_string()
        .contains("BATCH_REPLACE_GATE_REJECTED"));
    assert!(BatchReplaceError::RolledBack("rb".into())
        .to_string()
        .contains("BATCH_REPLACE_ROLLED_BACK"));

    for bad in [
        "", "   ", "a\0b.md", "a\nb.md", "/abs.md", "C:/a.md", "../x.md",
    ] {
        assert!(matches!(
            relative_target(bad),
            Err(BatchReplaceError::InvalidTarget(_))
        ));
    }

    let cs_rule = ReplaceRule {
        find: "Abc".into(),
        replace: "XYZ".into(),
        case_sensitive: true,
    };
    let (out, hits) = replace_literal("abc Abc", &cs_rule);
    assert_eq!(out, "abc XYZ");
    assert_eq!(hits, 1);

    let (ci_out, ci_hits) = replace_literal("İa", &rule("ia", "X"));
    let _ = (ci_out, ci_hits);

    assert!(unique_batch_tmp_path(Path::new("")).is_err());
}

#[test]
fn preview_is_read_only_and_counts_hits() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("preview");
    seed(&root, "book/c1.md", "林舟走进屋。\n林舟看着窗外。\n");
    let before = std::fs::read_to_string(root.join("book/c1.md")).unwrap();

    let diffs = batch_replace_preview(&root, &["book/c1.md".to_string()], &rule("林舟", "林舟舟"))
        .expect("preview");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].replacements, 2);
    assert_eq!(diffs[0].changes.len(), 2);
    assert_eq!(diffs[0].changes[0].line, 1);

    assert_eq!(
        std::fs::read_to_string(root.join("book/c1.md")).unwrap(),
        before,
        "预览不得改写正文"
    );
    assert!(!root.join(DRAFTS_ROOT).exists(), "预览不得建草稿目录");

    // scan_file 缺失文件与 TooManyFiles 报错。
    assert!(matches!(
        scan_file(&root, "book/missing.md", &rule("a", "b")),
        Err(BatchReplaceError::Io(_))
    ));
    let too_many: Vec<String> = (0..=MAX_FILES_PER_BATCH)
        .map(|i| format!("book/c{i}.md"))
        .collect();
    assert!(matches!(
        batch_replace_preview(&root, &too_many, &rule("a", "b")),
        Err(BatchReplaceError::TooManyFiles(_))
    ));
    assert!(matches!(
        batch_replace_apply(&root, &too_many, &rule("a", "b"), GateActor::User),
        Err(BatchReplaceError::TooManyFiles(_))
    ));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn empty_find_and_traversal_are_rejected() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("rule");
    seed(&root, "book/c1.md", "abc\n");
    assert!(matches!(
        batch_replace_preview(&root, &["book/c1.md".to_string()], &rule("", "x"))
            .expect_err("空 find 必须拒"),
        BatchReplaceError::InvalidRule(_)
    ));
    assert!(matches!(
        batch_replace_preview(&root, &["../escape.md".to_string()], &rule("a", "b"))
            .expect_err("越界路径必须拒"),
        BatchReplaceError::InvalidTarget(_)
    ));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn gate_reject_rolls_back_all() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("gate");
    seed(&root, "book/c1.md", "林舟走进屋。\n");
    seed(&root, "QM/raw/notes.md", "林舟在禁区里。\n");

    let err = batch_replace_apply(
        &root,
        &["book/c1.md".to_string(), "QM/raw/notes.md".to_string()],
        &rule("林舟", "林舟舟"),
        GateActor::Agent,
    )
    .expect_err("门未放行必须整批拒绝");
    assert!(
        matches!(err, BatchReplaceError::GateRejected(_)),
        "got {err:?}"
    );

    let c1 = std::fs::read_to_string(root.join("book/c1.md")).unwrap();
    assert!(!c1.contains("林舟舟"), "被拒的批改写了 c1.md：{c1}");
    let qm = std::fs::read_to_string(root.join("QM/raw/notes.md")).unwrap();
    assert!(!qm.contains("林舟舟"), "被拒的批改写了保护区：{qm}");
    assert!(!root.join(DRAFTS_ROOT).exists(), "被拒的批不得留草稿");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn unconfirmed_irreversible_target_needs_human() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("confirm");
    seed(&root, "book/c1.md", "林舟走进屋。\n");
    let target = root.join("book/c1.md");
    let before = std::fs::read_to_string(&target).unwrap();

    let probe = agent_gate::gate_authorize(
        BATCH_REPLACE_OP,
        &target.to_string_lossy(),
        GateActor::Agent,
    );
    let request_id = probe.request_id.clone().unwrap_or_else(|| {
        panic!("门应产出确认请求（若为熔断态请清掉 .novel/audit/gate-halt.json）: {probe:?}")
    });
    assert!(!probe.may_proceed(), "确认前不得放行");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), before);
    assert!(!root.join(DRAFTS_ROOT).exists());

    agent_gate::resolve_impl(&request_id, Decision::Allowed, "test confirm").expect("确认应成功");
    let report = batch_replace_apply(
        &root,
        &["book/c1.md".to_string()],
        &rule("林舟", "林舟舟"),
        GateActor::Agent,
    )
    .expect("人类授权后同一调用必须提交");
    assert_eq!(report.applied, vec!["book/c1.md"]);
    assert!(std::fs::read_to_string(&target).unwrap().contains("林舟舟"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn apply_creates_drafts_first() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("drafts");
    seed(&root, "book/c1.md", "林舟走进屋。\n");
    seed(&root, "book/c2.md", "林舟看着窗外。\n");

    let report = batch_replace_apply_with(
        &root,
        &["book/c1.md".to_string(), "book/c2.md".to_string()],
        &rule("林舟", "林舟舟"),
        GateActor::Agent,
        &allow_all,
    )
    .expect("人类放行后应提交");

    assert_eq!(report.applied, vec!["book/c1.md", "book/c2.md"]);
    assert_eq!(report.drafts.len(), 2);
    assert_eq!(report.total_replacements, 2);
    assert!(!report.rollback_performed);

    for name in ["book/c1.md", "book/c2.md"] {
        let body = std::fs::read_to_string(root.join(name)).unwrap();
        assert!(body.contains("林舟舟"), "{name} 未提交：{body}");
    }
    let draft = root.join(&report.drafts[0]);
    assert!(std::fs::read_to_string(&draft).unwrap().contains("林舟舟"));
    let backup = root.join(&report.backup_root).join("book/c1.md");
    assert!(std::fs::read_to_string(&backup)
        .unwrap()
        .contains("林舟走进屋"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn commit_failure_restores_every_committed_file_and_reports_partial_rollback() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("rollback");
    seed(&root, "book/c1.md", "林舟走进屋。\n");
    seed(&root, "book/c2.md", "林舟看着窗外。\n");

    let c2_path = root.join("book").join("c2.md");
    let commit_with_fault = |canonical: &Path, rewritten: &str| {
        if canonical == c2_path {
            Err("injected commit failure on c2".to_string())
        } else {
            commit_batch_file(canonical, rewritten)
        }
    };

    let err = batch_replace_apply_inner(
        &root,
        &["book/c1.md".to_string(), "book/c2.md".to_string()],
        &rule("林舟", "林舟舟"),
        GateActor::Agent,
        &allow_all,
        &commit_with_fault,
    )
    .expect_err("提交失败必须回滚");
    assert!(
        matches!(err, BatchReplaceError::RolledBack(_)),
        "got {err:?}"
    );

    let restored = std::fs::read_to_string(root.join("book/c1.md")).unwrap();
    assert!(restored.contains("林舟走进屋"));
    assert!(!restored.contains("林舟舟"));

    let leftovers: Vec<_> = std::fs::read_dir(root.join("book"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(".nb-batch-"))
        .collect();
    assert!(leftovers.is_empty());

    let tmp_a = unique_batch_tmp_path(&c2_path).unwrap();
    let tmp_b = unique_batch_tmp_path(&c2_path).unwrap();
    assert_ne!(tmp_a, tmp_b);
    let name_a = tmp_a.file_name().unwrap().to_string_lossy();
    assert!(
        name_a.starts_with(&format!(".nb-batch-{}-", std::process::id()))
            && name_a.ends_with(".tmp")
    );

    // commit_batch_file 父目录不存在时应清理并返回 Err。
    assert!(commit_batch_file(&root.join("no_such_dir").join("f.md"), "body").is_err());

    // rollback 备份缺失分支触发 PARTIAL ROLLBACK FAILURE。
    let missing_backup = root.join("missing-backup");
    let (r_ok, r_fail) = rollback(
        &missing_backup,
        &[("book/c1.md".into(), root.join("book/c1.md"))],
    );
    assert_eq!(r_ok, 0);
    assert_eq!(r_fail.len(), 1);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn apply_marks_projection_status_and_handles_corrupt_json_and_symlink() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("projection");
    seed(&root, "book/c1.md", "林舟走进屋。\n");

    let report = batch_replace_apply_with(
        &root,
        &["book/c1.md".to_string()],
        &rule("林舟", "林舟舟"),
        GateActor::Agent,
        &allow_all,
    )
    .expect("apply");
    assert!(report.projection_status_updated);
    let status_path = root.join(PROJECTION_STATUS_FILE);
    let raw = std::fs::read_to_string(&status_path).expect("status file");
    assert!(raw.contains("batch_replace"));

    std::fs::write(&status_path, "{invalid-json").unwrap();
    assert!(mark_projection_status(&root, 1, 1)
        .expect_err("corrupt json must fail")
        .contains("corrupt"));

    std::fs::write(&status_path, "[1,2,3]").unwrap();
    assert!(mark_projection_status(&root, 2, 1)
        .expect_err("non-object json must fail")
        .contains("not a JSON object"));

    #[cfg(unix)]
    {
        let link_root = temp_root("symlink-proj");
        seed(&link_root, "book/real.md", "林舟\n");
        let link_file = link_root.join("book/link.md");
        std::os::unix::fs::symlink(link_root.join("book/real.md"), &link_file).unwrap();
        let err = batch_replace_apply_with(
            &link_root,
            &["book/link.md".to_string()],
            &rule("林舟", "Lin"),
            GateActor::Agent,
            &allow_all,
        )
        .expect_err("symlink target must fail");
        assert!(matches!(err, BatchReplaceError::InvalidTarget(_)));

        let preview_err = batch_replace_preview(
            &link_root,
            &["book/link.md".to_string()],
            &rule("林舟", "Lin"),
        )
        .expect_err("SEC-04: preview must also reject symlink target before reading");
        assert!(matches!(preview_err, BatchReplaceError::InvalidTarget(_)));

        let proj_status_dir = link_root.join(PROJECTION_STATUS_FILE);
        std::fs::create_dir_all(proj_status_dir.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(link_root.join("book/real.md"), &proj_status_dir).unwrap();
        assert!(mark_projection_status(&link_root, 3, 1)
            .expect_err("symlink status must fail")
            .contains("symlink"));
        let _ = std::fs::remove_dir_all(&link_root);
    }

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn unchanged_batch_is_a_no_op() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("noop");
    seed(&root, "book/c1.md", "abc\n");
    let report = batch_replace_apply(
        &root,
        &["book/c1.md".to_string()],
        &rule("zzz", "yyy"),
        GateActor::Agent,
    )
    .expect("无命中不需要过确认门");
    assert!(report.applied.is_empty());
    assert_eq!(report.total_replacements, 0);
    assert!(!root.join(DRAFTS_ROOT).exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn batch_replace_api_enforces_fs_scope_and_roundtrips_unlocked() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("api-scope");
    seed(&root, "book/c1.md", "林舟走进屋。\n");
    let err_preview = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::batch_replace_preview(
            root.to_string_lossy().to_string(),
            vec!["book/c1.md".to_string()],
            rule("林舟", "Lin"),
        ))
    })
    .expect_err("unregistered preview root must fail fs_scope");
    assert!(
        err_preview.contains("FS_SCOPE_DENIED"),
        "got: {err_preview}"
    );

    let err_apply = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::batch_replace_apply(
            root.to_string_lossy().to_string(),
            vec!["book/c1.md".to_string()],
            rule("林舟", "Lin"),
        ))
    })
    .expect_err("unregistered apply root must fail fs_scope");
    assert!(err_apply.contains("FS_SCOPE_DENIED"), "got: {err_apply}");

    // 解锁且授权目录（temp_dir 默认在 #[cfg(test)] 放行）完整跑通 preview / apply。
    let diffs = tauri::async_runtime::block_on(api::batch_replace_preview(
        root.to_string_lossy().to_string(),
        vec!["book/c1.md".to_string()],
        rule("林舟", "Lin"),
    ))
    .expect("unlocked preview should succeed");
    assert_eq!(diffs[0].replacements, 1);

    let err_gate = tauri::async_runtime::block_on(api::batch_replace_apply(
        root.to_string_lossy().to_string(),
        vec!["book/c1.md".to_string()],
        rule("林舟", "Lin"),
    ))
    .expect_err("agent apply without confirm must hit gate");
    assert!(
        err_gate.contains("BATCH_REPLACE_GATE_REJECTED"),
        "{err_gate}"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn batch_replace_api_rejects_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let r = ReplaceRule {
        find: "foo".to_string(),
        replace: "bar".to_string(),
        case_sensitive: false,
    };
    let preview_err = api::batch_replace_preview(
        "nonexistent-project".to_string(),
        vec!["chapters/ch001.md".to_string()],
        r.clone(),
    )
    .await
    .err()
    .unwrap_or_default();
    assert!(
        preview_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "batch_replace_preview unexpected error: {preview_err:?}"
    );
    let apply_err = api::batch_replace_apply(
        "nonexistent-project".to_string(),
        vec!["chapters/ch001.md".to_string()],
        r,
    )
    .await
    .err()
    .unwrap_or_default();
    assert!(
        apply_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "batch_replace_apply unexpected error: {apply_err:?}"
    );
}

#[test]
fn unicode_case_fold_boundary_and_partial_rollback_and_error_branches() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("extra-branches");
    seed(&root, "book/c1.md", "line1\nline2");
    seed(&root, "book/c2.md", "line1\nline2\n");

    // 1) Unicode case-fold expansion ("İ" 2B -> "i\u{307}" 3B) preserves boundaries while replacing "a".
    let (out, hits) = replace_literal("İa", &rule("a", "X"));
    assert_eq!(out, "İX");
    assert_eq!(hits, 1);
    let (partial, partial_hits) = replace_literal("İa", &rule("i", "X"));
    assert_eq!(partial, "İa");
    assert_eq!(partial_hits, 0);

    // 2) commit_batch_file rename failure when canonical target is a directory.
    let dir_target = root.join("book/dir-target");
    std::fs::create_dir_all(&dir_target).unwrap();
    let rename_err = commit_batch_file(&dir_target, "body").unwrap_err();
    assert!(rename_err.contains("rename"), "{rename_err}");

    // 3) rollback write failure when canonical target is a directory.
    let backup_dir = root.join("manual-backup");
    seed(&backup_dir, "book/dir-target", "original");
    let (ok_count, failed) = rollback(&backup_dir, &[("book/dir-target".into(), dir_target)]);
    assert_eq!(ok_count, 0);
    assert_eq!(failed.len(), 1);

    // 4) PARTIAL ROLLBACK FAILURE in batch_replace_apply_inner: wipe drafts backup before failing on c2.
    let c2_path = root.join("book/c2.md");
    let drafts_dir = root.join(DRAFTS_ROOT);
    let commit_wipe_and_fail = |canonical: &Path, rewritten: &str| {
        if canonical == c2_path {
            let _ = std::fs::remove_dir_all(&drafts_dir);
            Err("forced failure on c2".to_string())
        } else {
            commit_batch_file(canonical, rewritten)
        }
    };
    let err = batch_replace_apply_inner(
        &root,
        &["book/c1.md".to_string(), "book/c2.md".to_string()],
        &rule("line1", "L1"),
        GateActor::Agent,
        &allow_all,
        &commit_wipe_and_fail,
    )
    .expect_err("partial rollback failure must return RolledBack");
    assert!(
        err.to_string().contains("PARTIAL ROLLBACK FAILURE"),
        "{err}"
    );

    // 5) mark_projection_status read error (non-NotFound) when status path is a directory.
    let status_dir = root.join(PROJECTION_STATUS_FILE);
    std::fs::create_dir_all(&status_dir).unwrap();
    let status_err = mark_projection_status(&root, 42, 1).unwrap_err();
    assert!(
        status_err.contains("read projection status"),
        "{status_err}"
    );

    // 6) batch_replace_apply_inner create drafts failure when DRAFTS_ROOT is a regular file.
    let blocked_root = temp_root("blocked-drafts");
    seed(&blocked_root, "book/c1.md", "hello\n");
    seed(&blocked_root, DRAFTS_ROOT, "not-a-dir");
    let drafts_err = batch_replace_apply_with(
        &blocked_root,
        &["book/c1.md".to_string()],
        &rule("hello", "hi"),
        GateActor::Agent,
        &allow_all,
    )
    .unwrap_err();
    assert!(
        matches!(
            drafts_err,
            BatchReplaceError::Io(_) | BatchReplaceError::InvalidTarget(_)
        ),
        "{drafts_err}"
    );

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&blocked_root);
}

#[test]
fn w3c4_preview_apply_and_projection_status_error_edges() {
    let _serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("w3c4-edges");
    seed(&root, "book/c1.md", "hello\n");

    // preview missing file & empty path commit_batch_file
    assert!(matches!(
        batch_replace_preview(&root, &["book/missing.md".to_string()], &rule("a", "b")),
        Err(BatchReplaceError::Io(_))
    ));
    assert!(commit_batch_file(Path::new(""), "x").is_err());

    // apply_inner empty find & missing file
    assert!(matches!(
        batch_replace_apply_inner(
            &root,
            &["book/c1.md".to_string()],
            &rule("", "x"),
            GateActor::Agent,
            &allow_all,
            &commit_batch_file,
        ),
        Err(BatchReplaceError::InvalidRule(_))
    ));
    assert!(matches!(
        batch_replace_apply_inner(
            &root,
            &["book/missing.md".to_string()],
            &rule("a", "b"),
            GateActor::Agent,
            &allow_all,
            &commit_batch_file,
        ),
        Err(BatchReplaceError::Io(_))
    ));

    // mark_projection_status when `.novel` is a regular file
    let novel_blocker = temp_root("w3c4-novel-file");
    seed(&novel_blocker, ".novel", "not-a-dir");
    assert!(mark_projection_status(&novel_blocker, 1, 1).is_err());

    #[cfg(unix)]
    {
        // Symlinked subdir under project_root rejected in apply_inner.
        let sym_sub_root = temp_root("w3c4-sym-sub");
        let real_sub = sym_sub_root.join("real-sub");
        std::fs::create_dir_all(&real_sub).expect("mkdir real-sub");
        std::fs::write(real_sub.join("c.md"), "hello\n").expect("write c.md");
        std::os::unix::fs::symlink(&real_sub, sym_sub_root.join("linked-sub"))
            .expect("symlink sub");
        let err = batch_replace_apply_with(
            &sym_sub_root,
            &["linked-sub/c.md".to_string()],
            &rule("hello", "hi"),
            GateActor::Agent,
            &allow_all,
        )
        .expect_err("symlinked subdir must fail");
        assert!(matches!(err, BatchReplaceError::InvalidTarget(_)));

        // Symlinked `.novel` rejected in apply_inner (L359) & mark_projection_status (L458).
        seed(&sym_sub_root, "book/c1.md", "hello\n");
        let real_novel = sym_sub_root.join("real-novel");
        std::fs::create_dir_all(&real_novel).expect("mkdir real-novel");
        std::os::unix::fs::symlink(&real_novel, sym_sub_root.join(".novel"))
            .expect("symlink .novel");
        let err_novel = batch_replace_apply_with(
            &sym_sub_root,
            &["book/c1.md".to_string()],
            &rule("hello", "hi"),
            GateActor::Agent,
            &allow_all,
        )
        .expect_err("symlinked .novel must fail");
        assert!(matches!(err_novel, BatchReplaceError::InvalidTarget(_)));
        assert!(mark_projection_status(&sym_sub_root, 2, 1)
            .expect_err("symlink .novel status must fail")
            .contains("symlink"));
        let _ = std::fs::remove_dir_all(&sym_sub_root);
    }

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&novel_blocker);
}
