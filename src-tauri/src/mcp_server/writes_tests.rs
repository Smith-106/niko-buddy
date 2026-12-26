// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempProject(PathBuf);

impl TempProject {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-snap-{tag}-{}-{}",
            std::process::id(),
            short_rand()
        ));
        std::fs::create_dir_all(&dir).expect("create temp project");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempProject {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn snapshot_then_restore_is_byte_exact() {
    let project = TempProject::new("restore");
    let target = project.path().join("QM").join("chapters").join("ch-01.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    // 故意包含 CRLF、BOM、非 UTF-8 字节：逐字节一致这条验收必须能扛住这些。
    let original: Vec<u8> = vec![
        0xEF, 0xBB, 0xBF, b'a', b'\r', b'\n', b'b', 0xFF, 0x00, b'\n',
    ];
    std::fs::write(&target, &original).unwrap();

    let snap = create_snapshot(project.path(), &target).unwrap();
    assert!(snap.existed);
    assert_eq!(snap.hash, sha256_hex(&original));

    let written = b"audited bytes\r\n\xFF";
    std::fs::write(&target, written).unwrap();
    let restored = restore_snapshot(
        project.path(),
        &snap.id,
        &target,
        &snap.hash.to_ascii_uppercase(),
        &sha256_hex(written).to_ascii_uppercase(),
    )
    .unwrap();
    assert!(restored.existed);
    assert_eq!(restored.hash, snap.hash);
    // 逐字节一致，不是"文本看起来一样"。
    assert_eq!(std::fs::read(&target).unwrap(), original);
}

#[test]
fn snapshot_of_absent_file_restores_by_deleting() {
    let project = TempProject::new("absent");
    let target = project
        .path()
        .join("QM")
        .join("memory")
        .join("new-entry.md");

    let snap = create_snapshot(project.path(), &target).unwrap();
    assert!(!snap.existed, "目标不存在时快照必须记 existed=false");

    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let written = b"new audited record";
    std::fs::write(&target, written).unwrap();
    let restored = restore_snapshot(
        project.path(),
        &snap.id,
        &target,
        "absent",
        &sha256_hex(written),
    )
    .unwrap();
    assert!(!restored.existed);
    assert!(!target.exists(), "回滚新建文件必须删除它，而不是留个空文件");
}

#[test]
fn restore_rejects_unknown_snapshot() {
    let project = TempProject::new("unknown");
    let target = project.path().join("QM").join("memory").join("unknown.md");
    let err = restore_snapshot(
        project.path(),
        "snap_nope",
        &target,
        "absent",
        &sha256_hex(b"x"),
    )
    .unwrap_err();
    assert!(err.contains("找不到快照"), "错误要说清找不到什么: {err}");
}

#[test]
fn restore_refuses_corrupted_snapshot() {
    let project = TempProject::new("corrupt");
    let target = project.path().join("QM").join("chapters").join("x.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"v1").unwrap();
    let snap = create_snapshot(project.path(), &target).unwrap();
    std::fs::write(&target, b"v2").unwrap();

    // 快照内容被人动过：不能拿它去覆盖真源。
    let dir = snapshots_dir(project.path());
    std::fs::write(body_path(&dir, &snap.id), b"tampered").unwrap();
    let err = restore_snapshot(
        project.path(),
        &snap.id,
        &target,
        &snap.hash,
        &sha256_hex(b"v2"),
    )
    .unwrap_err();
    assert!(err.contains("自身已损坏"), "错误要说清是快照坏了: {err}");
    assert_eq!(
        std::fs::read(&target).unwrap(),
        b"v2",
        "拒绝回滚时不得动目标"
    );
}

#[test]
fn restore_refuses_later_edits_and_does_not_recreate_missing_target() {
    let project = TempProject::new("later");
    let dir = project.path().join("QM").join("chapters");
    std::fs::create_dir_all(&dir).unwrap();
    let written = b"audited";
    let later = b"\xEF\xBB\xBFlater edit\xFF";
    for existed in [true, false] {
        let target = dir.join(format!("{existed}.md"));
        if existed {
            std::fs::write(&target, b"original").unwrap();
        }
        let snap = create_snapshot(project.path(), &target).unwrap();
        let before = if existed {
            snap.hash.as_str()
        } else {
            "absent"
        };
        std::fs::write(&target, later).unwrap();
        let restore = || {
            restore_snapshot(
                project.path(),
                &snap.id,
                &target,
                before,
                &sha256_hex(written),
            )
        };
        assert!(restore().unwrap_err().contains("回滚冲突"));
        assert_eq!(std::fs::read(&target).unwrap(), later);

        std::fs::remove_file(&target).unwrap();
        assert!(restore().unwrap_err().contains("回滚冲突"));
        assert!(!target.exists());
    }
}

#[test]
fn restore_requires_bound_audited_target_before_hash_and_metadata_id() {
    let project = TempProject::new("identity");
    let dir = project.path().join("QM").join("memory");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("a.md");
    let unrelated = dir.join("b.md");
    std::fs::write(&target, b"original").unwrap();
    let snap = create_snapshot(project.path(), &target).unwrap();
    std::fs::write(&target, b"same audit bytes").unwrap();
    std::fs::write(&unrelated, b"same audit bytes").unwrap();
    let write_hash = sha256_hex(b"same audit bytes");

    let wrong_target = restore_snapshot(
        project.path(),
        &snap.id,
        &unrelated,
        &snap.hash,
        &write_hash,
    )
    .unwrap_err();
    assert!(
        wrong_target.contains("目标与审计目标不一致"),
        "{wrong_target}"
    );
    let wrong_before =
        restore_snapshot(project.path(), &snap.id, &target, "absent", &write_hash).unwrap_err();
    assert!(
        wrong_before.contains("原始内容身份与审计不一致"),
        "{wrong_before}"
    );

    let meta_file = meta_path(&snapshots_dir(project.path()), &snap.id);
    let mut meta: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&meta_file).unwrap()).unwrap();
    meta["id"] = serde_json::json!("snap_unrelated");
    std::fs::write(&meta_file, serde_json::to_vec(&meta).unwrap()).unwrap();
    let wrong_id =
        restore_snapshot(project.path(), &snap.id, &target, &snap.hash, &write_hash).unwrap_err();
    assert!(wrong_id.contains("元数据 id 或 hash 无效"), "{wrong_id}");
    assert_eq!(std::fs::read(&target).unwrap(), b"same audit bytes");
    assert_eq!(std::fs::read(&unrelated).unwrap(), b"same audit bytes");
}

#[test]
fn restore_does_not_delete_when_absent_snapshot_has_invalid_body_or_audit() {
    let project = TempProject::new("invalid-absent");
    let target = project.path().join("QM").join("memory").join("x.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let snap = create_snapshot(project.path(), &target).unwrap();
    std::fs::write(&target, b"new audited body").unwrap();
    let write_hash = sha256_hex(b"new audited body");

    let err =
        restore_snapshot(project.path(), &snap.id, &target, &snap.hash, &write_hash).unwrap_err();
    assert!(err.contains("原始内容身份与审计不一致"), "{err}");

    let dir = snapshots_dir(project.path());
    let meta_file = meta_path(&dir, &snap.id);
    let mut meta: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&meta_file).unwrap()).unwrap();
    let nonempty = b"not an absent snapshot";
    std::fs::write(body_path(&dir, &snap.id), nonempty).unwrap();
    meta["hash"] = serde_json::json!(sha256_hex(nonempty));
    std::fs::write(meta_file, serde_json::to_vec(&meta).unwrap()).unwrap();
    let err =
        restore_snapshot(project.path(), &snap.id, &target, "absent", &write_hash).unwrap_err();
    assert!(err.contains("原始内容身份与审计不一致"), "{err}");
    assert_eq!(std::fs::read(&target).unwrap(), b"new audited body");
}

#[test]
fn restore_fails_closed_on_unrecognized_ids_or_audit_hashes() {
    let project = TempProject::new("invalid-id");
    let target = project.path().join("QM").join("chapters").join("x.md");
    let hash = sha256_hex(b"x");
    for id in ["", "snap_", "snap_a/b", "snap_a\\b", "snap_章节"] {
        let err = restore_snapshot(project.path(), id, &target, "absent", &hash).unwrap_err();
        assert!(err.contains("非法快照 id"), "{err}");
    }
    for (before, after) in [
        ("", hash.as_str()),
        ("absent", "absent"),
        ("absent", "short"),
    ] {
        let err = restore_snapshot(project.path(), "snap_ok", &target, before, after).unwrap_err();
        assert!(err.contains("审计缺少有效"), "{err}");
    }
}

#[test]
fn restore_requires_actual_project_and_truth_surface() {
    let project = TempProject::new("scope");
    let other = TempProject::new("other-scope");
    for (target, diagnostic) in [
        (
            project.path().join("QM").join("reference").join("x.md"),
            "真源面",
        ),
        (
            other.path().join("QM").join("chapters").join("x.md"),
            "不在活动项目内",
        ),
    ] {
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, b"original").unwrap();
        let snap = create_snapshot(project.path(), &target).unwrap();
        std::fs::write(&target, b"audited").unwrap();
        let err = restore_snapshot(
            project.path(),
            &snap.id,
            &target,
            &snap.hash,
            &sha256_hex(b"audited"),
        )
        .unwrap_err();
        assert!(err.contains(diagnostic), "{err}");
        assert_eq!(std::fs::read(&target).unwrap(), b"audited");
    }
}

#[cfg(unix)]
#[test]
fn prospective_truth_path_rejects_ancestor_resolved_outside_project() {
    let project = TempProject::new("prospective");
    let other = TempProject::new("prospective-other");
    let root = canonical_project(project.path()).unwrap();
    let relative = Path::new("QM/chapters/deep/new.md");
    assert_eq!(
        resolve_external_truth_target(&root, relative).unwrap(),
        root.join(relative)
    );
    std::fs::create_dir(root.join("QM")).unwrap();
    std::os::unix::fs::symlink(other.path(), root.join("QM").join("chapters")).unwrap();
    let err = resolve_external_truth_target(&root, relative).unwrap_err();
    assert!(err.contains("不在活动项目内"), "{err}");
    assert!(!other.path().join("deep").exists());
}

#[cfg(unix)]
#[test]
fn resolve_external_truth_target_rebases_through_ancestor_symlink() {
    let base = TempProject::new("rebase-anc");
    let real_dir = base.path().join("real");
    let proj = real_dir.join("proj");
    std::fs::create_dir_all(proj.join("QM").join("chapters")).unwrap();
    let link_dir = base.path().join("link");
    std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();

    let root = canonical_project(&proj).unwrap();
    let target = link_dir
        .join("proj")
        .join("QM")
        .join("chapters")
        .join("x.md");
    let resolved = resolve_external_truth_target(&root, &target)
        .expect("ancestor symlink above project root should rebase onto canonical root");
    assert!(resolved.starts_with(&root), "{resolved:?} vs {root:?}");
    assert_eq!(resolved, root.join("QM").join("chapters").join("x.md"));
}

#[cfg(unix)]
#[test]
fn resolve_external_truth_target_rejects_symlinked_project_alias() {
    let base = TempProject::new("rebase-alias");
    let proj = base.path().join("proj");
    std::fs::create_dir_all(proj.join("QM").join("chapters")).unwrap();
    let alias = base.path().join("alias");
    std::os::unix::fs::symlink(&proj, &alias).unwrap();

    let root = canonical_project(&proj).unwrap();
    let target = alias.join("QM").join("chapters").join("x.md");
    let err = resolve_external_truth_target(&root, &target).unwrap_err();
    assert!(err.contains("不在活动项目内"), "{err}");
}

#[cfg(unix)]
#[test]
fn restore_rejects_redirected_snapshot_artifact_or_directory() {
    let project = TempProject::new("redirected");
    let other = TempProject::new("redirected-other");
    let target = project.path().join("QM").join("chapters").join("x.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"original").unwrap();
    let snap = create_snapshot(project.path(), &target).unwrap();
    std::fs::write(&target, b"audited").unwrap();
    let attempt = || {
        restore_snapshot(
            project.path(),
            &snap.id,
            &target,
            &snap.hash,
            &sha256_hex(b"audited"),
        )
    };

    let dir = snapshots_dir(project.path());
    let body = body_path(&dir, &snap.id);
    let payload = other.path().join("payload.snap");
    std::fs::rename(&body, &payload).unwrap();
    std::os::unix::fs::symlink(&payload, &body).unwrap();
    assert!(attempt().unwrap_err().contains("状态路径不可重定向"));
    assert_eq!(std::fs::read(&target).unwrap(), b"audited");
    std::fs::remove_file(&body).unwrap();
    std::fs::rename(&payload, &body).unwrap();

    let relocated = other.path().join("snapshots");
    std::fs::rename(&dir, &relocated).unwrap();
    std::os::unix::fs::symlink(&relocated, &dir).unwrap();
    assert!(attempt().unwrap_err().contains("状态路径不可重定向"));
    assert_eq!(std::fs::read(&target).unwrap(), b"audited");
}

#[test]
fn prune_keeps_at_most_fifty_and_never_the_newest() {
    let project = TempProject::new("prune50");
    let target = project.path().join("canon").join("ch.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"x").unwrap();

    let mut ids = Vec::new();
    for _ in 0..55 {
        ids.push(create_snapshot(project.path(), &target).unwrap().id);
        // 保证 ts_ms 单调递增（同一毫秒内建 55 个会打乱排序）。
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    let removed = prune_snapshots(project.path(), now_ms()).unwrap();
    assert_eq!(removed.len(), 5, "55 个应裁到 50 个");
    let left = list_snapshots(project.path()).unwrap();
    assert_eq!(left.len(), MAX_SNAPSHOTS);
    // 最新的那份必须还在。
    assert_eq!(left[0].id, ids[ids.len() - 1]);
}

#[test]
fn prune_drops_expired_but_keeps_the_newest_forever() {
    let project = TempProject::new("prune7d");
    let target = project.path().join("canon").join("ch.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"x").unwrap();

    let old = create_snapshot(project.path(), &target).unwrap().id;
    std::thread::sleep(std::time::Duration::from_millis(2));
    let newest = create_snapshot(project.path(), &target).unwrap().id;

    // 时间推进到 8 天后：两份都过期，但最新那份必须留下。
    let future = now_ms() + (MAX_AGE_SECS + 24 * 3600) * 1000;
    let removed = prune_snapshots(project.path(), future).unwrap();
    assert_eq!(removed, vec![old], "过期的旧快照应被删");
    let left = list_snapshots(project.path()).unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].id, newest, "最新快照无论多旧都必须留着");
}

#[test]
fn prune_on_missing_dir_is_not_an_error() {
    let project = TempProject::new("nodir");
    assert!(list_snapshots(project.path()).unwrap().is_empty());
    assert!(prune_snapshots(project.path(), now_ms())
        .unwrap()
        .is_empty());
}

#[test]
fn audit_ref_is_the_id() {
    let project = TempProject::new("ref");
    let target = project.path().join("canon").join("ch.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"x").unwrap();
    let snap = create_snapshot(project.path(), &target).unwrap();
    assert_eq!(snap.audit_ref(), snap.id);
    assert!(snap.id.starts_with("snap_"));
    assert_eq!(
        snap.target.replace('\\', "/"),
        target.to_string_lossy().replace('\\', "/")
    );
}

#[test]
fn same_anchored_path_matches_exact_and_rejects_redirect() {
    assert!(same_anchored_path(
        Path::new("/proj/.novel/snapshots"),
        Path::new("/proj/.novel/snapshots"),
    ));
    assert!(!same_anchored_path(
        Path::new("/proj/.novel/snapshots"),
        Path::new("/other/.novel/snapshots"),
    ));
    assert!(!same_anchored_path(
        Path::new("/proj/.novel/snapshots"),
        Path::new("/proj/.novel/snapshots/extra"),
    ));
}

#[cfg(windows)]
#[test]
fn anchored_state_path_ignores_ascii_case_and_rejects_junction_redirect() {
    assert!(same_anchored_path(
        Path::new(r"\\?\C:\Work\Proj\.NOVEL\Snapshots"),
        Path::new(r"\\?\c:\work\proj\.novel\snapshots"),
    ));
    assert!(!same_anchored_path(
        Path::new(r"\\?\C:\Work\Other\.novel\snapshots"),
        Path::new(r"\\?\C:\Work\Proj\.novel\snapshots"),
    ));

    // 真实磁盘目录存在不同 ASCII 大小写（.NOVEL / SNAPSHOTS / AUDIT）时，anchored_state_path 必须放行。
    let project = TempProject::new("win-case");
    std::fs::create_dir_all(project.path().join(".NOVEL").join("SNAPSHOTS")).unwrap();
    std::fs::create_dir_all(project.path().join(".NOVEL").join("AUDIT")).unwrap();
    let target = project.path().join("QM").join("chapters").join("ch1.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"hello").unwrap();

    let snap = create_snapshot(project.path(), &target)
        .expect("Windows 上目录大小写差异不得误报状态路径重定向");
    assert!(snap.id.starts_with("snap_"));
    assert!(
        external_audit_path(project.path()).is_ok(),
        "Windows 上 .NOVEL/AUDIT 大小写差异不得误报状态路径重定向"
    );

    // 真实 junction 重定向到项目外目录时仍必须被拒绝。
    let redirected_proj = TempProject::new("win-junction");
    let outside = TempProject::new("win-junction-outside");
    let novel_dir = redirected_proj.path().join(".novel");
    std::fs::create_dir_all(&novel_dir).unwrap();
    let snap_link = novel_dir.join("snapshots");
    let linked = std::os::windows::fs::symlink_dir(outside.path(), &snap_link).is_ok()
        || std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &snap_link.to_string_lossy(),
                &outside.path().to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
    assert!(linked, "Windows 测试应能建立目录联接或符号链接");

    let root = canonical_project(redirected_proj.path()).unwrap();
    let err = anchored_state_path(&root, &snapshots_dir(&root)).unwrap_err();
    assert!(err.contains("项目状态路径不可重定向"), "{err}");
    let _ = std::fs::remove_dir(&snap_link);
}

#[cfg(windows)]
#[test]
fn windows_junction_is_rejected_on_project_root_truth_and_internal_redirect() {
    let project = TempProject::new("junction-sec");
    let internal_dir = project.path().join("QM").join("reference");
    let truth_dir = project.path().join("QM").join("chapters");
    std::fs::create_dir_all(&internal_dir).unwrap();
    std::fs::create_dir_all(project.path().join("QM")).unwrap();
    std::fs::write(internal_dir.join("note.md"), b"internal").unwrap();

    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&truth_dir)
        .arg(&internal_dir)
        .status()
        .expect("spawn mklink /J");
    assert!(status.success(), "mklink /J failed: {status}");

    let root = canonical_project(project.path()).unwrap();
    let err = resolve_external_truth_target(&root, Path::new("QM/chapters/note.md")).unwrap_err();
    assert!(
        err.contains("不在活动项目内"),
        "internal junction must be rejected: {err}"
    );

    let proj_junction = TempProject::new("junction-root");
    let linked_proj = proj_junction.path().join("root_link");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&linked_proj)
        .arg(project.path())
        .status()
        .expect("spawn mklink /J root");
    assert!(status.success(), "mklink /J root failed: {status}");
    assert!(canonical_project(&linked_proj).is_err());
    for suffix in ["/", "\\", "/.", "\\."] {
        let suffixed = PathBuf::from(format!("{}{suffix}", linked_proj.display()));
        assert!(
            canonical_project(&suffixed).is_err(),
            "trailing suffix '{suffix}' must not bypass canonical_project"
        );
        assert!(
            resolve_existing_ancestor(&suffixed).is_err(),
            "trailing suffix '{suffix}' must not bypass resolve_existing_ancestor"
        );
    }

    let _ = std::fs::remove_dir(&truth_dir);
    let _ = std::fs::remove_dir(&linked_proj);
}

#[test]
fn prune_preserves_corrupt_meta_and_fast_returns_within_age_sweep_window() {
    let project = TempProject::new("prune-fast-corrupt");
    let target = project.path().join("canon").join("ch.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"v1").unwrap();

    let first = create_snapshot(project.path(), &target).unwrap().id;
    std::thread::sleep(std::time::Duration::from_millis(2));
    let second = create_snapshot(project.path(), &target).unwrap().id;

    // 写入一个损坏的 .meta.json：必须 fail-closed 保留，绝不自动删除。
    let dir = snapshots_dir(project.path());
    let corrupt_meta = meta_path(&dir, "snap_1_corrupt");
    std::fs::write(&corrupt_meta, b"{not valid json").unwrap();

    let base_now = now_ms();
    assert!(prune_snapshots(project.path(), base_now)
        .unwrap()
        .is_empty());
    assert!(corrupt_meta.exists(), "损坏元数据不得被自动删除");

    // 60s 窗口内且数量 <= MAX_SNAPSHOTS：快速返回而不重读全部 .meta.json。
    assert!(prune_snapshots(project.path(), base_now + 5_000)
        .unwrap()
        .is_empty());

    // 超过 7 天后推进时钟：必须突破 60s 快速窗口并清理过期快照，同时保留最新有效快照与损坏快照。
    let future = base_now + (MAX_AGE_SECS + 3600) * 1000;
    let removed = prune_snapshots(project.path(), future).unwrap();
    assert_eq!(removed, vec![first]);
    assert!(corrupt_meta.exists(), "损坏元数据在过期巡检中仍不得被删除");
    let left = list_snapshots(project.path()).unwrap();
    assert!(left.iter().any(|e| e.id == second));
}

#[test]
fn snapshot_meta_atomic_vanished_entry_resilience_and_concurrent_coordination() {
    let project = TempProject::new("rev006-atomic-concurrent");
    let dir = snapshots_dir(project.path());
    std::fs::create_dir_all(&dir).unwrap();

    // 1) 并发消失的 .meta.json 条目返回 Ok(None)，不拖垮整个列举；非普通文件仍 fail-closed 报错。
    let vanished = meta_path(&dir, "snap_999_vanished");
    assert!(
        read_snapshot_entry_from_meta("snap_999_vanished", &vanished)
            .unwrap()
            .is_none()
    );
    let dir_as_meta = meta_path(&dir, "snap_999_isdir");
    std::fs::create_dir_all(&dir_as_meta).unwrap();
    let err = read_snapshot_entry_from_meta("snap_999_isdir", &dir_as_meta)
        .expect_err("directory pretending to be meta must fail closed");
    assert!(err.contains("不是普通文件"), "{err}");
    std::fs::remove_dir_all(&dir_as_meta).unwrap();

    // 2) 并发执行 create_snapshot / list_snapshots / prune_snapshots / restore_snapshot：
    // 原子 .meta.json 落盘与 RwLock 协同下不得出现半写 JSON 或跨操作竞态报错。
    let target = project.path().join("QM").join("chapters").join("ch-c.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"initial-content").unwrap();
    let restore_target = project.path().join("QM").join("chapters").join("ch-r.md");
    std::fs::write(&restore_target, b"restore-orig").unwrap();
    let base_snap = create_snapshot(project.path(), &restore_target).unwrap();
    std::fs::write(&restore_target, b"restore-after").unwrap();

    let proj_path = std::sync::Arc::new(project.path().to_path_buf());
    let t_create = {
        let p = std::sync::Arc::clone(&proj_path);
        let t = target.clone();
        std::thread::spawn(move || {
            for _ in 0..16 {
                create_snapshot(&p, &t).expect("concurrent create_snapshot must succeed");
            }
        })
    };
    let t_list = {
        let p = std::sync::Arc::clone(&proj_path);
        std::thread::spawn(move || {
            for _ in 0..24 {
                let entries = list_snapshots(&p).expect("concurrent list_snapshots must succeed");
                assert!(!entries.is_empty());
            }
        })
    };
    let t_prune = {
        let p = std::sync::Arc::clone(&proj_path);
        std::thread::spawn(move || {
            let ts = now_ms();
            for i in 0..12u64 {
                let _ = prune_snapshots(&p, ts + i).expect("concurrent prune must succeed");
            }
        })
    };
    let t_restore = {
        let p = std::sync::Arc::clone(&proj_path);
        let rt = restore_target.clone();
        let snap_id = base_snap.id.clone();
        let before = base_snap.hash.clone();
        let written = sha256_hex(b"restore-after");
        std::thread::spawn(move || {
            let restored = restore_snapshot(&p, &snap_id, &rt, &before, &written)
                .expect("concurrent restore_snapshot must succeed");
            assert_eq!(restored.hash, before);
        })
    };

    t_create.join().unwrap();
    t_list.join().unwrap();
    t_prune.join().unwrap();
    t_restore.join().unwrap();
    assert_eq!(std::fs::read(&restore_target).unwrap(), b"restore-orig");

    // 确认最终所有 .meta.json 均完整可解析（无半写/残余临时文件）。
    let final_entries = list_snapshot_entries_with_validity(&dir).unwrap();
    assert!(final_entries.iter().all(|(_, valid)| *valid));
}

#[test]
fn coverage_writes_canonical_ancestor_rebase_and_target_guards() {
    let project = TempProject::new("cov-guards");
    let missing = project.path().join("missing-proj");
    assert!(canonical_project(&missing).is_err());

    let regular = project.path().join("regular.txt");
    std::fs::write(&regular, b"x").unwrap();
    assert!(canonical_project(&regular).is_err());

    // resolve_existing_ancestor: missing child under regular file fails
    let bad_child = regular.join("child.md");
    assert!(resolve_existing_ancestor(&bad_child).is_err());

    let root = canonical_project(project.path()).unwrap();
    // rebase_onto_canonical_root: relative path and unrelated absolute path stay unchanged
    assert_eq!(
        rebase_onto_canonical_root(&root, Path::new("rel/path.md")),
        PathBuf::from("rel/path.md")
    );
    let other = TempProject::new("cov-other");
    let other_file = other.path().join("QM/chapters/c1.md");
    assert_eq!(rebase_onto_canonical_root(&root, &other_file), other_file);

    // resolve_external_truth_target rejections
    assert!(resolve_external_truth_target(&root, Path::new("")).is_err());
    assert!(resolve_external_truth_target(&root, Path::new("QM/../QM/chapters/a.md")).is_err());
    assert!(resolve_external_truth_target(&root, Path::new("notes/not-truth.md")).is_err());
    assert!(resolve_external_truth_target(&root, Path::new("QM/chapters")).is_err());
    assert!(resolve_external_truth_target(&root, &other_file).is_err());
    #[cfg(windows)]
    {
        assert!(resolve_external_truth_target(&root, Path::new(r"\half\rel")).is_err());
        assert!(
            resolve_external_truth_target(&root, Path::new("QM/chapters/a.md:stream")).is_err()
        );
    }

    // Regular dir at target rejected by require_regular_file_if_present
    let dir_target = root.join("QM/chapters/is-dir");
    std::fs::create_dir_all(&dir_target).unwrap();
    assert!(resolve_external_truth_target(&root, &dir_target).is_err());
    assert!(create_snapshot(project.path(), &dir_target).is_err());

    // write_new_snapshot_file failure when target already exists or parent missing
    let existing = project.path().join("exists.snap");
    std::fs::write(&existing, b"1").unwrap();
    assert!(write_new_snapshot_file(&existing, b"2").is_err());
    assert!(write_new_snapshot_file(&project.path().join("no-dir/x.snap"), b"2").is_err());
}

#[test]
fn coverage_writes_restore_validation_and_corrupt_meta_paths() {
    let project = TempProject::new("cov-restore-err");
    let target = project.path().join("QM/chapters/c1.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"orig").unwrap();
    let other_target = project.path().join("QM/chapters/c2.md");
    std::fs::write(&other_target, b"other").unwrap();

    let h_orig = sha256_hex(b"orig");
    let h_new = sha256_hex(b"new");

    // Invalid id / hash
    assert!(restore_snapshot(project.path(), "../bad", &target, &h_orig, &h_new).is_err());
    assert!(restore_snapshot(project.path(), "snap_", &target, &h_orig, &h_new).is_err());
    assert!(restore_snapshot(project.path(), "snap_ok", &target, "short", &h_new).is_err());
    assert!(restore_snapshot(project.path(), "snap_ok", &target, &h_orig, "short").is_err());

    let snap = create_snapshot(project.path(), &target).unwrap();
    let dir = snapshots_dir(&canonical_project(project.path()).unwrap());

    // Target mismatch
    std::fs::write(&target, b"new").unwrap();
    let err =
        restore_snapshot(project.path(), &snap.id, &other_target, &h_orig, &h_new).unwrap_err();
    assert!(err.contains("不一致"));

    // Current content conflict
    std::fs::write(&target, b"tampered").unwrap();
    let err = restore_snapshot(project.path(), &snap.id, &target, &h_orig, &h_new).unwrap_err();
    assert!(err.contains("回滚冲突"));
    std::fs::write(&target, b"new").unwrap();

    // Corrupt body hash
    let body = body_path(&dir, &snap.id);
    let saved_body = std::fs::read(&body).unwrap();
    std::fs::write(&body, b"corrupted").unwrap();
    let err = restore_snapshot(project.path(), &snap.id, &target, &h_orig, &h_new).unwrap_err();
    assert!(err.contains("已损坏"));
    std::fs::write(&body, &saved_body).unwrap();

    // Original hash mismatch against audit
    let wrong_before = sha256_hex(b"different-before");
    let err =
        restore_snapshot(project.path(), &snap.id, &target, &wrong_before, &h_new).unwrap_err();
    assert!(err.contains("原始内容身份"));

    // Malformed metadata JSON + mismatched id in meta
    let meta = meta_path(&dir, &snap.id);
    let saved_meta = std::fs::read_to_string(&meta).unwrap();
    std::fs::write(&meta, "{broken").unwrap();
    assert!(restore_snapshot(project.path(), &snap.id, &target, &h_orig, &h_new).is_err());
    std::fs::write(
        &meta,
        serde_json::json!({
            "id": "snap_wrong_id",
            "target": target.to_string_lossy(),
            "existed": true,
            "hash": h_orig,
        })
        .to_string(),
    )
    .unwrap();
    assert!(restore_snapshot(project.path(), &snap.id, &target, &h_orig, &h_new).is_err());
    std::fs::write(&meta, saved_meta).unwrap();

    // Absent file snapshot restores by deleting, and verifies empty body rule
    let absent_target = project.path().join("QM/memory/new.md");
    let snap_absent = create_snapshot(project.path(), &absent_target).unwrap();
    let err = restore_snapshot(
        project.path(),
        &snap_absent.id,
        &absent_target,
        &h_orig,
        &h_new,
    )
    .unwrap_err();
    assert!(err.contains("原始内容身份"));
}

#[test]
fn coverage_writes_list_and_prune_fast_path_corrupt_age_and_map_clear() {
    let project = TempProject::new("cov-prune");
    // No snapshot dir yet
    assert!(list_snapshots(project.path()).unwrap().is_empty());
    let root = canonical_project(project.path()).unwrap();
    let dir = snapshots_dir(&root);
    assert!(count_snapshot_meta_files(&dir).unwrap().is_none());

    // Fast path with no dir after recording sweep timestamp
    let base_now = 10_000_000_000u64;
    {
        let mut map = last_age_sweep_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(root.clone(), base_now);
    }
    assert!(prune_snapshots(project.path(), base_now + 1000)
        .unwrap()
        .is_empty());

    // Create snapshots dir with:
    // - one corrupt meta (missing ts_ms -> never pruned)
    // - one non-matching filename (ignored)
    // - one very old snapshot (rank 0 -> kept even though expired)
    // - one second old snapshot (rank 1 -> pruned for age)
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("notes.txt"), b"ignore").unwrap();
    std::fs::write(meta_path(&dir, "snap_corrupt"), b"{no-ts").unwrap();
    std::fs::write(body_path(&dir, "snap_corrupt"), b"c").unwrap();

    let very_old_ts = 1_000u64;
    let older_ts = 500u64;
    for (id, ts) in [("snap_old_keep", very_old_ts), ("snap_old_drop", older_ts)] {
        std::fs::write(
            meta_path(&dir, id),
            serde_json::json!({ "id": id, "ts_ms": ts }).to_string(),
        )
        .unwrap();
        std::fs::write(body_path(&dir, id), b"b").unwrap();
    }

    // Also test >256 map clear branch
    {
        let mut map = last_age_sweep_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for i in 0..260usize {
            map.insert(PathBuf::from(format!("/fake-sweep-project-{i}")), base_now);
        }
        map.remove(&root);
    }

    let far_future = very_old_ts + MAX_AGE_SECS * 1000 + 10_000;
    let removed = prune_snapshots(project.path(), far_future).unwrap();
    assert_eq!(removed, vec!["snap_old_drop".to_string()]);
    assert!(meta_path(&dir, "snap_old_keep").exists());
    assert!(meta_path(&dir, "snap_corrupt").exists());

    // Fast path when count <= MAX_SNAPSHOTS within sweep interval
    assert!(prune_snapshots(project.path(), far_future + 1000)
        .unwrap()
        .is_empty());

    // Prune with > MAX_SNAPSHOTS
    for i in 0..(MAX_SNAPSHOTS + 2) {
        let id = format!("snap_many_{i:03}");
        std::fs::write(
            meta_path(&dir, &id),
            serde_json::json!({ "id": id, "ts_ms": far_future + 2000 + i as u64 }).to_string(),
        )
        .unwrap();
        std::fs::write(body_path(&dir, &id), b"m").unwrap();
    }
    let removed_many = prune_snapshots(project.path(), far_future + 5000).unwrap();
    assert!(!removed_many.is_empty());
}

#[cfg(unix)]
#[test]
fn coverage_writes_unix_symlinks_rejected() {
    use std::os::unix::fs::symlink;

    let project = TempProject::new("cov-unix");
    let real_dir = project.path().join("QM/chapters");
    std::fs::create_dir_all(&real_dir).unwrap();
    let link_root = project.path().join("sym-root");
    symlink(&real_dir, &link_root).unwrap();
    assert!(canonical_project(&link_root).is_err());

    let root = canonical_project(project.path()).unwrap();
    let real_file = real_dir.join("real.md");
    std::fs::write(&real_file, b"ok").unwrap();
    let link_file = real_dir.join("link.md");
    symlink(&real_file, &link_file).unwrap();
    assert!(resolve_external_truth_target(&root, &link_file).is_err());
    assert!(resolve_existing_ancestor(&link_file).is_err());

    let dir = snapshots_dir(&root);
    std::fs::create_dir_all(&dir).unwrap();
    let link_meta = meta_path(&dir, "snap_symlink");
    symlink(&real_file, &link_meta).unwrap();
    assert!(verify_direct_snapshot_child(&link_meta).is_err());
    assert!(list_snapshot_entries_with_validity(&dir).is_err());
    std::fs::remove_file(&link_meta).unwrap();

    // Non-UTF8 filename skipped in count_snapshot_meta_files & list_snapshot_entries_with_validity
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let non_utf8 = dir.join(OsStr::from_bytes(b"snap_\xff.meta.json"));
    std::fs::write(&non_utf8, b"{}").unwrap();
    assert!(count_snapshot_meta_files(&dir).unwrap().is_some());
    assert!(list_snapshot_entries_with_validity(&dir).is_ok());
}

#[test]
fn w3b_writes_tie_break_missing_body_invalid_hash_and_sweep_edges() {
    let project = TempProject::new("w3b-edges");
    let root = canonical_project(project.path()).unwrap();
    let dir = snapshots_dir(&root);
    std::fs::create_dir_all(&dir).unwrap();

    // 1) Tie-break identical ts_ms by descending id
    for id in ["snap_tie_a", "snap_tie_b"] {
        std::fs::write(
            meta_path(&dir, id),
            serde_json::json!({ "id": id, "ts_ms": 1_000u64 }).to_string(),
        )
        .unwrap();
        std::fs::write(body_path(&dir, id), b"x").unwrap();
    }
    let tied = list_snapshot_entries_with_validity(&dir).unwrap();
    assert_eq!(tied[0].0.id, "snap_tie_b");
    assert_eq!(tied[1].0.id, "snap_tie_a");

    // 2) Valid JSON missing ts_ms or non-numeric ts_ms -> meta_valid == false
    for (id, raw) in [
        ("snap_no_ts", r#"{}"#),
        ("snap_bad_ts", r#"{"ts_ms":"nope"}"#),
    ] {
        let mp = meta_path(&dir, id);
        std::fs::write(&mp, raw).unwrap();
        let entry = read_snapshot_entry_from_meta(id, &mp).unwrap().unwrap();
        assert!(!entry.1);
    }

    // 3) Prune expired snapshot whose body file is already missing (NotFound ignored)
    std::fs::remove_file(body_path(&dir, "snap_tie_a")).unwrap();
    let far_future = 1_000u64 + MAX_AGE_SECS * 1000 + 20_000;
    let removed = prune_snapshots(project.path(), far_future).unwrap();
    assert_eq!(removed, vec!["snap_tie_a".to_string()]);

    // 4) Clock skewed backwards skips sweep fast path
    assert!(prune_snapshots(project.path(), 500).unwrap().is_empty());

    // 5) Within sweep window with > MAX_SNAPSHOTS still runs prune
    for i in 0..(MAX_SNAPSHOTS + 2) {
        let id = format!("snap_cap_{i:03}");
        std::fs::write(
            meta_path(&dir, &id),
            serde_json::json!({ "id": id, "ts_ms": far_future + 100 + i as u64 }).to_string(),
        )
        .unwrap();
        std::fs::write(body_path(&dir, &id), b"c").unwrap();
    }
    {
        let mut map = lock_recover(last_age_sweep_map());
        map.insert(root.clone(), far_future + 100);
    }
    assert!(!prune_snapshots(project.path(), far_future + 200)
        .unwrap()
        .is_empty());

    // 6) restore_snapshot rejects invalid meta.hash and missing body file
    let target = root.join("QM/chapters/ch-w3b.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"orig").unwrap();
    let snap = create_snapshot(project.path(), &target).unwrap();
    let h_orig = sha256_hex(b"orig");
    let h_new = sha256_hex(b"new");
    std::fs::write(&target, b"new").unwrap();

    let mp = meta_path(&dir, &snap.id);
    let saved_meta = std::fs::read_to_string(&mp).unwrap();
    std::fs::write(
        &mp,
        serde_json::json!({
            "id": snap.id,
            "target": target.to_string_lossy(),
            "existed": true,
            "hash": "not-a-sha256",
        })
        .to_string(),
    )
    .unwrap();
    assert!(restore_snapshot(project.path(), &snap.id, &target, &h_orig, &h_new).is_err());

    std::fs::write(&mp, saved_meta).unwrap();
    std::fs::remove_file(body_path(&dir, &snap.id)).unwrap();
    assert!(restore_snapshot(project.path(), &snap.id, &target, &h_orig, &h_new).is_err());

    // 7) Windows same_anchored_path prefix & component kind mismatch
    #[cfg(windows)]
    {
        assert!(!same_anchored_path(
            Path::new(r"C:\proj\.novel\snapshots"),
            Path::new(r"D:\proj\.novel\snapshots"),
        ));
        assert!(!same_anchored_path(
            Path::new(r"C:\proj\.\snapshots"),
            Path::new(r"C:\proj\other\snapshots"),
        ));
    }
}

#[test]
fn w3c_writes_snapshot_error_and_metadata_branches() {
    let project = TempProject::new("w3c-errs");
    let root = fs::canonicalize(project.path()).expect("canon project");
    let target_dir = root.join("QM/chapters/is-dir");
    let target_file = root.join("QM/chapters/ch-w3c.md");
    std::fs::create_dir_all(&target_dir).unwrap();
    std::fs::write(&target_file, b"v1").unwrap();

    // 1) write_new_snapshot_file fails when target already exists (create_new=true)
    assert!(write_new_snapshot_file(&target_file, b"overwrite").is_err());

    // 2) create_snapshot rejects a directory target
    assert!(create_snapshot(project.path(), &target_dir).is_err());

    // 3) create_snapshot fails when snapshots dir path collides with a regular file
    let blocker_proj = TempProject::new("w3c-snap-blocker");
    let blocker_novel = blocker_proj.path().join(".novel");
    std::fs::create_dir_all(&blocker_novel).unwrap();
    std::fs::write(blocker_novel.join("snapshots"), b"not-a-dir").unwrap();
    let blocker_target = blocker_proj.path().join("QM/chapters/a.md");
    std::fs::create_dir_all(blocker_target.parent().unwrap()).unwrap();
    std::fs::write(&blocker_target, b"x").unwrap();
    assert!(create_snapshot(blocker_proj.path(), &blocker_target).is_err());

    // 4) verify_direct_snapshot_child rejects subdirectory named *.meta.json
    let snap = create_snapshot(project.path(), &target_file).unwrap();
    let sdir = snapshots_dir(&root);
    let dir_meta = sdir.join("dir-entry.meta.json");
    std::fs::create_dir_all(&dir_meta).unwrap();
    assert!(verify_direct_snapshot_child(&dir_meta).is_err());

    // 5) count_snapshot_meta_files & list_snapshot_entries_with_validity error on regular file
    assert!(count_snapshot_meta_files(&target_file).is_err());
    assert!(list_snapshot_entries_with_validity(&target_file).is_err());

    // 6) restore_snapshot rejects invalid id, invalid hashes, mismatched target, tampered content
    let h_v1 = sha256_hex(b"v1");
    let h_v2 = sha256_hex(b"v2");
    assert!(restore_snapshot(project.path(), "../bad", &target_file, &h_v1, &h_v2).is_err());
    assert!(restore_snapshot(project.path(), &snap.id, &target_file, "short", &h_v2).is_err());
    let other_target = root.join("QM/chapters/other.md");
    std::fs::write(&target_file, b"v2").unwrap();
    assert!(restore_snapshot(project.path(), &snap.id, &other_target, &h_v1, &h_v2).is_err());
    std::fs::write(&target_file, b"tampered").unwrap();
    assert!(restore_snapshot(project.path(), &snap.id, &target_file, &h_v1, &h_v2).is_err());

    // 7) resolve_external_truth_target rejects traversal & out-of-root paths
    assert!(resolve_external_truth_target(&root, Path::new("QM/chapters/../evil.md")).is_err());
}

#[cfg(unix)]
#[test]
fn w3c_writes_unix_symlink_rebase_and_non_utf8_branches() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::symlink;

    let project = TempProject::new("w3c-unix");
    let outside = TempProject::new("w3c-outside");
    let root = fs::canonicalize(project.path()).expect("canon project");
    let chapters = root.join("QM/chapters");
    std::fs::create_dir_all(&chapters).unwrap();

    // Symlink target rejected by create_snapshot
    let out_file = outside.path().join("secret.md");
    std::fs::write(&out_file, b"secret").unwrap();
    let link_target = chapters.join("link.md");
    symlink(&out_file, &link_target).unwrap();
    assert!(create_snapshot(project.path(), &link_target).is_err());
    assert!(resolve_external_truth_target(&root, &link_target).is_err());

    // Non-UTF8 target path rejected cleanly
    let non_utf8 = chapters.join(OsStr::from_bytes(b"bad-\xff.md"));
    assert!(create_snapshot(project.path(), &non_utf8).is_err());

    // Symlink alias to project root is NOT rebased onto canonical root
    let alias_root = outside.path().join("alias-proj");
    symlink(&root, &alias_root).unwrap();
    let alias_cand = alias_root.join("QM/chapters/ch.md");
    assert_eq!(rebase_onto_canonical_root(&root, &alias_cand), alias_cand);

    // Redirected .novel/snapshots symlink rejected by anchored_state_path (fresh project
    // because create_snapshot above creates .novel/snapshots before validating target symlink).
    let snap_proj = TempProject::new("w3c-unix-snap");
    let snap_root = fs::canonicalize(snap_proj.path()).expect("canon snap project");
    let novel = snap_root.join(".novel");
    std::fs::create_dir_all(&novel).unwrap();
    symlink(outside.path(), novel.join("snapshots")).unwrap();
    assert!(anchored_state_path(&snap_root, &snapshots_dir(&snap_root)).is_err());
}

#[test]
fn batch5_writes_snapshot_error_and_unix_permission_branches() {
    let project = TempProject::new("batch5-writes");
    let root = canonical_project(project.path()).expect("canon project");
    let chapters = root.join("QM/chapters");
    std::fs::create_dir_all(&chapters).expect("mkdir chapters");

    // 1. canonical_project rejects regular file
    let reg_file = root.join("not-a-dir.txt");
    std::fs::write(&reg_file, b"hello").expect("write file");
    assert!(canonical_project(&reg_file)
        .unwrap_err()
        .contains("不是目录"));

    // 2. resolve_existing_ancestor rejects empty path & file ancestor
    assert!(resolve_existing_ancestor(Path::new("")).is_err());
    assert!(resolve_existing_ancestor(&reg_file.join("missing.md")).is_err());

    // 3. finalize_snapshot_write removes partial file, and reports cleanup failure when missing
    let partial = root.join("partial.snap");
    std::fs::write(&partial, b"tmp").expect("write partial");
    let err_clean = finalize_snapshot_write(&partial, Err(std::io::Error::other("disk full")))
        .expect_err("must fail");
    assert!(err_clean.contains("disk full"));
    assert!(!partial.exists());

    let missing_partial = root.join("already-gone.snap");
    let err_cleanup =
        finalize_snapshot_write(&missing_partial, Err(std::io::Error::other("io fail")))
            .expect_err("must fail with cleanup note");
    assert!(err_cleanup.contains("清理未完成快照文件失败"));

    // 4. write_snapshot_pair reports cleanup failure if body vanished before meta write error
    let snap_dir = snapshots_dir(&root);
    std::fs::create_dir_all(&snap_dir).expect("mkdir snap_dir");
    let pair_err = write_snapshot_pair(&snap_dir, "snap_b5_pair", b"body", "{}", |_, _| {
        std::fs::remove_file(body_path(&snap_dir, "snap_b5_pair")).expect("remove body");
        Err("meta write failed".to_string())
    })
    .expect_err("meta write error must report body cleanup error");
    assert!(pair_err.contains("清理未完成快照内容失败"));

    // 5. restore_snapshot error branches: missing meta, malformed meta, mismatched meta.id,
    //    absent snapshot with non-empty body, missing current target file
    let target = chapters.join("ch-b5.md");
    let h_v1 = sha256_hex(b"v1");
    let h_v2 = sha256_hex(b"v2");
    assert!(
        restore_snapshot(project.path(), "snap_missing_b5", &target, &h_v1, &h_v2)
            .unwrap_err()
            .contains("找不到快照")
    );

    std::fs::write(meta_path(&snap_dir, "snap_badjson_b5"), b"{broken").expect("bad json");
    assert!(
        restore_snapshot(project.path(), "snap_badjson_b5", &target, &h_v1, &h_v2)
            .unwrap_err()
            .contains("快照元数据损坏")
    );

    std::fs::write(
        meta_path(&snap_dir, "snap_idmismatch_b5"),
        serde_json::json!({
            "id": "snap_other_id",
            "target": target.to_string_lossy(),
            "existed": true,
            "hash": h_v1,
        })
        .to_string(),
    )
    .expect("id mismatch meta");
    assert!(
        restore_snapshot(project.path(), "snap_idmismatch_b5", &target, &h_v1, &h_v2)
            .unwrap_err()
            .contains("元数据 id 或 hash 无效")
    );

    // Absent snapshot with non-empty body fails original_matches
    std::fs::write(body_path(&snap_dir, "snap_absent_nonempty"), b"v1").expect("body");
    std::fs::write(
        meta_path(&snap_dir, "snap_absent_nonempty"),
        serde_json::json!({
            "id": "snap_absent_nonempty",
            "target": target.to_string_lossy(),
            "existed": false,
            "hash": h_v1,
        })
        .to_string(),
    )
    .expect("meta");
    assert!(restore_snapshot(
        project.path(),
        "snap_absent_nonempty",
        &target,
        "absent",
        &h_v2
    )
    .unwrap_err()
    .contains("原始内容身份"));

    // Existing valid snapshot but target vanished on disk -> missing current target error
    std::fs::write(&target, b"v1").expect("write target");
    let snap_ok = create_snapshot(project.path(), &target).expect("create snap");
    std::fs::remove_file(&target).expect("remove target");
    assert!(
        restore_snapshot(project.path(), &snap_ok.id, &target, &h_v1, &h_v2)
            .unwrap_err()
            .contains("不存在或无法回读")
    );

    // 6. Unix-specific ENOTDIR & chmod 0o000 / 0o555 branches (non-root probed)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        struct ModeRestore(PathBuf, u32);
        impl Drop for ModeRestore {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
            }
        }

        // ENOTDIR on file/child for resolve_existing_ancestor, require_regular_file_if_present, verify_direct_snapshot_child
        let enotdir_path = reg_file.join("nested").join("child.md");
        assert!(resolve_existing_ancestor(&enotdir_path).is_err());
        assert!(require_regular_file_if_present(&enotdir_path).is_err());
        assert!(verify_direct_snapshot_child(&reg_file.join("child.meta.json")).is_err());

        // chmod 0o000 target -> create_snapshot read error
        let locked_target = chapters.join("ch-locked.md");
        std::fs::write(&locked_target, b"secret").expect("write locked");
        std::fs::set_permissions(&locked_target, std::fs::Permissions::from_mode(0o000))
            .expect("chmod locked");
        let _t_guard = ModeRestore(locked_target.clone(), 0o644);
        if std::fs::read(&locked_target).is_err() {
            assert!(create_snapshot(project.path(), &locked_target)
                .unwrap_err()
                .contains("读取目标失败"));
        }

        // chmod 0o000 meta file -> read_snapshot_entry_from_meta read error
        let locked_meta = meta_path(&snap_dir, "snap_locked_meta");
        std::fs::write(&locked_meta, b"{}").expect("write locked meta");
        std::fs::set_permissions(&locked_meta, std::fs::Permissions::from_mode(0o000))
            .expect("chmod locked meta");
        let _m_guard = ModeRestore(locked_meta.clone(), 0o644);
        if std::fs::read_to_string(&locked_meta).is_err() {
            assert!(
                read_snapshot_entry_from_meta("snap_locked_meta", &locked_meta)
                    .unwrap_err()
                    .contains("无法读取快照元数据")
            );
        }

        // chmod 0o555 snapshots dir -> prune_snapshots remove_file error
        let ro_proj = TempProject::new("batch5-ro-prune");
        let ro_root = canonical_project(ro_proj.path()).expect("canon ro");
        let ro_sdir = snapshots_dir(&ro_root);
        std::fs::create_dir_all(&ro_sdir).expect("mkdir ro sdir");
        for (id, ts) in [("snap_ro_new", 2_000u64), ("snap_ro_old", 1_000u64)] {
            std::fs::write(
                meta_path(&ro_sdir, id),
                serde_json::json!({ "id": id, "ts_ms": ts }).to_string(),
            )
            .expect("write ro meta");
            std::fs::write(body_path(&ro_sdir, id), b"x").expect("write ro body");
        }
        std::fs::set_permissions(&ro_sdir, std::fs::Permissions::from_mode(0o555))
            .expect("chmod ro sdir");
        let _s_guard = ModeRestore(ro_sdir.clone(), 0o755);
        let probe = ro_sdir.join(".probe");
        if std::fs::write(&probe, b"x").is_err() {
            let far = 2_000u64 + MAX_AGE_SECS * 1000 + 5_000;
            assert!(prune_snapshots(ro_proj.path(), far)
                .unwrap_err()
                .contains("无法裁剪快照文件"));
        } else {
            let _ = std::fs::remove_file(&probe);
        }
    }
}
