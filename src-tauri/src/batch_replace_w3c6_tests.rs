// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempRoot(PathBuf);

impl TempRoot {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-batch-replace-w3c6-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("book")).expect("mkdir book");
        Self(root)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_apply_inner_propagates_rescan_error_after_gate_removes_target() {
    let tmp = TempRoot::new("rescan-err");
    let target = tmp.0.join("book/c1.md");
    std::fs::write(&target, "alpha beta\n").expect("seed c1.md");

    let remove_in_gate = |path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> {
        let _ = std::fs::remove_file(path);
        Ok(())
    };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L370: preview succeeds, gate removes the file, step 2 rescan returns BatchReplaceError::Io.
    let err = batch_replace_apply_inner(
        &tmp.0,
        &["book/c1.md".to_string()],
        &rule,
        GateActor::Agent,
        &remove_in_gate,
        &commit_batch_file,
    )
    .expect_err("removed target before stage rescan must fail");
    assert!(matches!(err, BatchReplaceError::Io(_)), "got {err:?}");
}

#[cfg(unix)]
#[test]
fn w3c7_unix_apply_and_projection_reject_symlink_ancestors() {
    use std::os::unix::fs::symlink;

    let tmp = TempRoot::new("unix-symlinks");
    let noop_gate = |_path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L342: target ancestor is a symlink; preview follows it, apply rejects it.
    let proj1 = tmp.0.join("proj1");
    let outside1 = tmp.0.join("outside1");
    std::fs::create_dir_all(&proj1).expect("mkdir proj1");
    std::fs::create_dir_all(&outside1).expect("mkdir outside1");
    std::fs::write(outside1.join("c1.md"), "alpha beta\n").expect("seed outside1/c1.md");
    symlink(&outside1, proj1.join("sub")).expect("symlink proj1/sub");
    let err1 = batch_replace_apply_inner(
        &proj1,
        &["sub/c1.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &commit_batch_file,
    )
    .expect_err("symlinked target ancestor must fail");
    assert!(
        matches!(err1, BatchReplaceError::InvalidTarget(_)),
        "got {err1:?}"
    );

    // L360: .novel/drafts is a symlink; backup_root ancestor guard rejects it.
    let proj2 = tmp.0.join("proj2");
    let outside2 = tmp.0.join("outside2");
    std::fs::create_dir_all(proj2.join("book")).expect("mkdir proj2/book");
    std::fs::create_dir_all(proj2.join(".novel")).expect("mkdir proj2/.novel");
    std::fs::create_dir_all(&outside2).expect("mkdir outside2");
    std::fs::write(proj2.join("book/c1.md"), "alpha beta\n").expect("seed proj2/book/c1.md");
    symlink(&outside2, proj2.join(".novel/drafts")).expect("symlink .novel/drafts");
    let err2 = batch_replace_apply_inner(
        &proj2,
        &["book/c1.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &commit_batch_file,
    )
    .expect_err("symlinked drafts root must fail");
    assert!(
        matches!(err2, BatchReplaceError::InvalidTarget(_)),
        "got {err2:?}"
    );

    // L458: .novel is a symlink; mark_projection_status ancestor guard rejects it.
    let proj3 = tmp.0.join("proj3");
    let outside3 = tmp.0.join("outside3");
    std::fs::create_dir_all(&proj3).expect("mkdir proj3");
    std::fs::create_dir_all(&outside3).expect("mkdir outside3");
    symlink(&outside3, proj3.join(".novel")).expect("symlink proj3/.novel");
    let err3 = mark_projection_status(&proj3, 123, 1)
        .expect_err("symlinked projection status ancestor must fail");
    assert!(!err3.is_empty());
}

#[test]
fn w3c8_apply_inner_rollback_clean_and_partial_and_projection_edges() {
    let noop_gate = |_path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L162-167: multi-byte Unicode case-fold expansion preserves char boundaries and replaces "a" cleanly.
    let (replaced, hits_a) = replace_literal(
        "İa",
        &ReplaceRule {
            find: "a".to_string(),
            replace: "X".to_string(),
            case_sensitive: false,
        },
    );
    assert_eq!(replaced, "İX");
    assert_eq!(hits_a, 1);
    let (unchanged, hits0) = replace_literal(
        "İa",
        &ReplaceRule {
            find: "i".to_string(),
            replace: "X".to_string(),
            case_sensitive: false,
        },
    );
    assert_eq!(unchanged, "İa");
    assert_eq!(hits0, 0);

    // L398-404: injected commit failure on c2 cleanly restores c1.
    let tmp1 = TempRoot::new("w3c8-rollback-clean");
    let c1_1 = tmp1.0.join("book/c1.md");
    let c2_1 = tmp1.0.join("book/c2.md");
    std::fs::write(&c1_1, "alpha one\n").expect("seed c1");
    std::fs::write(&c2_1, "alpha two\n").expect("seed c2");
    let fail_c2_clean = |canonical: &Path, rewritten: &str| -> Result<(), String> {
        if canonical == c2_1 {
            Err("injected c2 failure".to_string())
        } else {
            commit_batch_file(canonical, rewritten)
        }
    };
    let err_clean = batch_replace_apply_inner(
        &tmp1.0,
        &["book/c1.md".to_string(), "book/c2.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &fail_c2_clean,
    )
    .expect_err("commit failure must roll back");
    match err_clean {
        BatchReplaceError::RolledBack(msg) => assert!(msg.contains("1 file(s) restored"), "{msg}"),
        other => panic!("expected RolledBack, got {other:?}"),
    }
    assert_eq!(std::fs::read_to_string(&c1_1).unwrap(), "alpha one\n");
    assert_eq!(std::fs::read_to_string(&c2_1).unwrap(), "alpha two\n");

    // L405-409: removing backups before injected c2 failure yields PARTIAL ROLLBACK FAILURE.
    let tmp2 = TempRoot::new("w3c8-rollback-partial");
    let c1_2 = tmp2.0.join("book/c1.md");
    let c2_2 = tmp2.0.join("book/c2.md");
    let drafts_dir = tmp2
        .0
        .join(DRAFTS_ROOT.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::write(&c1_2, "alpha one\n").expect("seed c1");
    std::fs::write(&c2_2, "alpha two\n").expect("seed c2");
    let fail_c2_partial = |canonical: &Path, rewritten: &str| -> Result<(), String> {
        if canonical == c2_2 {
            let _ = std::fs::remove_dir_all(&drafts_dir);
            Err("injected c2 partial".to_string())
        } else {
            commit_batch_file(canonical, rewritten)
        }
    };
    let err_partial = batch_replace_apply_inner(
        &tmp2.0,
        &["book/c1.md".to_string(), "book/c2.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &fail_c2_partial,
    )
    .expect_err("missing backup during rollback must report partial failure");
    match err_partial {
        BatchReplaceError::RolledBack(msg) => {
            assert!(msg.contains("PARTIAL ROLLBACK FAILURE"), "{msg}")
        }
        other => panic!("expected RolledBack, got {other:?}"),
    }

    // L468-486: mark_projection_status corrupt JSON, non-object JSON, and directory read error.
    let status_path = tmp1
        .0
        .join(PROJECTION_STATUS_FILE.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::create_dir_all(status_path.parent().unwrap()).expect("mkdir .novel");
    std::fs::write(&status_path, "{not-json").expect("write corrupt json");
    let err_corrupt =
        mark_projection_status(&tmp1.0, 1, 1).expect_err("corrupt status json must fail");
    assert!(
        err_corrupt.contains("corrupt projection status json"),
        "{err_corrupt}"
    );

    std::fs::write(&status_path, "[1, 2, 3]").expect("write array json");
    let err_non_obj =
        mark_projection_status(&tmp1.0, 2, 1).expect_err("non-object status json must fail");
    assert!(err_non_obj.contains("not a JSON object"), "{err_non_obj}");

    let tmp3 = TempRoot::new("w3c8-status-dir");
    let status_dir = tmp3
        .0
        .join(PROJECTION_STATUS_FILE.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::create_dir_all(&status_dir).expect("mkdir status dir");
    let err_dir = mark_projection_status(&tmp3.0, 3, 1).expect_err("dir status must fail read");
    assert!(err_dir.contains("read projection status"), "{err_dir}");
}

#[cfg(unix)]
#[test]
fn w3c8_unix_symlink_target_and_projection_status_rejected() {
    use std::os::unix::fs::symlink;

    let tmp = TempRoot::new("w3c8-unix-sym-files");
    let real_md = tmp.0.join("book/real.md");
    std::fs::write(&real_md, "alpha\n").expect("seed real.md");
    let link_md = tmp.0.join("book/link.md");
    symlink(&real_md, &link_md).expect("symlink link.md");

    let noop_gate = |_path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L343-348: apply refuses symlink target file.
    let err_apply = batch_replace_apply_inner(
        &tmp.0,
        &["book/link.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &commit_batch_file,
    )
    .expect_err("symlink target file must be rejected");
    assert!(
        matches!(err_apply, BatchReplaceError::InvalidTarget(_)),
        "{err_apply:?}"
    );

    // L459-464: mark_projection_status refuses symlink file.
    let status_path = tmp
        .0
        .join(PROJECTION_STATUS_FILE.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::create_dir_all(status_path.parent().unwrap()).expect("mkdir .novel");
    symlink(&real_md, &status_path).expect("symlink projection-status.json");
    let err_status =
        mark_projection_status(&tmp.0, 99, 1).expect_err("symlink projection status must fail");
    assert!(err_status.contains("symlink"), "{err_status}");
}

#[test]
fn w3c9_mark_projection_status_fails_when_dot_novel_is_file() {
    let tmp = TempRoot::new("w3c9-novel-file");
    // L467: `.novel` as a regular file causes create_dir_all(parent) to fail.
    std::fs::write(tmp.0.join(".novel"), b"not-a-dir").expect("write .novel blocker");
    let err = mark_projection_status(&tmp.0, 42, 1)
        .expect_err("regular file .novel must fail create_dir_all");
    assert!(!err.is_empty());
}

#[cfg(unix)]
#[test]
fn w3c10_unix_mark_projection_status_write_fails_on_readonly_novel_dir() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempRoot::new("w3c10-ro-novel");
    let novel = tmp.0.join(".novel");
    std::fs::create_dir_all(&novel).expect("mkdir .novel");
    std::fs::write(novel.join("projection-status.json"), "{}").expect("write status");
    let orig = std::fs::metadata(&novel)
        .expect("stat")
        .permissions()
        .mode();
    let _restore = ModeRestore(novel.clone(), orig);
    std::fs::set_permissions(&novel, std::fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = novel.join(".w3c10_probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        return;
    }

    // L493: read succeeds on 0o555 .novel/, atomic temp write fails.
    let err =
        mark_projection_status(&tmp.0, 123, 1).expect_err("readonly .novel must fail atomic write");
    assert!(!err.is_empty());
}

#[test]
fn w3c10_apply_with_corrupt_projection_status_sets_updated_false() {
    let tmp = TempRoot::new("w3c10-bad-proj");
    let target = tmp.0.join("book/c1.md");
    std::fs::write(&target, "alpha beta\n").expect("seed c1.md");
    let status_path = tmp
        .0
        .join(PROJECTION_STATUS_FILE.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::create_dir_all(status_path.parent().unwrap()).expect("mkdir .novel");
    std::fs::write(&status_path, "{bad").expect("write corrupt projection status");

    let noop_gate = |_path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L415: corrupt projection status leaves report.projection_status_updated == false without rolling back.
    let report = batch_replace_apply_with(
        &tmp.0,
        &["book/c1.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
    )
    .expect("apply must succeed even when projection status is corrupt");
    assert!(!report.projection_status_updated);
    assert_eq!(report.applied, vec!["book/c1.md".to_string()]);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "omega beta\n");
}

#[tokio::test]
async fn w4_batch_replace_api_scope_and_validation_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempRoot::new("w4-api-errors");
    let root_str = tmp.0.to_string_lossy().into_owned();
    let rule = ReplaceRule {
        find: "a".to_string(),
        replace: "b".to_string(),
        case_sensitive: true,
    };

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp");

    // 1) > MAX_FILES_PER_BATCH files rejected by both api::batch_replace_preview and apply
    let too_many: Vec<String> = (0..=MAX_FILES_PER_BATCH)
        .map(|i| format!("book/c{i}.md"))
        .collect();
    let err_prev_many =
        api::batch_replace_preview(root_str.clone(), too_many.clone(), rule.clone())
            .await
            .expect_err("too many files must fail preview");
    assert!(
        err_prev_many.contains("file limit")
            || err_prev_many.contains("200")
            || err_prev_many.contains("201"),
        "{err_prev_many}"
    );

    let err_apply_many = api::batch_replace_apply(root_str.clone(), too_many, rule.clone())
        .await
        .expect_err("too many files must fail apply");
    assert!(!err_apply_many.is_empty());

    // 2) Invalid relative path traversal rejected in assert_targets_within_scope
    let err_bad_rel = api::batch_replace_preview(
        root_str.clone(),
        vec!["../escape.md".to_string()],
        rule.clone(),
    )
    .await
    .expect_err("traversal must fail");
    assert!(!err_bad_rel.is_empty());

    let err_bad_rel_apply =
        api::batch_replace_apply(root_str.clone(), vec!["../escape.md".to_string()], rule)
            .await
            .expect_err("traversal apply must fail");
    assert!(!err_bad_rel_apply.is_empty());

    // 3) Inner batch_replace_preview error (empty find) propagates via api::batch_replace_preview
    let empty_rule = ReplaceRule {
        find: String::new(),
        replace: "b".to_string(),
        case_sensitive: true,
    };
    let err_empty_find =
        api::batch_replace_preview(root_str, vec!["book/c1.md".to_string()], empty_rule)
            .await
            .expect_err("empty find must fail preview");
    assert!(!err_empty_find.is_empty());
}
