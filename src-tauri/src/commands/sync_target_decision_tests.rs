use super::*;

fn temp_dir(tag: &str) -> PathBuf {
    let base = std::env::temp_dir().join(format!(
        "qm-g2b-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&base).expect("temp dir");
    base
}

fn journal_entry(manifest_id: &str, revision: u64, direction: &str, ts: &str) -> SyncJournalEntry {
    SyncJournalEntry {
        manifest_id: manifest_id.to_string(),
        revision,
        device_id: "device-a".to_string(),
        direction: direction.to_string(),
        ts: ts.to_string(),
        content_hash: "a".repeat(64),
        base_rev: None,
        base_content_hash: None,
    }
}

#[test]
fn pick_choice_parses_strictly_and_falls_back() {
    assert_eq!(
        PickChoice::parse_strict(PICK_MINE),
        Ok(PickChoice::PickMine)
    );
    assert_eq!(
        PickChoice::parse_strict(PICK_THEIRS),
        Ok(PickChoice::PickTheirs)
    );
    assert_eq!(
        PickChoice::parse_strict(PICK_KEEP_BOTH),
        Ok(PickChoice::KeepBoth)
    );
    assert!(PickChoice::parse_strict("overwrite").is_err());
    // 未知值一律回落「保留两者」——绝不升级成覆盖。
    assert_eq!(PickChoice::parse_lenient("overwrite"), PickChoice::KeepBoth);
    assert!(!PickChoice::PickMine.allowed_without_base());
    assert!(PickChoice::KeepBoth.allowed_without_base());
}

#[test]
fn three_way_classification_covers_both_changed_and_no_base() {
    let base = b"base";
    let mine = b"mine";
    let theirs = b"theirs";
    // 无 base → 不可选，只能 keep_both。
    let no_base = diff_item("a.md", false, None, Some(mine), Some(theirs));
    assert_eq!(no_base.status, DIFF_NO_BASE);
    assert!(!no_base.pickable);
    assert_eq!(no_base.choices, vec![PICK_KEEP_BOTH.to_string()]);
    assert_eq!(no_base.default_decision, PICK_KEEP_BOTH);
    // 双改 → 三选一。
    let both = diff_item("a.md", true, Some(base), Some(mine), Some(theirs));
    assert_eq!(both.status, DIFF_BOTH_CHANGED);
    assert!(both.pickable);
    assert_eq!(
        both.choices,
        vec![
            PICK_MINE.to_string(),
            PICK_THEIRS.to_string(),
            PICK_KEEP_BOTH.to_string()
        ]
    );
    // 单侧变化 → 不需要逐项裁决。
    assert_eq!(
        diff_item("a.md", true, Some(base), Some(mine), Some(base)).status,
        DIFF_MINE_ONLY
    );
    assert_eq!(
        diff_item("a.md", true, Some(base), Some(base), Some(theirs)).status,
        DIFF_THEIRS_ONLY
    );
    assert_eq!(
        diff_item("a.md", true, Some(base), Some(base), Some(base)).status,
        DIFF_UNCHANGED
    );
    assert_eq!(
        diff_item("a.md", true, Some(base), Some(mine), Some(mine)).status,
        DIFF_BOTH_SAME
    );
}

#[test]
fn decide_pull_items_only_expands_keep_both() {
    // Apply / RefuseStale 没有「选哪侧」的问题 → 空清单。
    let apply = PullDecision::Apply;
    assert!(decide_pull_items(&apply, true, None, None, None)
        .expect("items")
        .is_empty());
    let stale = PullDecision::RefuseStale {
        local: 3,
        remote: 2,
    };
    assert!(decide_pull_items(&stale, true, None, None, None)
        .expect("items")
        .is_empty());
    // KeepBoth 才展开（无目录 → 空清单但走的是 diff 路径，不 panic）。
    let keep = PullDecision::KeepBoth {
        conflict_name: ".conflict-device-b-20261102120000".to_string(),
    };
    assert!(decide_pull_items(&keep, false, None, None, None)
        .expect("items")
        .is_empty());
}

#[test]
fn diff_trees_marks_pickable_only_when_three_sides_known() {
    let root = temp_dir("diff");
    let base = root.join("base");
    let mine = root.join("mine");
    let theirs = root.join("theirs");
    for dir in [&base, &mine, &theirs] {
        fs::create_dir_all(dir).expect("dir");
    }
    fs::write(base.join("a.md"), b"base").expect("w");
    fs::write(mine.join("a.md"), b"mine").expect("w");
    fs::write(theirs.join("a.md"), b"theirs").expect("w");
    let items = diff_trees(true, Some(&base), Some(&mine), Some(&theirs)).expect("diff");
    assert_eq!(items.len(), 1);
    assert!(items[0].pickable);
    // 缺 base 内容 → 全部降级为「不可选」。
    let no_base = diff_trees(false, None, Some(&mine), Some(&theirs)).expect("diff");
    assert!(!no_base[0].pickable);
    assert_eq!(no_base[0].status, DIFF_NO_BASE);
    // 缺 mine 侧 → 不可选（缺侧时任何自动选择都可能是隐式覆盖）。
    let no_mine = diff_trees(true, Some(&base), None, Some(&theirs)).expect("diff");
    assert!(!no_mine[0].pickable);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn apply_requires_actor_and_refuses_pick_without_base() {
    let root = temp_dir("apply");
    let manifest = "demo";
    let ts = "20261102120000";
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-2")).expect("dir");
    fs::create_dir_all(root.join(".novel/.conflict-device-b-20261102120000")).expect("dir");
    fs::write(
        root.join(".novel/snapshots/remote-demo-rev-2/a.md"),
        b"mine",
    )
    .expect("w");
    fs::write(
        root.join(".novel/.conflict-device-b-20261102120000/a.md"),
        b"theirs",
    )
    .expect("w");
    // 无 base 指针的批次：pick_theirs 一律记 error（无 base 禁覆盖）。
    let refused = apply_item_decisions_impl(
        &root,
        manifest,
        2,
        "conflict",
        ts,
        "device-b",
        "niko",
        &[SyncItemDecisionRequest {
            path: "a.md".to_string(),
            decision: PICK_THEIRS.to_string(),
        }],
        "2026-11-02T12:00:01Z",
    )
    .expect("apply");
    assert_eq!(refused[0].status, ITEM_STATUS_ERROR);
    // 无 actor → 整次拒绝（显式用户动作是硬前置）。
    assert!(apply_item_decisions_impl(
        &root,
        manifest,
        2,
        "conflict",
        ts,
        "device-b",
        "  ",
        &[SyncItemDecisionRequest {
            path: "a.md".to_string(),
            decision: PICK_KEEP_BOTH.to_string(),
        }],
        "2026-11-02T12:00:01Z",
    )
    .is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn apply_writes_resolution_and_journals_decision() {
    let root = temp_dir("land");
    let manifest = "demo";
    let ts = "20261102130000";
    // 基线态（base 指针来源）+ 本地快照 + 冲突副本。
    append_journal(
        &root,
        &SyncJournalEntry {
            base_rev: Some(0),
            base_content_hash: None,
            ..journal_entry(manifest, 1, "push", "20261102100000")
        },
    )
    .expect("journal");
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-1")).expect("base dir");
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-2")).expect("dir");
    fs::create_dir_all(root.join(".novel/.conflict-device-b-20261102130000")).expect("dir");
    fs::write(
        root.join(".novel/snapshots/remote-demo-rev-2/a.md"),
        b"mine",
    )
    .expect("w");
    fs::write(
        root.join(".novel/.conflict-device-b-20261102130000/a.md"),
        b"theirs",
    )
    .expect("w");
    append_journal(
        &root,
        &SyncJournalEntry {
            base_rev: Some(1),
            base_content_hash: Some("a".repeat(64)),
            ..journal_entry(manifest, 2, "conflict", ts)
        },
    )
    .expect("journal");
    let results = apply_item_decisions_impl(
        &root,
        manifest,
        2,
        "conflict",
        ts,
        "device-b",
        "niko",
        &[
            SyncItemDecisionRequest {
                path: "a.md".to_string(),
                decision: PICK_THEIRS.to_string(),
            },
            // 故意失败项（不存在的路径）——不得影响上一项。
            SyncItemDecisionRequest {
                path: "missing.md".to_string(),
                decision: PICK_MINE.to_string(),
            },
            SyncItemDecisionRequest {
                path: "../escape.md".to_string(),
                decision: PICK_MINE.to_string(),
            },
        ],
        "2026-11-02T13:00:01Z",
    )
    .expect("apply");
    assert_eq!(results[0].status, ITEM_STATUS_APPLIED);
    assert_eq!(results[1].status, ITEM_STATUS_ERROR);
    assert_eq!(results[2].status, ITEM_STATUS_ERROR);
    let landed = root
        .join(".novel/resolutions")
        .join(sanitize_batch_token(&batch_id_of(manifest, ts, "conflict")))
        .join("a.md");
    assert_eq!(fs::read(&landed).expect("read"), b"theirs");
    let records = read_item_journal(&root);
    assert_eq!(records.len(), 3);
    assert_eq!(records[0].actor.as_deref(), Some("niko"));
    assert_eq!(
        records[0].decided_at.as_deref(),
        Some("2026-11-02T13:00:01Z")
    );
    assert_eq!(records[0].decision.as_deref(), Some(PICK_THEIRS));
    fs::remove_dir_all(&root).ok();
}

#[test]
fn batches_expose_base_pointers_and_items() {
    let root = temp_dir("batches");
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-2")).expect("base dir");
    append_journal(
        &root,
        &SyncJournalEntry {
            base_rev: Some(2),
            base_content_hash: Some("b".repeat(64)),
            ..journal_entry("demo", 3, "push", "20261102140000")
        },
    )
    .expect("journal");
    append_item_journal(
        &root,
        &SyncItemRecord {
            batch_id: batch_id_of("demo", "20261102140000", "push"),
            manifest_id: "demo".to_string(),
            revision: 3,
            direction: "push".to_string(),
            ts: "20261102140000".to_string(),
            device_id: "device-a".to_string(),
            path: "backup.zip".to_string(),
            status: ITEM_STATUS_APPLIED.to_string(),
            duration_ms: 12,
            error: None,
            decision: None,
            actor: None,
            decided_at: None,
        },
    )
    .expect("item journal");
    let batches = batches_impl(&root, 10).expect("batches");
    assert_eq!(batches.len(), 1);
    assert!(batches[0].base_available);
    assert_eq!(batches[0].base_rev, Some(2));
    assert_eq!(batches[0].items.len(), 1);
    assert_eq!(batches[0].items[0].path, "backup.zip");
    assert_eq!(batches[0].items[0].duration_ms, 12);
    // 老批次（无 base 字段）→ 无 base，不迁移、不重写。
    append_journal(&root, &journal_entry("demo", 4, "push", "20261102150000")).expect("journal");
    let batches = batches_impl(&root, 10).expect("batches");
    assert_eq!(batches.len(), 2);
    assert!(!batches[1].base_available);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn batch_ids_carry_direction_so_push_and_pull_never_collide() {
    // F-002 回归：同一 timestamp 下 push / pull 必须是两条不同批次。
    let push = batch_id_of("demo", "20261102160000", "push");
    let pull = batch_id_of("demo", "20261102160000", "pull");
    let refused = batch_id_of("demo", "20261102160000", "refused");
    assert_ne!(push, pull);
    assert_ne!(push, refused);
    assert_ne!(pull, refused);
    assert_eq!(push, "demo@20261102160000@push");
    assert_eq!(pull, "demo@20261102160000@pull");
}

#[test]
fn batches_from_the_same_timestamp_stay_separate_and_keep_their_own_items() {
    // F-002 回归（行为面）：同 ts 的 push + pull 两条 journal 行 → 两条批次，
    // 各自只挂自己方向的逐项记录，且 batch_id 互不相同（前端 key 不撞键）。
    let root = temp_dir("direction-batches");
    let ts = "20261102161000";
    append_journal(&root, &journal_entry("demo", 1, "push", ts)).expect("push journal");
    append_journal(&root, &journal_entry("demo", 1, "pull", ts)).expect("pull journal");
    for (direction, path) in [("push", "backup.zip"), ("pull", "manifest.json")] {
        append_item_journal(
            &root,
            &SyncItemRecord {
                batch_id: batch_id_of("demo", ts, direction),
                manifest_id: "demo".to_string(),
                revision: 1,
                direction: direction.to_string(),
                ts: ts.to_string(),
                device_id: "device-a".to_string(),
                path: path.to_string(),
                status: ITEM_STATUS_APPLIED.to_string(),
                duration_ms: 1,
                error: None,
                decision: None,
                actor: None,
                decided_at: None,
            },
        )
        .expect("item journal");
    }
    let batches = batches_impl(&root, 10).expect("batches");
    assert_eq!(batches.len(), 2);
    assert_ne!(batches[0].batch_id, batches[1].batch_id);
    let push_batch = batches
        .iter()
        .find(|b| b.direction == "push")
        .expect("push batch");
    let pull_batch = batches
        .iter()
        .find(|b| b.direction == "pull")
        .expect("pull batch");
    assert_eq!(push_batch.items.len(), 1);
    assert_eq!(push_batch.items[0].path, "backup.zip");
    assert_eq!(pull_batch.items.len(), 1);
    assert_eq!(pull_batch.items[0].path, "manifest.json");
    // 传输 journal 里同一批次键最多出现一次。
    let journal = read_journal(&root);
    let keys: Vec<String> = journal
        .iter()
        .map(|entry| batch_id_of(&entry.manifest_id, &entry.ts, &entry.direction))
        .collect();
    let mut unique = keys.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(
        unique.len(),
        keys.len(),
        "batch keys must be unique: {keys:?}"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn refused_batches_report_refused_not_keep_both() {
    // F-003 回归：RefuseStale（direction=refused）不得被映射成 keep_both。
    let root = temp_dir("refused-status");
    let ts = "20261102162000";
    append_journal(&root, &journal_entry("demo", 3, "refused", ts)).expect("journal");
    append_item_journal(
        &root,
        &SyncItemRecord {
            batch_id: batch_id_of("demo", ts, "refused"),
            manifest_id: "demo".to_string(),
            revision: 3,
            direction: "refused".to_string(),
            ts: ts.to_string(),
            device_id: "device-a".to_string(),
            path: "manifest.json".to_string(),
            status: ITEM_STATUS_REFUSED.to_string(),
            duration_ms: 1,
            error: None,
            decision: None,
            actor: None,
            decided_at: None,
        },
    )
    .expect("item journal");
    let batches = batches_impl(&root, 10).expect("batches");
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].direction, "refused");
    assert_eq!(batches[0].status, ITEM_STATUS_REFUSED);
    assert_ne!(batches[0].status, ITEM_STATUS_KEEP_BOTH);
    // 从未创建冲突副本目录 → 三路明细不成立，theirs_root 必须为 None。
    assert!(batches[0].theirs_root.is_none());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn base_pointer_without_base_dir_is_not_usable() {
    // F-004 回归：journal 有 base 指针但 base 快照目录不存在（纯 push 工作流 /
    // 目录被清理）→ 门禁必须与展示侧同判：pick_* 一律 error。
    let root = temp_dir("base-dir-missing");
    let ts = "20261102163000";
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-3")).expect("mine dir");
    fs::create_dir_all(root.join(".novel/.conflict-device-b-20261102163000")).expect("theirs dir");
    fs::write(
        root.join(".novel/snapshots/remote-demo-rev-3/a.md"),
        b"mine",
    )
    .expect("w");
    fs::write(
        root.join(".novel/.conflict-device-b-20261102163000/a.md"),
        b"theirs",
    )
    .expect("w");
    append_journal(
        &root,
        &SyncJournalEntry {
            base_rev: Some(2),
            base_content_hash: Some("a".repeat(64)),
            ..journal_entry("demo", 3, "conflict", ts)
        },
    )
    .expect("journal");
    // 展示侧：base_available = false（目录不在）。
    let batches = batches_impl(&root, 10).expect("batches");
    assert_eq!(batches.len(), 1);
    assert!(!batches[0].base_available);
    // 写入门禁：同一判据 → pick_theirs 被拒（不是静默落盘）。
    let results = apply_item_decisions_impl(
        &root,
        "demo",
        3,
        "conflict",
        ts,
        "device-b",
        "niko",
        &[SyncItemDecisionRequest {
            path: "a.md".to_string(),
            decision: PICK_THEIRS.to_string(),
        }],
        "2026-11-02T16:30:01Z",
    )
    .expect("apply");
    assert_eq!(results[0].status, ITEM_STATUS_ERROR);
    assert!(results[0].output_path.is_none());
    assert!(!root
        .join(".novel/resolutions")
        .join(sanitize_batch_token(&batch_id_of("demo", ts, "conflict")))
        .join("a.md")
        .exists());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn validate_config_enforces_https_userinfo_control_chars_and_root_segments() {
    let base = SyncConfig {
        endpoint: "https://dav.example.com/webdav".to_string(),
        root: "niko-buddy/backups".to_string(),
        credential_ref: "nb:webdav:proj-1".to_string(),
        enabled: true,
    };
    validate_config(&base).expect("https remote endpoint should pass");

    // AUD-S02: 拒绝回环、内网、云元数据、本地保留域名与明文 http:// 端点。
    for blocked in [
        "http://127.0.0.1:8792",
        "http://localhost:8080/dav",
        "http://[::1]:8080/dav",
        "https://127.0.0.1:8792/dav",
        "https://localhost/dav",
        "https://[::1]/dav",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/dav",
        "https://192.168.1.10/dav",
        "https://[::ffff:127.0.0.1]/dav",
        "https://nas.local/dav",
        "https://metadata.internal/dav",
    ] {
        assert!(
            validate_config(&SyncConfig {
                endpoint: blocked.to_string(),
                ..base.clone()
            })
            .is_err(),
            "blocked/SSRF endpoint must be rejected: {blocked}"
        );
    }

    // AUD-S02: 仅接受 nb:webdav:<account> 凭据域，拒绝跨凭据域复用。
    for cross_domain in [
        "nb:github:acct1",
        "nb:mcp-server:primary",
        "nb:other:acct1",
        "",
    ] {
        assert!(
            validate_config(&SyncConfig {
                credential_ref: cross_domain.to_string(),
                ..base.clone()
            })
            .is_err(),
            "cross-domain credential_ref must be rejected: {cross_domain:?}"
        );
    }

    // 非 loopback 拒绝 http://。
    let non_loopback_err = validate_config(&SyncConfig {
        endpoint: "http://dav.example.com/webdav".to_string(),
        ..base.clone()
    })
    .expect_err("non-loopback http must be rejected");
    assert!(non_loopback_err.contains("https://"), "{non_loopback_err}");

    // userinfo 与 query 绝不能在报错中回显。
    let userinfo_err = validate_config(&SyncConfig {
        endpoint: "https://alice:hunter2-secret@dav.example.com/dav?sig=query-secret".to_string(),
        ..base.clone()
    })
    .expect_err("userinfo must be rejected");
    assert!(!userinfo_err.contains("hunter2-secret"), "{userinfo_err}");
    assert!(!userinfo_err.contains("query-secret"), "{userinfo_err}");
    assert!(userinfo_err.contains("***@"), "{userinfo_err}");

    // 含空白/控制字符 URL 必须拒绝。
    for bad_ep in [
        "https://dav.example.com/a\r\nb",
        "https://dav.example.com/a\tb",
        "https://dav.example.com/a b",
        "https://dav.example.com/a\0b",
        "https:///missing-host",
        "https://:443/missing-host",
    ] {
        assert!(
            validate_config(&SyncConfig {
                endpoint: bad_ep.to_string(),
                ..base.clone()
            })
            .is_err(),
            "bad endpoint must be rejected: {bad_ep:?}"
        );
    }

    // root 含 \、:、控制字符、前导 /、空段、. / ..、尾点、保留名均拒绝。
    for bad_root in [
        r"a\b",
        "a:b",
        "a\nb",
        "/leading",
        "a//b",
        "a/./b",
        "a/../b",
        "a/CON",
        "a/trailing.",
        "a/trailing ",
    ] {
        assert!(
            validate_config(&SyncConfig {
                root: bad_root.to_string(),
                ..base.clone()
            })
            .is_err(),
            "bad root must be rejected: {bad_root:?}"
        );
    }
}

#[test]
fn apply_item_decisions_rejects_bad_manifest_id_and_symlink_ancestors() {
    let root = temp_dir("guard-manifest-symlink");
    let ts = "20261102170000";

    // 非法 manifest_id 在入口即拒绝。
    for bad_id in ["../x", "a/b", "CON", "id.", "id ", "bad\nid"] {
        assert!(
            apply_item_decisions_impl(
                &root,
                bad_id,
                1,
                "conflict",
                ts,
                "device-b",
                "niko",
                &[SyncItemDecisionRequest {
                    path: "a.md".to_string(),
                    decision: PICK_KEEP_BOTH.to_string(),
                }],
                "2026-11-02T17:00:01Z",
            )
            .is_err(),
            "malicious manifest_id must be rejected: {bad_id:?}"
        );
    }

    // assert_safe_relative_path 拒绝保留名、控制字符、冒号、尾点/空格。
    for bad_rel in [
        "CON.md",
        "sub/NUL",
        "a:b.md",
        "sub/file.",
        "sub/file ",
        "a\nb",
    ] {
        assert!(
            assert_safe_relative_path(bad_rel).is_err(),
            "bad relative path must be rejected: {bad_rel:?}"
        );
    }

    // apply_single_item 拒绝 .novel/resolutions 祖先符号链接并阻止写盘逃逸。
    let outside = temp_dir("guard-manifest-outside");
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-1")).expect("base dir");
    fs::create_dir_all(root.join(".novel/snapshots/remote-demo-rev-2")).expect("mine dir");
    fs::create_dir_all(root.join(".novel/.conflict-device-b-20261102170000")).expect("theirs dir");
    fs::write(
        root.join(".novel/.conflict-device-b-20261102170000/a.md"),
        b"theirs-payload",
    )
    .expect("w");
    append_journal(
        &root,
        &SyncJournalEntry {
            base_rev: Some(1),
            base_content_hash: Some("a".repeat(64)),
            ..journal_entry("demo", 2, "conflict", ts)
        },
    )
    .expect("journal");

    let res_link = root.join(".novel/resolutions");
    let linked = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &res_link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(&outside, &res_link).is_ok()
                || std::process::Command::new("cmd")
                    .args([
                        "/c",
                        "mklink",
                        "/J",
                        &res_link.to_string_lossy(),
                        &outside.to_string_lossy(),
                    ])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        }
    };
    if linked {
        let results = apply_item_decisions_impl(
            &root,
            "demo",
            2,
            "conflict",
            ts,
            "device-b",
            "niko",
            &[SyncItemDecisionRequest {
                path: "a.md".to_string(),
                decision: PICK_THEIRS.to_string(),
            }],
            "2026-11-02T17:00:01Z",
        )
        .expect("apply returns item-level error");
        assert_eq!(results[0].status, ITEM_STATUS_ERROR);
        let _ = fs::remove_dir(&res_link);
    }

    fs::remove_dir_all(&outside).ok();
    fs::remove_dir_all(&root).ok();
}

#[test]
fn try_read_journal_and_diff_read_optional_fail_closed_on_corruption() {
    let root = temp_dir("fail-closed-journal-and-diff");
    // Missing journal -> Ok(empty)
    assert!(try_read_journal(&root).unwrap().is_empty());
    assert!(try_read_item_journal(&root).unwrap().is_empty());
    assert_eq!(try_local_state(&root, "demo").unwrap().revision, 0);

    // Corrupt journal line must fail closed rather than resetting revision to 0
    let jpath = journal_path(&root);
    fs::create_dir_all(jpath.parent().unwrap()).unwrap();
    fs::write(&jpath, "{corrupt jsonl line\n").unwrap();
    assert!(try_read_journal(&root).is_err());
    assert!(try_local_state(&root, "demo").is_err());

    // Corrupt item journal line must fail closed
    let ijpath = item_journal_path(&root);
    fs::write(&ijpath, "{bad item line\n").unwrap();
    assert!(try_read_item_journal(&root).is_err());

    // read_optional must fail closed when a regular path is unreadable (e.g., directory)
    let dir_as_file = root.join("mine").join("a.md");
    fs::create_dir_all(&dir_as_file).unwrap();
    assert!(read_optional(Some(&root.join("mine")), "a.md").is_err());
    assert!(read_optional(Some(&root.join("mine")), "missing.md")
        .unwrap()
        .is_none());

    fs::remove_dir_all(&root).ok();
}

#[test]
fn decision_journal_io_errors_blank_lines_and_base_state_before() {
    let root = temp_dir("batchc-journal");
    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = Cleanup(root.clone());
    let root = root.as_path();

    // Missing journals return empty for legacy read helpers.
    assert!(read_journal(root).is_empty());
    assert!(read_item_journal(root).is_empty());

    // File blocking `.novel` makes create_dir_all fail for both journals.
    let file_blocker = root.join("file_root");
    fs::write(&file_blocker, b"not a dir").expect("write blocker");
    assert!(append_journal(&file_blocker, &journal_entry("demo", 1, "push", "t1")).is_err());
    let sample_record = SyncItemRecord {
        batch_id: batch_id_of("demo", "t1", "push"),
        manifest_id: "demo".to_string(),
        revision: 1,
        direction: "push".to_string(),
        ts: "t1".to_string(),
        device_id: "device-a".to_string(),
        path: "a.md".to_string(),
        status: ITEM_STATUS_APPLIED.to_string(),
        duration_ms: 1,
        error: None,
        decision: None,
        actor: None,
        decided_at: None,
    };
    assert!(append_item_journal(&file_blocker, &sample_record).is_err());

    // Directory occupying journal path causes open/read non-NotFound I/O error.
    let dir_journal = root.join("dir_journal");
    fs::create_dir_all(journal_path(&dir_journal)).expect("mkdir journal");
    fs::create_dir_all(item_journal_path(&dir_journal)).expect("mkdir item journal");
    assert!(append_journal(&dir_journal, &journal_entry("demo", 1, "push", "t1")).is_err());
    assert!(try_read_journal(&dir_journal).is_err());
    assert!(append_item_journal(&dir_journal, &sample_record).is_err());
    assert!(try_read_item_journal(&dir_journal).is_err());

    // Blank lines skipped; try_base_state_before skips conflict/refused/empty hash.
    let valid_root = root.join("valid");
    append_journal(
        &valid_root,
        &journal_entry("demo", 1, "push", "20261102100000"),
    )
    .unwrap();
    append_journal(
        &valid_root,
        &journal_entry("demo", 2, "conflict", "20261102110000"),
    )
    .unwrap();
    append_journal(
        &valid_root,
        &journal_entry("demo", 3, "refused", "20261102120000"),
    )
    .unwrap();
    append_journal(
        &valid_root,
        &SyncJournalEntry {
            content_hash: String::new(),
            ..journal_entry("demo", 4, "pull", "20261102130000")
        },
    )
    .unwrap();
    let jpath = journal_path(&valid_root);
    let existing = fs::read_to_string(&jpath).unwrap();
    fs::write(&jpath, format!("\n{existing}\n   \n")).unwrap();
    assert_eq!(try_read_journal(&valid_root).unwrap().len(), 4);
    let base = try_base_state_before(&valid_root, "demo", 5)
        .unwrap()
        .expect("should pick rev 1");
    assert_eq!(base.revision, 1);

    let ijpath = item_journal_path(&valid_root);
    append_item_journal(&valid_root, &sample_record).unwrap();
    let existing_items = fs::read_to_string(&ijpath).unwrap();
    fs::write(&ijpath, format!("\n{existing_items}\n")).unwrap();
    assert_eq!(try_read_item_journal(&valid_root).unwrap().len(), 1);
}

#[test]
fn decision_collect_diff_legacy_batches_and_conflict_expansion() {
    let root = temp_dir("batchc-diff");
    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = Cleanup(root.clone());
    let root = root.as_path();

    // decide_pull KeepBoth branch.
    let local = RevisionState {
        revision: 2,
        content_hash: "h1".to_string(),
    };
    let remote = RevisionState {
        revision: 2,
        content_hash: "h2".to_string(),
    };
    let decision = decide_pull(&local, &remote, "device-b", "20261102180000").unwrap();
    assert!(matches!(decision, PullDecision::KeepBoth { .. }));
    assert_eq!(PickChoice::KeepBoth.as_str(), PICK_KEEP_BOTH);

    // collect_relative_files skips missing root and hidden files/dirs.
    let mut files = BTreeSet::new();
    collect_relative_files(&root.join("missing"), &mut files).unwrap();
    assert!(files.is_empty());

    let tree = root.join("tree");
    fs::create_dir_all(tree.join(".hidden")).unwrap();
    fs::write(tree.join(".hidden/secret.md"), b"s").unwrap();
    fs::write(tree.join(".dotfile"), b"d").unwrap();
    fs::write(tree.join("visible.md"), b"v").unwrap();
    #[cfg(unix)]
    {
        let _ = std::os::unix::fs::symlink(tree.join("visible.md"), tree.join("link.md"));
    }
    collect_relative_files(&tree, &mut files).unwrap();
    assert_eq!(files.len(), 1);
    assert!(files.contains("visible.md"));

    // diff_trees with both mine & theirs missing returns empty.
    assert!(diff_trees(false, None, None, None).unwrap().is_empty());

    // record_belongs_to_batch handles legacy batch id strictly by direction.
    let legacy = SyncItemRecord {
        batch_id: legacy_batch_id("demo", "ts1"),
        manifest_id: "demo".to_string(),
        revision: 1,
        direction: "push".to_string(),
        ts: "ts1".to_string(),
        device_id: "device-a".to_string(),
        path: "a.md".to_string(),
        status: ITEM_STATUS_APPLIED.to_string(),
        duration_ms: 5,
        error: None,
        decision: Some("unknown_value".to_string()),
        actor: None,
        decided_at: None,
    };
    assert!(record_belongs_to_batch(&legacy, "demo", "ts1", "push"));
    assert!(!record_belongs_to_batch(&legacy, "demo", "ts1", "pull"));

    // items_from_records keeps latest record per path and normalizes unknown decision.
    let mut newer = legacy.clone();
    newer.status = ITEM_STATUS_ERROR.to_string();
    newer.duration_ms = 9;
    let items = items_from_records(&[legacy, newer], true);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].duration_ms, 9);
    assert_eq!(items[0].decision.as_deref(), Some(PICK_KEEP_BOTH));

    // batch_status covers partial, resolved, and unknown direction fallback.
    assert_eq!(
        batch_status(&journal_entry("demo", 1, "push", "t"), &items),
        "partial"
    );
    let mut resolved_items = items;
    resolved_items[0].status = ITEM_STATUS_APPLIED.to_string();
    resolved_items[0].decision = Some(PICK_MINE.to_string());
    assert_eq!(
        batch_status(&journal_entry("demo", 1, "push", "t"), &resolved_items),
        "resolved"
    );
    assert_eq!(
        batch_status(&journal_entry("demo", 1, "custom_dir", "t"), &[]),
        "custom_dir"
    );

    // merge_diff_items updates existing entry (pickable -> both_changed) and inserts new entry.
    let mut merge_target = vec![SyncBatchItem {
        path: "a.md".to_string(),
        direction: "pull".to_string(),
        status: ITEM_STATUS_KEEP_BOTH.to_string(),
        duration_ms: 1,
        error: None,
        decision: None,
        actor: None,
        decided_at: None,
        pickable: false,
        base_available: false,
        choices: vec![PICK_KEEP_BOTH.to_string()],
        default_decision: PICK_KEEP_BOTH.to_string(),
    }];
    merge_diff_items(
        &mut merge_target,
        vec![
            diff_item("a.md", true, Some(b"b"), Some(b"m"), Some(b"t")),
            diff_item("b.md", true, Some(b"b"), Some(b"b"), Some(b"t")),
        ],
    );
    assert_eq!(merge_target.len(), 2);
    assert_eq!(merge_target[0].status, DIFF_BOTH_CHANGED);
    assert!(merge_target[0].pickable);
    assert_eq!(merge_target[1].path, "b.md");

    // batches_impl skips transport-health, respects limit, and expands conflict diff.
    let proj = root.join("proj");
    fs::create_dir_all(proj.join(".novel/snapshots/remote-demo-rev-1")).unwrap();
    fs::create_dir_all(proj.join(".novel/snapshots/remote-demo-rev-2")).unwrap();
    fs::create_dir_all(proj.join(".novel/.conflict-device-a-20261102190000")).unwrap();
    fs::write(
        proj.join(".novel/snapshots/remote-demo-rev-1/ch.md"),
        b"base",
    )
    .unwrap();
    fs::write(
        proj.join(".novel/snapshots/remote-demo-rev-2/ch.md"),
        b"mine",
    )
    .unwrap();
    fs::write(
        proj.join(".novel/.conflict-device-a-20261102190000/ch.md"),
        b"theirs",
    )
    .unwrap();
    append_journal(&proj, &journal_entry("demo", 1, "push", "20261102180000")).unwrap();
    append_journal(
        &proj,
        &journal_entry(TRANSPORT_HEALTH_MANIFEST, 1, "push", "20261102185000"),
    )
    .unwrap();
    append_journal(
        &proj,
        &SyncJournalEntry {
            base_rev: Some(1),
            base_content_hash: Some("a".repeat(64)),
            ..journal_entry("demo", 2, "conflict", "20261102190000")
        },
    )
    .unwrap();
    let limited = batches_impl(&proj, 1).unwrap();
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].direction, "conflict");
    assert_eq!(limited[0].items.len(), 1);
    assert!(limited[0].items[0].pickable);
    assert_eq!(limited[0].status, ITEM_STATUS_KEEP_BOTH);
}
