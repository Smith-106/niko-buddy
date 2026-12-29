use super::*;

struct TempTree {
    root: PathBuf,
}

impl TempTree {
    fn new(tag: &str) -> TempTree {
        let mut root = std::env::temp_dir();
        root.push(format!(
            "nb-timemachine-{}-{}-{}",
            tag,
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join(".novel/snapshots")).expect("mkdir");
        TempTree { root }
    }

    fn write(&self, rel: &str, body: &str) {
        let p = abs(&self.root, rel);
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(p, body).expect("write");
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn fixture(tag: &str) -> TempTree {
    let t = TempTree::new(tag);
    let snap = ".novel/snapshots/ch-10-20";
    t.write(
        &format!("{}/status.json", snap),
        r#"{"currentChapter":10,"title":"旧标题"}"#,
    );
    t.write(
        &format!("{}/projection-status.json", snap),
        r#"{"projections":[{"id":"a","status":"ready"}]}"#,
    );
    t.write(
        &format!("{}/character-states.json", snap),
        r#"{"hero":{"mood":"平静"}}"#,
    );
    t.write(
        ".novel/status.json",
        r#"{"currentChapter":25,"title":"新标题"}"#,
    );
    t.write(
        ".novel/projection-status.json",
        r#"{"projections":[{"id":"a","status":"stale"}]}"#,
    );
    t.write(
        ".novel/character-states.json",
        r#"{"hero":{"mood":"焦躁"}}"#,
    );
    t
}

#[test]
fn chain_lists_snapshots_and_pages() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("chain");
    let chain = snapshot::snapshot_list_chain(&t.root, 0, 0);
    assert_eq!(chain.total, 1);
    assert_eq!(chain.points[0].id, "ch-10-20");
    assert_eq!(chain.points[0].chapter_span.as_deref(), Some("10-20"));
    assert!(chain.points[0].file_count >= 3);
    assert_eq!(chain.page_size, PAGE_SIZE);

    let empty = snapshot::snapshot_list_chain(&t.root, 5, 0);
    assert!(empty.points.is_empty());
    assert_eq!(empty.total, 1);
}

#[test]
fn preview_reports_field_level_diff() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("preview");
    let diff = snapshot::snapshot_preview_point(&t.root, "ch-10-20");
    assert!(diff
        .status_diff
        .iter()
        .any(|d| d.path == "title" && d.before.contains("旧标题") && d.after.contains("新标题")));
    assert!(diff
        .projection_status_diff
        .iter()
        .any(|d| d.path.contains("status")));
    assert_eq!(diff.world_state_diffs.len(), 1, "only characters exists");
    assert_eq!(diff.world_state_diffs[0].state, "characters");
    assert_ne!(
        diff.world_state_diffs[0].before_hash,
        diff.world_state_diffs[0].after_hash
    );
}

#[test]
fn restore_is_atomic() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("restore");
    let diff = snapshot::snapshot_preview_point(&t.root, "ch-10-20");
    let token = diff
        .confirm_token
        .expect("preview must issue a single-use confirm_token");
    let out = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token).expect("restore");
    assert_eq!(out.gate_decision, "allowed");
    assert!(!out.rolled_back);
    assert_eq!(out.restored.len(), 3);

    let status = std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("status");
    assert!(
        status.contains("旧标题"),
        "truth surface must come from the snapshot"
    );
    let chars =
        std::fs::read_to_string(abs(&t.root, ".novel/character-states.json")).expect("characters");
    assert!(chars.contains("平静"));

    // 落盘必须收尾干净：不留 .tmp / .bak。
    let leftover: Vec<String> = std::fs::read_dir(abs(&t.root, ".novel"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(TMP_SUFFIX) || n.ends_with(".bak"))
        .collect();
    assert!(
        leftover.is_empty(),
        "temp files must be cleaned: {:?}",
        leftover
    );
}

#[test]
fn restore_rolls_back_when_rename_fails() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("rollback");
    let token = snapshot::snapshot_preview_point(&t.root, "ch-10-20")
        .confirm_token
        .expect("preview token");
    // 让其中一个目标无法被 rename 覆盖：把它变成目录。
    let poisoned = abs(&t.root, PROJECTION_STATUS_FILE);
    std::fs::remove_file(&poisoned).expect("remove file");
    std::fs::create_dir_all(&poisoned).expect("make dir");
    std::fs::write(poisoned.join("keep"), b"x").expect("write child");

    let original = std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("status");
    let err = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token)
        .expect_err("restore must abort");
    assert!(err.contains("rolled back"), "unexpected error: {}", err);

    let after = std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("status");
    assert_eq!(
        original, after,
        "a failed restore must leave the truth surface untouched"
    );

    // 若前置目标此前不存在、本次新建后因后续 rename 失败触发回滚，也必须清理新建文件。
    let t2 = fixture("rollback-created");
    let status_path = abs(&t2.root, STATUS_FILE);
    std::fs::remove_file(&status_path).expect("remove status");
    let token2 = snapshot::snapshot_preview_point(&t2.root, "ch-10-20")
        .confirm_token
        .expect("preview token 2");
    let poisoned2 = abs(&t2.root, PROJECTION_STATUS_FILE);
    std::fs::remove_file(&poisoned2).expect("remove file");
    std::fs::create_dir_all(&poisoned2).expect("make dir");
    std::fs::write(poisoned2.join("keep"), b"x").expect("write child");
    let err2 = snapshot::snapshot_restore_atomic(&t2.root, "ch-10-20", &token2)
        .expect_err("restore must abort");
    assert!(err2.contains("rolled back"), "unexpected error: {err2}");
    assert!(
        !status_path.exists(),
        "rollback must remove targets that did not exist before restore"
    );
}

#[test]
fn restore_requires_confirmation_token() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("token");
    let err =
        snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", "  ").expect_err("must refuse");
    assert!(
        err.contains("confirmation token"),
        "unexpected error: {}",
        err
    );
}

#[test]
fn restore_rejects_forged_replayed_and_traversal_inputs() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("forged-token");
    crate::agent_gate::set_gate_project_root(
        std::fs::canonicalize(&t.root).unwrap_or_else(|_| t.root.clone()),
    );
    crate::agent_gate::__reset_state_for_test();

    // 1. 伪造 token（未经 preview 签发）不得伪造 GateActor::User，必须触发 GATE_REQUIRE_CONFIRM。
    let forged_err = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", "user-confirmed")
        .expect_err("forged token must require confirmation");
    assert!(
        forged_err.starts_with(crate::agent_gate::GATE_CONFIRM_PREFIX),
        "forged token must trigger GATE_REQUIRE_CONFIRM, got: {forged_err}"
    );
    let status_after_forged = std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("status");
    assert!(
        status_after_forged.contains("新标题"),
        "forged token must not modify status.json"
    );

    // 2. 合法 token 消费一次后不可重放。
    let token = snapshot::snapshot_preview_point(&t.root, "ch-10-20")
        .confirm_token
        .expect("preview token");
    snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token).expect("first restore succeeds");
    let replay_err = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token)
        .expect_err("replayed token must not bypass gate");
    assert!(
        replay_err.starts_with(crate::agent_gate::GATE_CONFIRM_PREFIX),
        "replayed token must trigger GATE_REQUIRE_CONFIRM, got: {replay_err}"
    );

    // 3. 穿越 / 保留名 snapshot_id 拒绝。
    for bad_id in ["../evil", "a/b", "CON", "ch-10-20."] {
        assert!(snapshot::snapshot_preview_point(&t.root, bad_id)
            .confirm_token
            .is_none());
        assert!(snapshot::snapshot_restore_atomic(&t.root, bad_id, "tok").is_err());
    }
}

#[test]
fn restore_calls_canon_verify() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("verify");
    // 放一个非法 zip，让既有 canon 校验命令**真实失败**，以此证明调用路径存在。
    t.write("backups/auto/broken.zip", "not a zip");
    let token = snapshot::snapshot_preview_point(&t.root, "ch-10-20")
        .confirm_token
        .expect("preview token");
    let restored = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token).expect("restore");
    assert!(restored.verify.is_none(), "core restore stays sync");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    let verify = rt.block_on(snapshot::verify_after_restore(&t.root));
    assert!(
        !verify.verified,
        "an invalid container must not verify: {}",
        verify.detail
    );
    assert!(
        verify.detail.contains("canon verify"),
        "the existing canon verify command must be the one that ran: {}",
        verify.detail
    );
}

#[test]
fn snapshot_commands_enforce_fs_scope() {
    let t = fixture("ipc-scope");
    let proj = t.root.to_string_lossy().to_string();

    let err_list = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(snapshot_list_chain(proj.clone(), None, None))
    })
    .expect_err("unregistered snapshot_list_chain must fail fs_scope");
    assert!(err_list.contains("FS_SCOPE_DENIED"), "got: {err_list}");

    let err_prev = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(snapshot_preview_point(proj.clone(), "ch-10-20".to_string()))
    })
    .expect_err("unregistered snapshot_preview_point must fail fs_scope");
    assert!(err_prev.contains("FS_SCOPE_DENIED"), "got: {err_prev}");

    let err_rest = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(snapshot_restore_atomic(
            proj,
            "ch-10-20".to_string(),
            "tok".to_string(),
        ))
    })
    .expect_err("unregistered snapshot_restore_atomic must fail fs_scope");
    assert!(err_rest.contains("FS_SCOPE_DENIED"), "got: {err_rest}");
}

#[test]
fn rollback_preserves_backup_and_reports_failure_when_rename_fails() {
    let t = fixture("rollback-preserve-bak");
    let target_dir_blocking_rename = t.root.join(".novel").join("blocked-target");
    std::fs::create_dir_all(&target_dir_blocking_rename).expect("mkdir target");
    std::fs::write(target_dir_blocking_rename.join("sentinel.txt"), "keep")
        .expect("write sentinel");

    let backup = t.root.join(".novel").join(".nb-snap-test.bak");
    let tmp = t.root.join(".novel").join(".nb-snap-test.tmp");
    std::fs::write(&backup, "original-bytes").expect("write bak");
    std::fs::write(&tmp, "staged-tmp").expect("write tmp");

    let tracker = AtomicRestoreTracker {
        restored: vec![".novel/blocked-target".to_string()],
        staged: vec![(target_dir_blocking_rename.clone(), backup.clone())],
        created_targets: Vec::new(),
        created_tmps: vec![tmp.clone()],
    };

    let failures = tracker.rollback();
    assert!(
        !failures.is_empty(),
        "rollback must report failure when rename onto target fails"
    );
    assert!(
        backup.exists(),
        "rollback failure must preserve .bak file instead of deleting it"
    );
    assert_eq!(
        std::fs::read_to_string(&backup).expect("read preserved bak"),
        "original-bytes"
    );
    assert!(
        !tmp.exists(),
        "temporary staging file should still be cleaned up"
    );
}

#[test]
fn restore_challenge_evicts_oldest_when_capacity_exceeded() {
    let _serial = crate::agent_gate::gate_test_serial();
    let synth_root = PathBuf::from("__w2c2_synth_challenge_root__");
    let first = issue_restore_challenge(&synth_root, "snap-0");
    // Ensure `first` is strictly oldest even when the loop runs within 1ms.
    if let Some(entry) = lock_recover(restore_challenges()).get_mut(&first) {
        entry.expires_at_ms = entry.expires_at_ms.saturating_sub(10_000);
    }
    let mut last = String::new();
    for i in 1..=(MAX_RESTORE_CHALLENGES + 4) {
        last = issue_restore_challenge(&synth_root, &format!("snap-{i}"));
    }
    {
        let map = lock_recover(restore_challenges());
        let synth_count = map
            .values()
            .filter(|c| c.canonical_root == synth_root)
            .count();
        assert!(synth_count <= MAX_RESTORE_CHALLENGES);
        assert!(map.len() <= MAX_RESTORE_CHALLENGES);
    }
    assert!(!consume_restore_challenge(&synth_root, "snap-0", &first));
    assert!(consume_restore_challenge(
        &synth_root,
        &format!("snap-{}", MAX_RESTORE_CHALLENGES + 4),
        &last
    ));
    assert!(!consume_restore_challenge(
        &synth_root,
        &format!("snap-{}", MAX_RESTORE_CHALLENGES + 4),
        &last
    ));
    lock_recover(restore_challenges()).retain(|_, c| c.canonical_root != synth_root);
}

#[test]
fn resolve_chain_helpers_cover_missing_file_tiebreak_and_span_branches() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = TempTree::new("resolve-edges");

    // 不存在的项目根
    let missing_root = t.root.join("does-not-exist");
    assert!(resolve_safe_snapshot_dir(&missing_root, "ch-1")
        .unwrap_err()
        .contains("failed to resolve project root"));

    // 项目根存在但缺失 .novel/snapshots
    let empty_proj = t.root.join("empty-proj");
    std::fs::create_dir_all(&empty_proj).unwrap();
    assert!(resolve_safe_snapshot_dir(&empty_proj, "ch-1")
        .unwrap_err()
        .contains("unknown snapshot"));

    // 快照不存在 & 快照 id 指向普通文件
    assert!(resolve_safe_snapshot_dir(&t.root, "missing-id")
        .unwrap_err()
        .contains("unknown snapshot"));
    t.write(".novel/snapshots/as-file", "not a dir");
    assert!(resolve_safe_snapshot_dir(&t.root, "as-file")
        .unwrap_err()
        .contains("unknown snapshot"));

    // chapter_span_from_id 边界
    assert_eq!(chapter_span_from_id("no-digits"), None);
    assert_eq!(chapter_span_from_id("ch7"), Some("7".to_string()));
    assert_eq!(chapter_span_from_id("ch-10-20"), Some("10-20".to_string()));

    // cmp_snapshot_meta_desc 相同时间戳按 id 升序稳定排序
    let m_a = SnapshotMeta {
        id: "alpha".to_string(),
        ts_ms: 1000,
        chapter_span: None,
        file_count: 0,
        size_bytes: 0,
    };
    let m_b = SnapshotMeta {
        id: "beta".to_string(),
        ts_ms: 1000,
        chapter_span: None,
        file_count: 0,
        size_bytes: 0,
    };
    assert_eq!(cmp_snapshot_meta_desc(&m_a, &m_b), std::cmp::Ordering::Less);

    // do_list_chain 跳过普通文件并统计子目录
    t.write(".novel/snapshots/ch-1/sub/a.json", "{}");
    let chain = snapshot::snapshot_list_chain(&t.root, 0, 50);
    assert_eq!(chain.total, 1);
    assert_eq!(chain.points[0].id, "ch-1");
    assert_eq!(chain.points[0].file_count, 1);
}

#[test]
fn preview_restore_and_tracker_cover_corrupt_empty_and_missing_backup_branches() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("corrupt-edges");

    // try_read_snapshot_json: 目录返回 Ok(None)，损坏 JSON 返回 Err
    let dir_as_json = t.root.join(".novel/snapshots/dir.json");
    std::fs::create_dir_all(&dir_as_json).unwrap();
    assert_eq!(try_read_snapshot_json(&dir_as_json).unwrap(), None);
    t.write(".novel/snapshots/bad.json", "{broken");
    assert!(
        try_read_snapshot_json(&t.root.join(".novel/snapshots/bad.json"))
            .unwrap_err()
            .contains("corrupt snapshot json")
    );

    // 预览损坏的 status.json / projection-status.json / world state 文件 -> confirm_token 为 None
    t.write(".novel/snapshots/bad-status/status.json", "{bad");
    assert!(snapshot::snapshot_preview_point(&t.root, "bad-status")
        .confirm_token
        .is_none());

    t.write(".novel/snapshots/bad-proj/status.json", "{}");
    t.write(".novel/snapshots/bad-proj/projection-status.json", "{bad");
    assert!(snapshot::snapshot_preview_point(&t.root, "bad-proj")
        .confirm_token
        .is_none());

    t.write(".novel/snapshots/bad-world/character-states.json", "{bad");
    assert!(snapshot::snapshot_preview_point(&t.root, "bad-world")
        .confirm_token
        .is_none());

    // 快照存在 world state 但现场文件缺失 -> 跳过该项 diff 且仍签发令牌
    t.write(".novel/snapshots/live-missing/character-states.json", "{}");
    std::fs::remove_file(abs(&t.root, ".novel/character-states.json")).unwrap();
    let live_miss_diff = snapshot::snapshot_preview_point(&t.root, "live-missing");
    assert!(live_miss_diff.confirm_token.is_some());
    assert!(live_miss_diff.world_state_diffs.is_empty());

    // 空快照目录拒绝恢复
    std::fs::create_dir_all(t.root.join(".novel/snapshots/empty-snap")).unwrap();
    let empty_tok = snapshot::snapshot_preview_point(&t.root, "empty-snap")
        .confirm_token
        .unwrap();
    assert!(
        snapshot::snapshot_restore_atomic(&t.root, "empty-snap", &empty_tok)
            .unwrap_err()
            .contains("contains no restorable state file")
    );

    // 预览签发令牌后再损坏快照文件 -> 拒绝恢复且不落盘
    let corrupt_tok = snapshot::snapshot_preview_point(&t.root, "ch-10-20")
        .confirm_token
        .unwrap();
    t.write(".novel/snapshots/ch-10-20/status.json", "{corrupt");
    assert!(
        snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &corrupt_tok)
            .unwrap_err()
            .contains("refusing to restore corrupt snapshot")
    );

    // write_unique_file_synced 遇到已存在文件应返回 Err
    let existing = t.root.join("exists.tmp");
    std::fs::write(&existing, b"a").unwrap();
    assert!(write_unique_file_synced(&existing, b"b").is_err());

    // apply_target 目标无父目录
    let mut empty_tracker = AtomicRestoreTracker::default();
    let seq = AtomicU64::new(0);
    assert!(empty_tracker
        .apply_target(&t.root, &existing, Path::new(""), 1, &seq)
        .unwrap_err()
        .contains("no parent"));

    // rollback 备份文件缺失分支
    let missing_bak_tracker = AtomicRestoreTracker {
        restored: Vec::new(),
        staged: vec![(
            t.root.join(".novel/target.json"),
            t.root.join(".novel/missing.bak"),
        )],
        created_targets: Vec::new(),
        created_tmps: Vec::new(),
    };
    let failures = missing_bak_tracker.rollback();
    assert_eq!(failures.len(), 1);
    assert!(failures[0].contains("backup missing or unsafe"));

    // verify_after_restore 无 backups/*.zip 时返回 verified=false
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let verify = rt.block_on(snapshot::verify_after_restore(&t.root));
    assert!(!verify.verified);
    assert!(verify.detail.contains("no canon export container found"));
}

#[cfg(unix)]
#[test]
fn unix_symlink_guards_reject_and_skip_symlinks() {
    use std::os::unix::fs::symlink;

    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("unix-symlinks");
    let external = t.root.join("external-dir");
    std::fs::create_dir_all(&external).unwrap();
    std::fs::write(external.join("status.json"), "{}").unwrap();

    // 符号链接快照目录被 resolve_safe_snapshot_dir 拒绝且被 do_list_chain 跳过
    let snap_link = t.root.join(".novel/snapshots/link-snap");
    symlink(&external, &snap_link).unwrap();
    assert!(resolve_safe_snapshot_dir(&t.root, "link-snap")
        .unwrap_err()
        .contains("symlink"));
    let chain = snapshot::snapshot_list_chain(&t.root, 0, 50);
    assert!(chain.points.iter().all(|p| p.id != "link-snap"));

    // 快照内部符号链接文件在 measure 中被跳过
    let inside_link = t.root.join(".novel/snapshots/ch-10-20/extra-link.json");
    symlink(external.join("status.json"), &inside_link).unwrap();
    let (count, _) = measure(&t.root.join(".novel/snapshots/ch-10-20"));
    assert_eq!(count, 3);

    // 恢复目标为符号链接被 apply_target 拒绝
    let target_link = t.root.join(".novel/sym-target.json");
    symlink(external.join("status.json"), &target_link).unwrap();
    let canonical_root = std::fs::canonicalize(&t.root).unwrap();
    let mut tracker = AtomicRestoreTracker::default();
    let seq = AtomicU64::new(0);
    assert!(tracker
        .apply_target(
            &canonical_root,
            &t.root.join(".novel/snapshots/ch-10-20/status.json"),
            &target_link,
            1,
            &seq,
        )
        .unwrap_err()
        .contains("symlink"));

    // backups 中的符号链接 zip 被 latest_canon_export 跳过
    let backups = t.root.join("backups");
    std::fs::create_dir_all(&backups).unwrap();
    let real_zip = external.join("real.zip");
    std::fs::write(&real_zip, b"zip").unwrap();
    symlink(&real_zip, backups.join("linked.zip")).unwrap();
    assert_eq!(latest_canon_export(&t.root), None);
}

#[tokio::test]
async fn snapshot_commands_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let p = "nonexistent-project".to_string();
    let list_err = snapshot_list_chain(p.clone(), None, None)
        .await
        .err()
        .unwrap_or_default();
    assert!(
        list_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "snapshot_list_chain unexpected error: {list_err:?}"
    );
    let preview_err = snapshot_preview_point(p.clone(), "ch-1-0".into())
        .await
        .err()
        .unwrap_or_default();
    assert!(
        preview_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "snapshot_preview_point unexpected error: {preview_err:?}"
    );
    let restore_err = snapshot_restore_atomic(p, "ch-1-0".into(), "tok".into())
        .await
        .err()
        .unwrap_or_default();
    assert!(
        restore_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "snapshot_restore_atomic unexpected error: {restore_err:?}"
    );
}

#[test]
fn snapshot_commands_happy_path_and_edge_branches() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let t = fixture("cmd-happy");
    let canon_root = std::fs::canonicalize(&t.root).unwrap_or_else(|_| t.root.clone());
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&t.root).expect("grant temp root");
    crate::agent_gate::set_gate_project_root(canon_root);
    crate::agent_gate::__reset_state_for_test();

    // 添加非法名称快照目录，覆盖 do_list_chain 的 validate_safe_single_segment 跳过分支。
    let _ = std::fs::create_dir_all(t.root.join(".novel/snapshots/CON"));
    // 添加 backups/ 子目录内普通非 zip 文件，覆盖 latest_canon_export 跳过分支。
    t.write("backups/notes.txt", "not a zip");

    let proj = t.root.to_string_lossy().to_string();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");

    rt.block_on(async move {
        let chain = snapshot_list_chain(proj.clone(), Some(0), Some(10))
            .await
            .expect("snapshot_list_chain happy path");
        assert!(chain.points.iter().any(|p| p.id == "ch-10-20"));
        assert!(chain.points.iter().all(|p| p.id != "CON"));

        let diff = snapshot_preview_point(proj.clone(), "ch-10-20".to_string())
            .await
            .expect("snapshot_preview_point happy path");
        let token = diff
            .confirm_token
            .expect("preview command must issue confirm_token");

        let outcome = snapshot_restore_atomic(proj, "ch-10-20".to_string(), token)
            .await
            .expect("snapshot_restore_atomic happy path");
        assert_eq!(outcome.gate_decision, "allowed");
        assert_eq!(outcome.restored.len(), 3);
        let verify = outcome.verify.expect("command must populate verify");
        assert!(!verify.verified);
    });
}

#[test]
fn wave3b_snapshot_timemachine_error_and_rollback_branches() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let t = fixture("w3b-errors");
    let canon_root = std::fs::canonicalize(&t.root).expect("canon root");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&t.root).expect("grant root");

    // 1. try_read_snapshot_json invalid UTF-8 bytes
    let bad_utf8 = t.root.join("bad-utf8.json");
    std::fs::write(&bad_utf8, [0xFFu8, 0xFEu8]).expect("write bad utf8");
    let utf8_err = try_read_snapshot_json(&bad_utf8).expect_err("invalid utf8 must err");
    assert!(utf8_err.contains("read snapshot json"), "{utf8_err}");

    // 2. AtomicRestoreTracker::apply_target: missing source, parent is file, target outside canonical_root
    let mut tracker = AtomicRestoreTracker::default();
    let seq = AtomicU64::new(0);
    let snap_src = t.root.join(".novel/snapshots/ch-10-20/status.json");

    let file_parent = t.root.join("blocker-file");
    std::fs::write(&file_parent, "x").expect("write blocker");
    assert!(tracker
        .apply_target(
            &canon_root,
            &snap_src,
            &file_parent.join("child.json"),
            1,
            &seq,
        )
        .is_err());

    assert!(tracker
        .apply_target(
            &canon_root,
            &t.root.join("no-such-source.json"),
            &t.root.join(".novel/fresh.json"),
            1,
            &seq,
        )
        .is_err());

    let other_root = t.root.join("other-root");
    std::fs::create_dir_all(&other_root).expect("mkdir other");
    let canon_other = std::fs::canonicalize(&other_root).expect("canon other");
    let outside_target = t.root.join("outside-target.json");
    let out_err = tracker
        .apply_target(&canon_other, &snap_src, &outside_target, 1, &seq)
        .expect_err("apply outside root must be rejected");
    assert!(out_err.contains("outside root"), "{out_err}");

    // 3. rollback & cleanup_staging_preserving error paths (dir where file expected)
    let dir_created = t.root.join("dir-as-created");
    let dir_bak = t.root.join("dir-as-bak");
    let dir_tmp = t.root.join("dir-as-tmp");
    let dir_live = t.root.join("dir-as-live");
    let good_bak = t.root.join("good.bak");
    std::fs::create_dir_all(&dir_created).expect("mkdir created");
    std::fs::create_dir_all(&dir_bak).expect("mkdir bak");
    std::fs::create_dir_all(&dir_tmp).expect("mkdir tmp");
    std::fs::create_dir_all(dir_live.join("keep")).expect("mkdir non-empty live");
    std::fs::write(&good_bak, "old").expect("write good bak");

    let fail_tracker = AtomicRestoreTracker {
        restored: Vec::new(),
        staged: vec![(t.root.join("x"), dir_bak), (dir_live, good_bak)],
        created_targets: vec![dir_created],
        created_tmps: vec![dir_tmp],
    };
    let failures = fail_tracker.rollback();
    assert!(
        failures.len() >= 2,
        "expected rollback failures: {failures:?}"
    );

    // 4. snapshot_preview_point rejects invalid snapshot_id; snapshot_restore_atomic propagates err
    let proj = t.root.to_string_lossy().to_string();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        assert!(snapshot_preview_point(proj.clone(), "../bad".into())
            .await
            .is_err());
        assert!(
            snapshot_restore_atomic(proj, "nonexistent-point".into(), "bad-tok".into())
                .await
                .is_err()
        );
    });

    // 5. Unix symlink backups/ directory skipped by latest_canon_export
    #[cfg(unix)]
    {
        let ext_backups = t.root.join("ext-backups");
        std::fs::create_dir_all(&ext_backups).expect("mkdir ext");
        let backups_link = t.root.join("backups");
        let _ = std::fs::remove_dir_all(&backups_link);
        std::os::unix::fs::symlink(&ext_backups, &backups_link).expect("symlink backups");
        assert_eq!(latest_canon_export(&t.root), None);
    }
}

#[test]
fn w3c_snapshot_deep_measure_rollback_and_verify_errors() {
    let t = fixture("w3c-tm");
    let canon_root = std::fs::canonicalize(&t.root).expect("canon root");
    let proj = t.root.to_string_lossy().into_owned();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");

    {
        let _serial = crate::tauri_test_harness::global_test_serial();
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&t.root).expect("grant root");

        // 1. measure respects MAX_TRAVERSAL_DEPTH limit.
        let deep_root = t.root.join("deep");
        let mut cur = deep_root.clone();
        for _ in 0..(MAX_TRAVERSAL_DEPTH + 2) {
            cur = cur.join("a");
        }
        std::fs::create_dir_all(&cur).expect("mkdir deep");
        std::fs::write(cur.join("leaf.txt"), "data").expect("write leaf");
        assert_eq!(measure(&deep_root), (0, 0));

        // 2. do_restore_atomic rolls back cleanly when target #2 rename fails (non-empty dir).
        let diff = rt
            .block_on(snapshot_preview_point(proj.clone(), "ch-10-20".into()))
            .expect("preview");
        let token = diff.confirm_token.expect("confirm token");
        let proj_status = t.root.join(".novel/projection-status.json");
        std::fs::remove_file(&proj_status).expect("rm projection-status file");
        std::fs::create_dir_all(proj_status.join("keep")).expect("mkdir blocker dir");
        let rb_err = do_restore_atomic(&t.root, "ch-10-20", &token)
            .expect_err("non-empty dir target must abort and roll back");
        assert!(rb_err.contains("rolled back"), "got: {rb_err}");
        let status_after =
            std::fs::read_to_string(t.root.join(".novel/status.json")).expect("read status");
        assert!(
            status_after.contains("新标题"),
            "status must roll back: {status_after}"
        );

        // 3. apply_target reports inspect error on embedded NUL target path.
        let mut tracker = AtomicRestoreTracker::default();
        let seq = AtomicU64::new(0);
        let snap_src = t.root.join(".novel/snapshots/ch-10-20/status.json");
        let nul_err = tracker
            .apply_target(
                &canon_root,
                &snap_src,
                &canon_root.join("bad\0target"),
                1,
                &seq,
            )
            .expect_err("NUL target must fail symlink_metadata");
        assert!(nul_err.contains("inspect target failed"), "got: {nul_err}");
    }

    // 4. verify_after_restore records error detail when canon_verify_export fails (app locked).
    t.write("backups/test.zip", "not-a-zip");
    rt.block_on(async {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let verify = verify_after_restore(&t.root).await;
        assert!(!verify.verified);
        assert!(
            verify.detail.contains("canon verify reported an error"),
            "got: {}",
            verify.detail
        );
    });

    // 5. Windows junctions rejected in resolve_safe_snapshot_dir, measure, and latest_canon_export.
    #[cfg(windows)]
    {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let ext = t.root.join("ext-target");
        std::fs::create_dir_all(&ext).expect("mkdir ext");
        std::fs::write(ext.join("ignored.zip"), "zip").expect("write ignored");
        let mk_junc = |link: &Path, target: &Path| {
            let st = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .status()
                .expect("mklink /J");
            assert!(st.success());
        };

        let snap_link = t.root.join(".novel").join("snapshots").join("sym-snap");
        mk_junc(&snap_link, &ext);
        let sym_err = resolve_safe_snapshot_dir(&t.root, "sym-snap")
            .expect_err("junction snapshot must be rejected");
        assert!(sym_err
            .to_ascii_lowercase()
            .contains("symlink or reparse point rejected"));
        let _ = std::fs::remove_dir(&snap_link);

        let meas_dir = t.root.join("meas-dir");
        std::fs::create_dir_all(&meas_dir).expect("mkdir meas");
        let meas_link = meas_dir.join("junc");
        mk_junc(&meas_link, &ext);
        assert_eq!(measure(&meas_dir), (0, 0));
        let _ = std::fs::remove_dir(&meas_link);

        let backups_dir = t.root.join("backups");
        let _ = std::fs::remove_file(backups_dir.join("test.zip"));
        let sub_link = backups_dir.join("sub-junc");
        mk_junc(&sub_link, &ext);
        assert_eq!(latest_canon_export(&t.root), None);
        let _ = std::fs::remove_dir(&sub_link);

        let _ = std::fs::remove_dir_all(&backups_dir);
        mk_junc(&backups_dir, &ext);
        assert_eq!(latest_canon_export(&t.root), None);
        let _ = std::fs::remove_dir(&backups_dir);
    }
}

/// Windows 只读目标文件回归单测：只读目标触发 `rename` 失败时必须返回 `rolled back`、
/// 逆序无损还原前置已写文件，且清理本次 `.tmp`/`.bak` 零孤儿残留（POSIX `rename(2)` 不受文件只读位阻断）。
#[cfg(windows)]
#[test]
fn restore_rolls_back_cleanly_when_readonly_target_rename_fails() {
    struct RestoreReadonly(PathBuf, std::fs::Permissions);
    impl Drop for RestoreReadonly {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, self.1.clone());
        }
    }

    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("rollback-readonly");
    let token = snapshot::snapshot_preview_point(&t.root, "ch-10-20")
        .confirm_token
        .expect("preview token");

    let original_status = std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("read status");
    let original_proj =
        std::fs::read_to_string(abs(&t.root, PROJECTION_STATUS_FILE)).expect("read projection");

    let readonly_target = abs(&t.root, PROJECTION_STATUS_FILE);
    let orig_perms = std::fs::metadata(&readonly_target)
        .expect("meta")
        .permissions();
    let mut ro_perms = orig_perms.clone();
    ro_perms.set_readonly(true);
    std::fs::set_permissions(&readonly_target, ro_perms).expect("set readonly");
    let _restore = RestoreReadonly(readonly_target, orig_perms);

    let err = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token)
        .expect_err("readonly target rename failure must abort and roll back");
    assert!(err.contains("rolled back"), "unexpected error: {err}");

    let status_after =
        std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("read status after rollback");
    assert_eq!(
        status_after, original_status,
        "前置已覆盖的 status.json 必须无损还原"
    );
    let proj_after = std::fs::read_to_string(abs(&t.root, PROJECTION_STATUS_FILE))
        .expect("read projection after rollback");
    assert_eq!(proj_after, original_proj, "只读目标文件本身不得被部分改写");

    let leftover: Vec<String> = std::fs::read_dir(abs(&t.root, ".novel"))
        .expect("read .novel")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(TMP_SUFFIX) || n.ends_with(".bak"))
        .collect();
    assert!(
        leftover.is_empty(),
        "回滚后不得遗留任何 .tmp / .bak 孤儿文件：{leftover:?}"
    );
}

/// 跨平台（含 Linux CI）rename 失败原子回滚单测：将第二目标替换为非空目录使 `rename(&tmp, target)`
/// 稳定失败（Linux `EISDIR` / Windows `AccessDenied`），验证前置已覆盖的 `status.json` 完整回滚且零孤儿 `.tmp`/`.bak`。
#[test]
fn restore_rolls_back_cleanly_when_target_replaced_by_non_empty_directory() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = fixture("rollback-dir-target");
    let token = snapshot::snapshot_preview_point(&t.root, "ch-10-20")
        .confirm_token
        .expect("preview token");

    let original_status = std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("read status");
    let blocking_dir = abs(&t.root, PROJECTION_STATUS_FILE);
    std::fs::remove_file(&blocking_dir).expect("remove projection file");
    std::fs::create_dir_all(&blocking_dir).expect("mkdir blocking dir");
    std::fs::write(blocking_dir.join("keep.txt"), "blocker").expect("write blocker");

    let err = snapshot::snapshot_restore_atomic(&t.root, "ch-10-20", &token)
        .expect_err("renaming temp file onto non-empty directory must fail and roll back");
    assert!(
        err.contains("rename failed") && err.contains("rolled back"),
        "unexpected error: {err}"
    );

    let status_after =
        std::fs::read_to_string(abs(&t.root, STATUS_FILE)).expect("read status after rollback");
    assert_eq!(
        status_after, original_status,
        "前置已覆盖的 status.json 必须无损还原"
    );

    let leftover: Vec<String> = std::fs::read_dir(abs(&t.root, ".novel"))
        .expect("read .novel")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(TMP_SUFFIX) || n.ends_with(".bak"))
        .collect();
    assert!(
        leftover.is_empty(),
        "回滚后不得遗留任何 .tmp / .bak 孤儿文件：{leftover:?}"
    );
}

/// Phase 3 Wave 3C 域容器白名单 + 旧独立文件兼容单测：
/// 验证新 4 个域容器（characters/plot/ledgers/summaries-store.json）能被预览与原子恢复，
/// 同时旧独立备份文件（character-states.json 等）依然向后兼容。
#[test]
fn preview_and_restore_cover_all_four_domain_containers_and_legacy_fallback() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = TempTree::new("domain-containers");
    let snap = ".novel/snapshots/ch-20-30";

    t.write(&format!("{}/status.json", snap), r#"{"currentChapter":20}"#);
    t.write(
        &format!("{}/characters-store.json", snap),
        r#"{"version":1,"domain":"characters","characterStates":{"characters":[{"characterName":"旧林默"}]}}"#,
    );
    t.write(
        &format!("{}/plot-store.json", snap),
        r#"{"version":1,"domain":"plot","foreshadowing":{"items":[{"name":"旧玉佩"}]}}"#,
    );
    t.write(
        &format!("{}/ledgers-store.json", snap),
        r#"{"version":1,"domain":"ledgers","resourceLedger":{"entries":[{"item":"旧寒铁剑"}]}}"#,
    );
    t.write(
        &format!("{}/summaries-store.json", snap),
        r#"{"version":1,"domain":"summaries","chapterSummaries":{"entries":[{"chapter":20,"happened":"旧摘要"}]}}"#,
    );
    // 同时放一份旧独立文件验证兼容恢复
    t.write(
        &format!("{}/character-states.json", snap),
        r#"{"characters":[{"characterName":"兼容旧文件"}]}"#,
    );

    t.write(".novel/status.json", r#"{"currentChapter":30}"#);
    t.write(
        ".novel/characters-store.json",
        r#"{"version":1,"domain":"characters","characterStates":{"characters":[{"characterName":"新林默"}]}}"#,
    );
    t.write(
        ".novel/plot-store.json",
        r#"{"version":1,"domain":"plot","foreshadowing":{"items":[{"name":"新玉佩"}]}}"#,
    );
    t.write(
        ".novel/ledgers-store.json",
        r#"{"version":1,"domain":"ledgers","resourceLedger":{"entries":[{"item":"新寒铁剑"}]}}"#,
    );
    t.write(
        ".novel/summaries-store.json",
        r#"{"version":1,"domain":"summaries","chapterSummaries":{"entries":[{"chapter":30,"happened":"新摘要"}]}}"#,
    );

    let diff = snapshot::snapshot_preview_point(&t.root, "ch-20-30");
    let diff_states: Vec<&str> = diff
        .world_state_diffs
        .iter()
        .map(|d| d.state.as_str())
        .collect();
    assert!(
        diff_states.contains(&"characters"),
        "diff_states={diff_states:?}"
    );
    assert!(
        diff_states.contains(&"foreshadowing"),
        "diff_states={diff_states:?}"
    );
    assert!(
        diff_states.contains(&"ledgers"),
        "diff_states={diff_states:?}"
    );
    assert!(
        diff_states.contains(&"summaries"),
        "diff_states={diff_states:?}"
    );

    let token = diff
        .confirm_token
        .expect("preview must issue confirm_token");
    let out = snapshot::snapshot_restore_atomic(&t.root, "ch-20-30", &token).expect("restore");
    assert_eq!(out.gate_decision, "allowed");
    assert!(!out.rolled_back);
    assert_eq!(out.restored.len(), 6);

    assert!(
        std::fs::read_to_string(abs(&t.root, ".novel/characters-store.json"))
            .unwrap()
            .contains("旧林默")
    );
    assert!(
        std::fs::read_to_string(abs(&t.root, ".novel/plot-store.json"))
            .unwrap()
            .contains("旧玉佩")
    );
    assert!(
        std::fs::read_to_string(abs(&t.root, ".novel/ledgers-store.json"))
            .unwrap()
            .contains("旧寒铁剑")
    );
    assert!(
        std::fs::read_to_string(abs(&t.root, ".novel/summaries-store.json"))
            .unwrap()
            .contains("旧摘要")
    );
    assert!(
        std::fs::read_to_string(abs(&t.root, ".novel/character-states.json"))
            .unwrap()
            .contains("兼容旧文件")
    );
}
