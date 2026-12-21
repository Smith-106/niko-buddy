// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let path =
            std::env::temp_dir().join(format!("nb-pm-{tag}-{}-{short_id}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn join(&self, rel: &str) -> PathBuf {
        self.path.join(rel)
    }

    fn seed_file(&self, rel: &str, content: &str) {
        let full = self.path.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(&full, content).expect("write seeded file");
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn migration_report_filters_actions_and_computes_is_noop() {
    let empty = MigrationReport::default();
    assert!(empty.migrated().is_empty());
    assert!(empty.merged().is_empty());
    assert!(empty.skipped().is_empty());
    assert!(empty.is_noop());

    let skipped_only = MigrationReport {
        steps: vec![
            MigrationStep {
                from: LEGACY_META_DIR,
                to: META_DIR,
                action: MigrationAction::SkippedSourceMissing,
            },
            MigrationStep {
                from: LEGACY_KNOWLEDGE_DIR,
                to: KNOWLEDGE_DIR,
                action: MigrationAction::SkippedTargetExists,
            },
        ],
    };
    assert!(skipped_only.migrated().is_empty());
    assert!(skipped_only.merged().is_empty());
    assert_eq!(skipped_only.skipped().len(), 2);
    assert!(skipped_only.is_noop());

    let mixed = MigrationReport {
        steps: vec![
            MigrationStep {
                from: LEGACY_META_DIR,
                to: META_DIR,
                action: MigrationAction::Migrated,
            },
            MigrationStep {
                from: LEGACY_QMAI_DIR,
                to: META_DIR,
                action: MigrationAction::Merged,
            },
            MigrationStep {
                from: LEGACY_KNOWLEDGE_DIR,
                to: KNOWLEDGE_DIR,
                action: MigrationAction::SkippedSourceMissing,
            },
            MigrationStep {
                from: LEGACY_KNOWLEDGE_DIR,
                to: KNOWLEDGE_DIR,
                action: MigrationAction::SkippedTargetExists,
            },
        ],
    };
    assert_eq!(mixed.migrated().len(), 1);
    assert_eq!(mixed.migrated()[0].from, LEGACY_META_DIR);
    assert_eq!(mixed.merged().len(), 1);
    assert_eq!(mixed.merged()[0].from, LEGACY_QMAI_DIR);
    assert_eq!(mixed.skipped().len(), 2);
    assert!(!mixed.is_noop());

    let merged_only = MigrationReport {
        steps: vec![MigrationStep {
            from: LEGACY_QMAI_DIR,
            to: META_DIR,
            action: MigrationAction::Merged,
        }],
    };
    assert!(!merged_only.is_noop());

    let migrated_only = MigrationReport {
        steps: vec![MigrationStep {
            from: LEGACY_KNOWLEDGE_DIR,
            to: KNOWLEDGE_DIR,
            action: MigrationAction::Migrated,
        }],
    };
    assert!(!migrated_only.is_noop());
}

#[test]
fn migration_conflict_report_has_conflicts_checks_conflicting_list() {
    let clean = MigrationConflictReport {
        from: LEGACY_META_DIR,
        to: META_DIR,
        only_in_legacy: vec!["only.md".to_string()],
        identical: vec!["same.json".to_string()],
        conflicting: Vec::new(),
    };
    assert!(!clean.has_conflicts());

    let conflicted = MigrationConflictReport {
        from: LEGACY_KNOWLEDGE_DIR,
        to: KNOWLEDGE_DIR,
        only_in_legacy: Vec::new(),
        identical: Vec::new(),
        conflicting: vec!["diff.md".to_string()],
    };
    assert!(conflicted.has_conflicts());
}

#[test]
fn symlink_guard_helpers_accept_regular_paths_and_reject_outside_root() {
    let dir = TempDir::new("guards-basic");
    let other = TempDir::new("guards-other");
    dir.seed_file("sub/file.txt", "hello");

    reject_if_symlink_or_reparse(dir.path(), "根目录").expect("dir Ok");
    reject_if_symlink_or_reparse(&dir.join("sub/file.txt"), "普通文件").expect("file Ok");
    reject_if_symlink_or_reparse(&dir.join("absent.txt"), "缺失路径").expect("missing Ok");

    ensure_no_symlink_under_root(dir.path(), &dir.join("sub/file.txt"), "目标")
        .expect("existing child under root Ok");
    ensure_no_symlink_under_root(dir.path(), &dir.join("future/a/b.txt"), "目标")
        .expect("missing nested child under root Ok");

    let err_out = ensure_no_symlink_under_root(dir.path(), &other.join("escape.txt"), "目标路径")
        .expect_err("path outside root must fail");
    assert!(err_out.contains("超出项目根目录"), "{err_out}");
}

#[cfg(unix)]
#[test]
fn symlink_guard_helpers_reject_symlinks_and_enotdir() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("guards-unix");
    let outside = TempDir::new("guards-unix-out");
    dir.seed_file("real.txt", "data");
    outside.seed_file("secret.txt", "secret");

    let file_link = dir.join("file_link");
    symlink(outside.join("secret.txt"), &file_link).expect("create file symlink");
    let err_file = reject_if_symlink_or_reparse(&file_link, "测试文件")
        .expect_err("file symlink must be rejected");
    assert!(
        err_file.contains("安全拒绝") && err_file.contains("测试文件"),
        "{err_file}"
    );

    let dir_link = dir.join("dir_link");
    symlink(outside.path(), &dir_link).expect("create dir symlink");
    let err_dir = reject_if_symlink_or_reparse(&dir_link, "测试目录")
        .expect_err("dir symlink must be rejected");
    assert!(err_dir.contains("安全拒绝"), "{err_dir}");

    let dangling = dir.join("dangling");
    symlink(outside.join("nonexistent"), &dangling).expect("create dangling symlink");
    assert!(reject_if_symlink_or_reparse(&dangling, "悬空链接").is_err());

    let err_enotdir = reject_if_symlink_or_reparse(&dir.join("real.txt").join("child"), "子路径")
        .expect_err("ENOTDIR must fail metadata check");
    assert!(err_enotdir.contains("元数据失败"), "{err_enotdir}");

    let err_root_sym = ensure_no_symlink_under_root(&dir_link, &dir_link.join("a.txt"), "目标")
        .expect_err("symlink root must be rejected");
    assert!(err_root_sym.contains("项目根目录"), "{err_root_sym}");

    let err_mid_sym = ensure_no_symlink_under_root(dir.path(), &dir_link.join("a.txt"), "目标")
        .expect_err("symlink intermediate component must be rejected");
    assert!(err_mid_sym.contains("安全拒绝"), "{err_mid_sym}");
}

#[test]
fn migrate_project_dirs_covers_rename_merge_skip_and_file_placeholders() {
    // 1. 空目录 -> 全跳过、is_noop。
    let empty = TempDir::new("mig-empty");
    let empty_report = migrate_project_dirs(empty.path()).expect("empty migrate Ok");
    assert!(empty_report.is_noop());
    assert_eq!(empty_report.skipped().len(), 3);

    // 2. 三旧目录并存：.llm-wiki 整目录 rename，.qmai 合并进 .niko-buddy，wiki 整目录 rename。
    let root = TempDir::new("mig-all");
    root.seed_file(".llm-wiki/only_llm.txt", "llm");
    root.seed_file(".llm-wiki/same.json", r#"{"k":1}"#);
    root.seed_file(".llm-wiki/diff.json", "llm-wins");
    root.seed_file(".qmai/nested/only_qmai.txt", "qmai-unique");
    root.seed_file(".qmai/same.json", r#"{"k":1}"#);
    root.seed_file(".qmai/diff.json", "qmai-backup");
    root.seed_file("wiki/chapters/ch1.md", "# Chapter 1");

    let report = migrate_project_dirs(root.path()).expect("full migration succeeds");
    assert!(!report.is_noop());
    assert_eq!(report.steps.len(), 3);
    assert_eq!(report.steps[0].action, MigrationAction::Migrated);
    assert_eq!(report.steps[1].action, MigrationAction::Merged);
    assert_eq!(report.steps[2].action, MigrationAction::Migrated);
    assert_eq!(report.migrated().len(), 2);
    assert_eq!(report.merged().len(), 1);
    assert!(report.skipped().is_empty());

    assert!(!root.join(LEGACY_META_DIR).exists());
    assert!(!root.join(LEGACY_QMAI_DIR).exists());
    assert!(!root.join(LEGACY_KNOWLEDGE_DIR).exists());
    assert_eq!(
        fs::read_to_string(root.join(".niko-buddy/only_llm.txt")).unwrap(),
        "llm"
    );
    assert_eq!(
        fs::read_to_string(root.join(".niko-buddy/nested/only_qmai.txt")).unwrap(),
        "qmai-unique"
    );
    assert_eq!(
        fs::read_to_string(root.join(".niko-buddy/same.json")).unwrap(),
        r#"{"k":1}"#
    );
    assert_eq!(
        fs::read_to_string(root.join(".niko-buddy/diff.json")).unwrap(),
        "llm-wins"
    );
    assert_eq!(
        fs::read_to_string(root.join("legacy-conflicts/.qmai/diff.json")).unwrap(),
        "qmai-backup"
    );
    assert_eq!(
        fs::read_to_string(root.join("QM/chapters/ch1.md")).unwrap(),
        "# Chapter 1"
    );

    // 幂等复跑 -> is_noop。
    let second = migrate_project_dirs(root.path()).expect("repeat migrate Ok");
    assert!(second.is_noop());

    // 3. 目标被普通文件占位 & 源为普通文件而目标为目录 -> 均 SkippedTargetExists。
    let blocked = TempDir::new("mig-blocked");
    blocked.seed_file("wiki/ch.md", "legacy");
    fs::write(blocked.join(KNOWLEDGE_DIR), "file-blocks-qm").expect("write QM file");
    fs::write(blocked.join(LEGACY_META_DIR), "file-as-source").expect("write legacy meta file");
    fs::create_dir_all(blocked.join(META_DIR)).expect("create meta dir");

    let blocked_report = migrate_project_dirs(blocked.path()).expect("placeholder skip Ok");
    assert!(blocked_report.is_noop());
    assert_eq!(
        blocked_report.steps[0].action,
        MigrationAction::SkippedTargetExists
    );
    assert_eq!(
        blocked_report.steps[2].action,
        MigrationAction::SkippedTargetExists
    );
    assert!(blocked.join("wiki/ch.md").is_file());
    assert!(blocked.join(LEGACY_META_DIR).is_file());
}

#[test]
fn migrate_project_dirs_rolls_back_renames_and_merges_when_later_step_fails() {
    let root = TempDir::new("mig-rollback");
    // Step 1 (.llm-wiki -> .niko-buddy): 将成功 rename。
    root.seed_file(".llm-wiki/a.txt", "from-llm");
    // Step 2 (.qmai -> .niko-buddy): 将成功合并 1 个文件。
    root.seed_file(".qmai/b.txt", "from-qmai");
    // Step 3 (wiki -> QM): QM/blocker 为普通文件而 wiki/blocker/sub.md 试图落盘其下 -> 跨平台必败。
    root.seed_file("wiki/blocker/sub.md", "will-fail");
    root.seed_file("QM/blocker", "blocks-subdir");

    let err = migrate_project_dirs(root.path())
        .expect_err("step 3 failure must abort and roll back steps 1 and 2");
    assert!(
        err.contains("已回滚 1/1 步已完成迁移、1 个已合并文件"),
        "unexpected rollback error: {err}"
    );
    assert!(
        !root.join(META_DIR).exists(),
        "Step 1 rename 应已回滚为 .llm-wiki"
    );
    assert_eq!(
        fs::read_to_string(root.join(".llm-wiki/a.txt")).unwrap(),
        "from-llm"
    );
    assert_eq!(
        fs::read_to_string(root.join(".qmai/b.txt")).unwrap(),
        "from-qmai"
    );
    assert_eq!(
        fs::read_to_string(root.join("wiki/blocker/sub.md")).unwrap(),
        "will-fail"
    );
}

#[cfg(unix)]
#[test]
fn migrate_project_dirs_and_apply_step_reject_symlinks_and_non_dir_root() {
    use std::os::unix::fs::symlink;

    let outside = TempDir::new("mig-sym-out");
    outside.seed_file("ext.txt", "external");

    // 1. Step 3 的源 wiki 为符号链接 -> 拒绝并回滚 Step 1。
    let r1 = TempDir::new("mig-sym-src");
    r1.seed_file(".llm-wiki/a.txt", "keep");
    symlink(outside.path(), r1.join(LEGACY_KNOWLEDGE_DIR)).expect("symlink wiki");
    let err_src = migrate_project_dirs(r1.path()).expect_err("symlink source must fail");
    assert!(err_src.contains("迁移源路径不允许为符号链接"), "{err_src}");
    assert!(r1.join(".llm-wiki/a.txt").is_file());
    assert!(!r1.join(META_DIR).exists());

    // 2. 目标 QM 为符号链接 -> 拒绝。
    let r2 = TempDir::new("mig-sym-dst");
    r2.seed_file("wiki/a.txt", "data");
    symlink(outside.path(), r2.join(KNOWLEDGE_DIR)).expect("symlink QM");
    let err_dst = migrate_project_dirs(r2.path()).expect_err("symlink target must fail");
    assert!(
        err_dst.contains("迁移目标路径不允许为符号链接"),
        "{err_dst}"
    );
    assert!(r2.join("wiki/a.txt").is_file());

    // 3. 项目根本身为符号链接 -> 拒绝。
    let link_root = outside.join("root-link");
    symlink(r2.path(), &link_root).expect("symlink root");
    let err_root = migrate_project_dirs(&link_root).expect_err("symlink root must fail");
    assert!(err_root.contains("项目根目录"), "{err_root}");

    // 4. root 为普通文件 -> symlink_metadata(root/.llm-wiki) 在 Unix 触发 ENOTDIR。
    let file_root = outside.join("ext.txt");
    let err_file_root =
        migrate_project_dirs(&file_root).expect_err("regular file root must fail on Unix");
    assert!(err_file_root.contains("读取迁移源"), "{err_file_root}");
}

#[test]
fn migrate_project_dirs_dry_run_predicts_all_four_actions_without_mutations() {
    let empty = TempDir::new("dry-empty");
    let r_empty = migrate_project_dirs_dry_run(empty.path());
    assert!(r_empty.is_noop());
    assert_eq!(r_empty.steps.len(), 3);
    assert!(r_empty
        .steps
        .iter()
        .all(|s| s.action == MigrationAction::SkippedSourceMissing));

    let mixed = TempDir::new("dry-mixed");
    // .llm-wiki 存在、.niko-buddy 存在（均为目录）-> Merged；.qmai 不存在 -> SkippedSourceMissing；
    // wiki 为目录、QM 为文件 -> SkippedTargetExists。
    mixed.seed_file(".llm-wiki/a.txt", "a");
    mixed.seed_file(".niko-buddy/b.txt", "b");
    mixed.seed_file("wiki/c.txt", "c");
    fs::write(mixed.join(KNOWLEDGE_DIR), "file-blocker").expect("write QM file");

    let r_mixed = migrate_project_dirs_dry_run(mixed.path());
    assert_eq!(r_mixed.steps[0].action, MigrationAction::Merged);
    assert_eq!(
        r_mixed.steps[1].action,
        MigrationAction::SkippedSourceMissing
    );
    assert_eq!(
        r_mixed.steps[2].action,
        MigrationAction::SkippedTargetExists
    );
    // dry-run 不触碰磁盘。
    assert!(mixed.join(".llm-wiki/a.txt").is_file());
    assert!(mixed.join("wiki/c.txt").is_file());

    // 可直接迁移场景。
    let renamable = TempDir::new("dry-rename");
    renamable.seed_file(".qmai/x.txt", "x");
    renamable.seed_file("wiki/y.txt", "y");
    let r_ren = migrate_project_dirs_dry_run(renamable.path());
    assert_eq!(r_ren.steps[0].action, MigrationAction::SkippedSourceMissing);
    assert_eq!(r_ren.steps[1].action, MigrationAction::Migrated);
    assert_eq!(r_ren.steps[2].action, MigrationAction::Migrated);
    assert!(!renamable.join(META_DIR).exists());
    assert!(!renamable.join(KNOWLEDGE_DIR).exists());
}

#[test]
fn migrate_project_dirs_conflicts_classifies_all_cases_read_only() {
    let empty = TempDir::new("conf-empty");
    assert!(migrate_project_dirs_conflicts(empty.path())
        .expect("empty conflicts Ok")
        .is_empty());

    let only_legacy = TempDir::new("conf-legacy-only");
    only_legacy.seed_file("wiki/a.md", "a");
    assert!(migrate_project_dirs_conflicts(only_legacy.path())
        .expect("legacy-only conflicts Ok")
        .is_empty());

    let root = TempDir::new("conf-full");
    // .llm-wiki vs .niko-buddy：覆盖 only_in_legacy、identical、内容冲突、目标为目录冲突。
    root.seed_file(".llm-wiki/sub/only.md", "only");
    root.seed_file(".llm-wiki/same.json", "{}");
    root.seed_file(".niko-buddy/same.json", "{}");
    root.seed_file(".llm-wiki/diff.json", "old");
    root.seed_file(".niko-buddy/diff.json", "new");
    root.seed_file(".llm-wiki/slot", "legacy-file");
    fs::create_dir_all(root.join(".niko-buddy/slot")).expect("create target dir named slot");

    // wiki vs QM（文件占位）-> conflicting = ["."]。
    root.seed_file("wiki/ch1.md", "ch1");
    fs::write(root.join(KNOWLEDGE_DIR), "placeholder-file").expect("write QM placeholder");

    let reports = migrate_project_dirs_conflicts(root.path()).expect("conflicts scan Ok");
    assert_eq!(reports.len(), 2);

    let meta = reports
        .iter()
        .find(|r| r.from == LEGACY_META_DIR)
        .expect("meta conflict report");
    assert_eq!(meta.to, META_DIR);
    assert_eq!(meta.only_in_legacy, ["sub/only.md"]);
    assert_eq!(meta.identical, ["same.json"]);
    assert_eq!(meta.conflicting, ["diff.json", "slot"]);
    assert!(meta.has_conflicts());

    let knowledge = reports
        .iter()
        .find(|r| r.from == LEGACY_KNOWLEDGE_DIR)
        .expect("knowledge conflict report");
    assert_eq!(knowledge.conflicting, ["."]);
    assert!(knowledge.has_conflicts());

    // 只读断言：原文件全部不动。
    assert!(root.join(".llm-wiki/sub/only.md").is_file());
    assert!(!root.join(".niko-buddy/sub/only.md").exists());
}

#[cfg(unix)]
#[test]
fn migrate_project_dirs_conflicts_rejects_symlinks_and_enotdir() {
    use std::os::unix::fs::symlink;

    let outside = TempDir::new("conf-unix-out");
    outside.seed_file("x.md", "x");

    let r1 = TempDir::new("conf-unix-sym");
    symlink(outside.path(), r1.join(LEGACY_KNOWLEDGE_DIR)).expect("symlink legacy");
    r1.seed_file("QM/a.md", "a");
    let err1 = migrate_project_dirs_conflicts(r1.path()).expect_err("symlink legacy must fail");
    assert!(err1.contains("安全拒绝"), "{err1}");

    let r2 = TempDir::new("conf-unix-enotdir");
    r2.seed_file("wiki/blocker/sub.md", "sub");
    r2.seed_file("QM/blocker", "file-blocks");
    let err2 =
        migrate_project_dirs_conflicts(r2.path()).expect_err("ENOTDIR target path must fail");
    assert!(!err2.is_empty());
}

#[test]
fn merge_legacy_into_target_handles_dir_slot_conflict_empty_dirs_and_backup_error() {
    let root = TempDir::new("merge-direct");
    root.seed_file("wiki/unique/a.md", "unique");
    root.seed_file("wiki/same.md", "same-bytes");
    root.seed_file("QM/same.md", "same-bytes");
    root.seed_file("wiki/diff_same_len.md", "aaaa");
    root.seed_file("QM/diff_same_len.md", "bbbb");
    // 旧侧是普通文件、目标侧是同名目录 -> 走冲突备份分支。
    root.seed_file("wiki/slot", "legacy-file-vs-dir");
    fs::create_dir_all(root.join("QM/slot")).expect("create QM/slot dir");
    fs::create_dir_all(root.join("wiki/empty_a/empty_b")).expect("create nested empty dirs");

    let mut record = MergeRecord::default();
    merge_legacy_into_target(
        root.path(),
        LEGACY_KNOWLEDGE_DIR,
        KNOWLEDGE_DIR,
        &mut record,
    )
    .expect("merge succeeds");

    assert_eq!(record.moved_in.len(), 1);
    assert_eq!(record.discarded.len(), 1);
    assert_eq!(record.backed_up.len(), 2);
    assert_eq!(
        fs::read_to_string(root.join("QM/unique/a.md")).unwrap(),
        "unique"
    );
    assert_eq!(
        fs::read_to_string(root.join("legacy-conflicts/wiki/diff_same_len.md")).unwrap(),
        "aaaa"
    );
    assert_eq!(
        fs::read_to_string(root.join("legacy-conflicts/wiki/slot")).unwrap(),
        "legacy-file-vs-dir"
    );
    assert!(!root.join(LEGACY_KNOWLEDGE_DIR).exists());

    // 冲突备份目录被普通文件占用 -> 合并备份阶段报错。
    let blocked = TempDir::new("merge-bak-blocked");
    blocked.seed_file("wiki/conflict.md", "old");
    blocked.seed_file("QM/conflict.md", "new");
    blocked.seed_file("legacy-conflicts/wiki", "blocks-backup-dir");
    let mut rec_err = MergeRecord::default();
    let err = merge_legacy_into_target(
        blocked.path(),
        LEGACY_KNOWLEDGE_DIR,
        KNOWLEDGE_DIR,
        &mut rec_err,
    )
    .expect_err("backup path blocked by regular file must fail");
    assert!(!err.is_empty());
}

#[test]
fn ensure_parent_dir_safe_creates_nested_dirs_and_rejects_escape_or_file_blocker() {
    let dir = TempDir::new("parent-safe");
    let other = TempDir::new("parent-other");

    let leaf = dir.join("a/b/c/leaf.txt");
    ensure_parent_dir_safe(dir.path(), &leaf).expect("create nested parents");
    assert!(dir.join("a/b/c").is_dir());
    assert!(!leaf.exists());
    // 幂等再次调用。
    ensure_parent_dir_safe(dir.path(), &leaf).expect("existing parents Ok");

    // 越界目标。
    let err_escape = ensure_parent_dir_safe(dir.path(), &other.join("x/y.txt"))
        .expect_err("path outside root must fail");
    assert!(err_escape.contains("超出项目根目录"), "{err_escape}");

    // path == root 时 parent 位于 root 之外。
    let err_root = ensure_parent_dir_safe(dir.path(), dir.path())
        .expect_err("root itself has parent outside root");
    assert!(err_root.contains("目标父目录超出项目根目录"), "{err_root}");

    // 中间父路径被普通文件占用。
    dir.seed_file("blocker", "not-a-dir");
    let err_blocker = ensure_parent_dir_safe(dir.path(), &dir.join("blocker/leaf.txt"))
        .expect_err("file blocking parent dir must fail");
    #[cfg(windows)]
    assert!(err_blocker.contains("路径不是目录"), "{err_blocker}");
    #[cfg(unix)]
    assert!(
        err_blocker.contains("元数据失败") || err_blocker.contains("路径不是目录"),
        "{err_blocker}"
    );
}

#[test]
fn prune_empty_dirs_removes_empty_subtrees_keeps_non_empty_and_skips_missing() {
    let dir = TempDir::new("prune");

    // 缺失目录返回 Ok(())。
    prune_empty_dirs(&dir.join("does-not-exist")).expect("missing dir is Ok");

    // 全空嵌套子树全部剪除。
    let all_empty = dir.join("all_empty");
    fs::create_dir_all(all_empty.join("a/b/c")).expect("create empty tree");
    prune_empty_dirs(&all_empty).expect("prune all empty");
    assert!(!all_empty.exists());

    // 混合树：仅剪空分支，保留含文件分支。
    let mixed = dir.join("mixed");
    fs::create_dir_all(mixed.join("empty_branch/deep")).expect("create empty branch");
    fs::create_dir_all(mixed.join("keep_branch")).expect("create keep branch");
    fs::write(mixed.join("keep_branch/keep.txt"), "stay").expect("write keep");

    prune_empty_dirs(&mixed).expect("prune mixed");
    assert!(!mixed.join("empty_branch").exists());
    assert!(mixed.join("keep_branch/keep.txt").is_file());
}

#[cfg(unix)]
#[test]
fn prune_empty_dirs_never_follows_or_removes_symlinks() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("prune-sym");
    let external_empty = TempDir::new("prune-ext-empty");

    // 顶层即为符号链接 -> 直接返回 Ok 且不碰外部目录。
    let top_link = dir.join("top_link");
    symlink(external_empty.path(), &top_link).expect("create top symlink");
    prune_empty_dirs(&top_link).expect("symlink top dir skipped");
    assert!(external_empty.path().is_dir());
    assert!(fs::symlink_metadata(&top_link).is_ok());

    // 子项为指向外部空目录的符号链接 -> 跳过不递归，外部空目录保持存在。
    let parent = dir.join("parent");
    fs::create_dir_all(&parent).expect("create parent");
    symlink(external_empty.path(), parent.join("child_link")).expect("create child symlink");
    prune_empty_dirs(&parent).expect("prune parent with symlink child");
    assert!(external_empty.path().is_dir());
    assert!(parent.is_dir(), "含符号链接子项的父目录非空不得删除");
}

#[test]
fn rollback_merges_covers_empty_success_missing_conflicts_and_escape_errors() {
    let dir = TempDir::new("rb-merge");
    let outside = TempDir::new("rb-merge-out");

    // 1. 空记录。
    assert_eq!(rollback_merges(dir.path(), &[]), (0, Vec::new()));

    // 2. 多条记录逆序正常回滚（含自动重建已被删空的旧父目录）。
    dir.seed_file(".niko-buddy/sub/moved.md", "moved-body");
    dir.seed_file("legacy-conflicts/.qmai/conf.md", "backup-body");
    let rec1 = MergeRecord {
        moved_in: vec![(
            dir.join(".qmai/sub/moved.md"),
            dir.join(".niko-buddy/sub/moved.md"),
        )],
        backed_up: vec![(
            dir.join(".qmai/conf.md"),
            dir.join("legacy-conflicts/.qmai/conf.md"),
        )],
        discarded: Vec::new(),
    };
    let rec2 = MergeRecord {
        // 缺失的 dst / backup 静默跳过。
        moved_in: vec![(
            dir.join(".llm-wiki/gone.md"),
            dir.join(".niko-buddy/gone.md"),
        )],
        backed_up: vec![(
            dir.join(".llm-wiki/gone_bak.md"),
            dir.join("legacy-conflicts/.llm-wiki/gone_bak.md"),
        )],
        discarded: Vec::new(),
    };
    let (ok_count, ok_failed) = rollback_merges(dir.path(), &[rec1, rec2]);
    assert_eq!(ok_count, 2);
    assert!(ok_failed.is_empty());
    assert_eq!(
        fs::read_to_string(dir.join(".qmai/sub/moved.md")).unwrap(),
        "moved-body"
    );
    assert_eq!(
        fs::read_to_string(dir.join(".qmai/conf.md")).unwrap(),
        "backup-body"
    );
    assert!(!dir.join(".niko-buddy/sub/moved.md").exists());

    // 3. 回滚冲突（src 已重新出现）同时覆盖 backed_up 与 moved_in。
    dir.seed_file(".qmai/recreated_bak.md", "new-bak");
    dir.seed_file("legacy-conflicts/.qmai/recreated_bak.md", "old-bak");
    dir.seed_file(".qmai/recreated_mov.md", "new-mov");
    dir.seed_file(".niko-buddy/recreated_mov.md", "old-mov");
    let conflict_rec = MergeRecord {
        moved_in: vec![(
            dir.join(".qmai/recreated_mov.md"),
            dir.join(".niko-buddy/recreated_mov.md"),
        )],
        backed_up: vec![(
            dir.join(".qmai/recreated_bak.md"),
            dir.join("legacy-conflicts/.qmai/recreated_bak.md"),
        )],
        discarded: Vec::new(),
    };
    let (c_count, c_failed) = rollback_merges(dir.path(), &[conflict_rec]);
    assert_eq!(c_count, 0);
    assert_eq!(c_failed.len(), 2);
    assert!(c_failed.iter().all(|s| s.contains("target already exists")));
    assert_eq!(
        fs::read_to_string(dir.join(".qmai/recreated_bak.md")).unwrap(),
        "new-bak"
    );
    assert_eq!(
        fs::read_to_string(dir.join(".qmai/recreated_mov.md")).unwrap(),
        "new-mov"
    );

    // 4. ensure_parent_dir_safe 越界失败同时覆盖 backed_up 与 moved_in 的错误分支。
    dir.seed_file("legacy-conflicts/.qmai/esc_bak.md", "bak");
    dir.seed_file(".niko-buddy/esc_mov.md", "mov");
    let escape_rec = MergeRecord {
        moved_in: vec![(
            outside.join("esc_mov.md"),
            dir.join(".niko-buddy/esc_mov.md"),
        )],
        backed_up: vec![(
            outside.join("esc_bak.md"),
            dir.join("legacy-conflicts/.qmai/esc_bak.md"),
        )],
        discarded: Vec::new(),
    };
    let (e_count, e_failed) = rollback_merges(dir.path(), &[escape_rec]);
    assert_eq!(e_count, 0);
    assert_eq!(e_failed.len(), 2);
    assert!(e_failed.iter().all(|s| s.contains("超出项目根目录")));
}

#[test]
fn rollback_renames_covers_empty_success_missing_conflict_and_rename_failure() {
    let dir = TempDir::new("rb-rename");
    assert_eq!(rollback_renames(dir.path(), &[]), (0, Vec::new()));

    // 1. 多步逆序成功回滚 + 缺失 current 静默跳过。
    dir.seed_file(".niko-buddy/m.txt", "meta");
    dir.seed_file("QM/k.txt", "knowledge");
    let (ok_count, ok_failed) = rollback_renames(
        dir.path(),
        &[
            (LEGACY_META_DIR, META_DIR),
            (LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR),
            (LEGACY_QMAI_DIR, "nonexistent-current"),
        ],
    );
    assert_eq!(ok_count, 2);
    assert!(ok_failed.is_empty());
    assert_eq!(
        fs::read_to_string(dir.join(".llm-wiki/m.txt")).unwrap(),
        "meta"
    );
    assert_eq!(
        fs::read_to_string(dir.join("wiki/k.txt")).unwrap(),
        "knowledge"
    );

    // 2. 目标旧名已存在 -> 冲突上报、不覆盖。
    dir.seed_file(".niko-buddy/moved.txt", "moved");
    let (c_count, c_failed) = rollback_renames(dir.path(), &[(LEGACY_META_DIR, META_DIR)]);
    assert_eq!(c_count, 0);
    assert_eq!(c_failed.len(), 1);
    assert!(c_failed[0].contains("target already exists"));
    assert_eq!(
        fs::read_to_string(dir.join(".llm-wiki/m.txt")).unwrap(),
        "meta"
    );

    // 3. rename 目标父目录不存在 -> 跨平台触发 fs::rename 失败分支。
    let (f_count, f_failed) =
        rollback_renames(dir.path(), &[("missing_parent/old_meta", META_DIR)]);
    assert_eq!(f_count, 0);
    assert_eq!(f_failed.len(), 1);
    assert!(f_failed[0].contains(".niko-buddy->missing_parent/old_meta"));
    assert!(dir.join(".niko-buddy/moved.txt").is_file());
}

#[test]
fn collect_relative_files_collects_nested_paths_and_handles_errors() {
    let dir = TempDir::new("collect-rel");
    let empty = dir.join("empty");
    fs::create_dir_all(&empty).expect("create empty");
    let mut empty_out = Vec::new();
    collect_relative_files(&empty, &empty, &mut empty_out).expect("empty dir Ok");
    assert!(empty_out.is_empty());

    let tree = dir.join("tree");
    fs::create_dir_all(tree.join("a/b/empty_leaf")).expect("create nested tree");
    fs::write(tree.join("top.md"), "1").expect("write top");
    fs::write(tree.join("a/mid.md"), "2").expect("write mid");
    fs::write(tree.join("a/b/deep.md"), "3").expect("write deep");

    let mut collected = Vec::new();
    collect_relative_files(&tree, &tree, &mut collected).expect("collect tree Ok");
    collected.sort();
    assert_eq!(collected, ["a/b/deep.md", "a/mid.md", "top.md"]);

    // 缺失目录 -> 读取目录失败。
    let mut err_out = Vec::new();
    let err_missing = collect_relative_files(&tree, &dir.join("absent"), &mut err_out)
        .expect_err("missing dir must fail");
    assert!(err_missing.contains("读取目录"), "{err_missing}");

    // base 非 dir 祖先 -> 计算相对路径失败。
    let wrong_base = dir.join("other_base");
    fs::create_dir_all(&wrong_base).expect("create wrong base");
    let mut bad_out = Vec::new();
    let err_prefix = collect_relative_files(&wrong_base, &tree, &mut bad_out)
        .expect_err("mismatched base must fail strip_prefix");
    assert!(err_prefix.contains("计算相对路径"), "{err_prefix}");
}

#[cfg(unix)]
#[test]
fn collect_relative_files_skips_file_and_dir_symlinks() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("collect-sym");
    let outside = TempDir::new("collect-sym-out");
    outside.seed_file("secret.md", "secret");

    let tree = dir.join("tree");
    fs::create_dir_all(&tree).expect("create tree");
    fs::write(tree.join("normal.md"), "ok").expect("write normal");
    symlink(outside.join("secret.md"), tree.join("file_link.md")).expect("file symlink");
    symlink(outside.path(), tree.join("dir_link")).expect("dir symlink");

    let mut out = Vec::new();
    collect_relative_files(&tree, &tree, &mut out).expect("collect with symlinks Ok");
    assert_eq!(out, ["normal.md"]);
}

#[test]
fn files_identical_covers_empty_binary_lengths_missing_and_unreadable_dirs() {
    let dir = TempDir::new("identical");
    let e1 = dir.join("e1.bin");
    let e2 = dir.join("e2.bin");
    fs::write(&e1, b"").expect("write e1");
    fs::write(&e2, b"").expect("write e2");
    assert!(files_identical(&e1, &e2).expect("empty identical"));

    let b1 = dir.join("b1.bin");
    let b2 = dir.join("b2.bin");
    let b3 = dir.join("b3.bin");
    let b4 = dir.join("b4.bin");
    fs::write(&b1, [0u8, 1, 2, 255]).expect("write b1");
    fs::write(&b2, [0u8, 1, 2, 255]).expect("write b2");
    fs::write(&b3, [0u8, 1, 2, 254]).expect("write b3");
    fs::write(&b4, [0u8, 1, 2]).expect("write b4");

    assert!(files_identical(&b1, &b2).expect("same bytes"));
    assert!(!files_identical(&b1, &b3).expect("same len different bytes"));
    assert!(!files_identical(&b1, &b4).expect("different lengths"));

    // 缺失文件分别覆盖 a 与 b 的 metadata 失败分支。
    let err_a = files_identical(&dir.join("missing_a"), &b1).expect_err("missing a");
    assert!(err_a.contains("读取元数据"), "{err_a}");
    let err_b = files_identical(&b1, &dir.join("missing_b")).expect_err("missing b");
    assert!(err_b.contains("读取元数据"), "{err_b}");

    // 构造与目录 metadata.len() 等长的普通文件，跨平台触发 fs::read(a) 与 fs::read(b) 错误分支。
    let sub = dir.join("unreadable_dir");
    fs::create_dir_all(&sub).expect("create sub dir");
    let sub_len = fs::metadata(&sub).expect("sub metadata").len();
    if sub_len <= 1024 * 1024 {
        let same_len = dir.join("same_len.bin");
        fs::write(&same_len, vec![0u8; sub_len as usize]).expect("write same len");
        let err_read_a = files_identical(&sub, &same_len).expect_err("reading dir a must fail");
        assert!(err_read_a.contains("读取文件"), "{err_read_a}");
        let err_read_b = files_identical(&same_len, &sub).expect_err("reading dir b must fail");
        assert!(err_read_b.contains("读取文件"), "{err_read_b}");
    }
}

#[test]
fn rename_dir_if_safe_covers_migrate_skip_and_rename_failure() {
    let dir = TempDir::new("rename-safe");

    // 源缺失 -> SkippedSourceMissing。
    assert_eq!(
        rename_dir_if_safe(dir.path(), "absent", "dest").expect("missing source Ok"),
        MigrationAction::SkippedSourceMissing
    );

    // 源存在、目标缺失 -> Migrated。
    dir.seed_file("src_a/file.txt", "payload");
    assert_eq!(
        rename_dir_if_safe(dir.path(), "src_a", "dst_a").expect("rename succeeds"),
        MigrationAction::Migrated
    );
    assert!(!dir.join("src_a").exists());
    assert_eq!(
        fs::read_to_string(dir.join("dst_a/file.txt")).unwrap(),
        "payload"
    );

    // 源与目标均存在 -> SkippedTargetExists。
    dir.seed_file("src_b/file.txt", "b");
    assert_eq!(
        rename_dir_if_safe(dir.path(), "src_b", "dst_a").expect("existing target skips"),
        MigrationAction::SkippedTargetExists
    );
    assert!(dir.join("src_b/file.txt").is_file());

    // 目标父目录不存在 -> 触发 fs::rename 失败错误分支。
    let err_rename = rename_dir_if_safe(dir.path(), "src_b", "missing_parent/dst_c")
        .expect_err("rename into missing parent must fail");
    assert!(err_rename.contains("迁移目录"), "{err_rename}");
}

#[cfg(unix)]
#[test]
fn rename_dir_if_safe_rejects_symlinks_and_enotdir() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("rename-safe-unix");
    let outside = TempDir::new("rename-safe-out");
    dir.seed_file("regular.txt", "plain");
    dir.seed_file("real_src/x.txt", "x");

    let sym_src = dir.join("sym_src");
    symlink(outside.path(), &sym_src).expect("symlink src");
    let err_src =
        rename_dir_if_safe(dir.path(), "sym_src", "dst_1").expect_err("symlink source must fail");
    assert!(err_src.contains("安全拒绝：迁移源路径"), "{err_src}");

    let sym_dst = dir.join("sym_dst");
    symlink(outside.path(), &sym_dst).expect("symlink dst");
    let err_dst = rename_dir_if_safe(dir.path(), "real_src", "sym_dst")
        .expect_err("symlink target must fail");
    assert!(err_dst.contains("安全拒绝：迁移目标路径"), "{err_dst}");

    let sym_root = outside.join("root_link");
    symlink(dir.path(), &sym_root).expect("symlink root");
    let err_root =
        rename_dir_if_safe(&sym_root, "real_src", "dst_2").expect_err("symlink root must fail");
    assert!(err_root.contains("安全拒绝：项目根目录"), "{err_root}");

    let err_src_enotdir = rename_dir_if_safe(dir.path(), "regular.txt/child", "dst_3")
        .expect_err("ENOTDIR source must fail");
    assert!(err_src_enotdir.contains("读取迁移源"), "{err_src_enotdir}");

    let err_dst_enotdir = rename_dir_if_safe(dir.path(), "real_src", "regular.txt/child")
        .expect_err("ENOTDIR target must fail");
    assert!(
        err_dst_enotdir.contains("读取迁移目标"),
        "{err_dst_enotdir}"
    );
}

#[test]
fn migrate_and_conflicts_reject_junction_or_symlink_cross_platform() {
    let outside = TempDir::new("mig-xp-out");
    outside.seed_file("ext.txt", "external");

    let make_dir_link = |target: &Path, link: &Path| -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(target, link).is_ok()
                || std::process::Command::new("cmd")
                    .args([
                        "/c",
                        "mklink",
                        "/J",
                        &link.to_string_lossy(),
                        &target.to_string_lossy(),
                    ])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (target, link);
            false
        }
    };
    let remove_dir_link = |link: &Path| {
        #[cfg(windows)]
        let _ = fs::remove_dir(link);
        #[cfg(not(windows))]
        let _ = fs::remove_file(link);
    };

    let r1 = TempDir::new("mig-xp-src");
    let link_src = r1.join(LEGACY_KNOWLEDGE_DIR);
    if make_dir_link(outside.path(), &link_src) {
        let err = migrate_project_dirs(r1.path()).unwrap_err();
        assert!(err.contains("迁移源路径不允许为符号链接"), "{err}");
        let err_conf = migrate_project_dirs_conflicts(r1.path()).unwrap_err();
        assert!(err_conf.contains("安全拒绝"), "{err_conf}");
        remove_dir_link(&link_src);
    }

    let r2 = TempDir::new("mig-xp-dst");
    r2.seed_file("wiki/a.txt", "data");
    let link_dst = r2.join(KNOWLEDGE_DIR);
    if make_dir_link(outside.path(), &link_dst) {
        let err = migrate_project_dirs(r2.path()).unwrap_err();
        assert!(err.contains("迁移目标路径不允许为符号链接"), "{err}");
        let err_conf = migrate_project_dirs_conflicts(r2.path()).unwrap_err();
        assert!(err_conf.contains("安全拒绝"), "{err_conf}");
        remove_dir_link(&link_dst);
    }

    let r3 = TempDir::new("mig-xp-conflicts-dir");
    r3.seed_file("wiki/a.txt", "data");
    r3.seed_file("QM/b.txt", "data2");
    let link_conf = r3.join(LEGACY_CONFLICTS_DIR);
    if make_dir_link(outside.path(), &link_conf) {
        let err = migrate_project_dirs(r3.path()).unwrap_err();
        assert!(err.contains("冲突备份目录"), "{err}");
        remove_dir_link(&link_conf);
    }

    let r4 = TempDir::new("mig-xp-nested-link");
    r4.seed_file("wiki/sub/a.txt", "data");
    fs::create_dir_all(r4.join(KNOWLEDGE_DIR)).unwrap();
    let nested_link = r4.join(KNOWLEDGE_DIR).join("sub");
    if make_dir_link(outside.path(), &nested_link) {
        let err_conf = migrate_project_dirs_conflicts(r4.path()).unwrap_err();
        assert!(err_conf.contains("安全拒绝"), "{err_conf}");
        remove_dir_link(&nested_link);
    }

    // Ensure symlinked file under legacy dir is skipped in collect_relative_files and prune_empty_dirs.
    let r5 = TempDir::new("mig-xp-prune-link");
    fs::create_dir_all(r5.join("wiki")).unwrap();
    let wiki_link = r5.join("wiki/ext_dir");
    if make_dir_link(outside.path(), &wiki_link) {
        let mut out = Vec::new();
        collect_relative_files(&r5.join("wiki"), &r5.join("wiki"), &mut out).unwrap();
        assert!(out.is_empty());
        prune_empty_dirs(&r5.join("wiki")).unwrap();
        assert!(outside.path().is_dir());
        remove_dir_link(&wiki_link);
    }
}

#[test]
fn wave3c_project_migrate_rollback_merge_and_unix_edges() {
    let dir = TempDir::new("w3c-pm");

    // 1. merge_legacy_into_target covers move-in, identical discard, conflict backup, and empty dir prune
    dir.seed_file("wiki/only_old.md", "old-only");
    dir.seed_file("wiki/same.md", "identical");
    dir.seed_file("QM/same.md", "identical");
    dir.seed_file("wiki/diff.md", "legacy-v");
    dir.seed_file("QM/diff.md", "new-v");
    fs::create_dir_all(dir.join("wiki/empty_nested/deep")).expect("mkdir nested empty");
    let mut rec = MergeRecord::default();
    merge_legacy_into_target(dir.path(), LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        .expect("merge ok");
    assert_eq!(rec.moved_in.len(), 1);
    assert_eq!(rec.discarded.len(), 1);
    assert_eq!(rec.backed_up.len(), 1);
    assert_eq!(
        fs::read_to_string(dir.join("QM/only_old.md")).unwrap(),
        "old-only"
    );
    assert_eq!(fs::read_to_string(dir.join("QM/diff.md")).unwrap(), "new-v");
    assert_eq!(
        fs::read_to_string(dir.join(&format!("{LEGACY_CONFLICTS_DIR}/wiki/diff.md"))).unwrap(),
        "legacy-v"
    );

    // 2. rollback_merges conflict & ensure_parent_dir_safe failure paths
    let rb_dir = TempDir::new("w3c-pm-rb");
    rb_dir.seed_file("wiki/a.md", "reappeared-a");
    rb_dir.seed_file("legacy-conflicts/wiki/a.md", "bak-a");
    rb_dir.seed_file("wiki/b.md", "reappeared-b");
    rb_dir.seed_file("QM/b.md", "moved-b");
    rb_dir.seed_file("legacy-conflicts/wiki/c.md", "bak-c");
    rb_dir.seed_file("blocker", "not-a-dir");
    let rec_fail = MergeRecord {
        moved_in: vec![(rb_dir.join("wiki/b.md"), rb_dir.join("QM/b.md"))],
        backed_up: vec![
            (
                rb_dir.join("wiki/a.md"),
                rb_dir.join("legacy-conflicts/wiki/a.md"),
            ),
            (
                rb_dir.join("blocker/c.md"),
                rb_dir.join("legacy-conflicts/wiki/c.md"),
            ),
        ],
        discarded: vec![],
    };
    let (rolled, failed) = rollback_merges(rb_dir.path(), &[rec_fail]);
    assert_eq!(rolled, 0);
    assert_eq!(failed.len(), 3);

    // 3. rollback_renames conflict + success
    let rn_dir = TempDir::new("w3c-pm-rn");
    rn_dir.seed_file("QM/keep.md", "x");
    rn_dir.seed_file("wiki/keep.md", "y");
    let (rn_ok, rn_fail) =
        rollback_renames(rn_dir.path(), &[(LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR)]);
    assert_eq!(rn_ok, 0);
    assert_eq!(rn_fail.len(), 1);

    // 4. ensure_parent_dir_safe rejects regular file occupying directory slot
    let file_slot = dir.join("not_a_dir");
    fs::write(&file_slot, "x").expect("write blocker");
    let err_slot = ensure_parent_dir_safe(dir.path(), &file_slot.join("child.md"))
        .expect_err("file occupying dir slot must fail");
    assert!(
        err_slot.contains("路径不是目录") || err_slot.contains("读取迁移目标路径元数据失败"),
        "{err_slot}"
    );

    // 5. Unix ENOTDIR and symlink guards on helper functions
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let outside = TempDir::new("w3c-pm-out");
        assert!(reject_if_symlink_or_reparse(&file_slot.join("child"), "test").is_err());

        let sym_root = outside.join("sym-root");
        symlink(dir.path(), &sym_root).expect("symlink root");
        assert!(ensure_no_symlink_under_root(&sym_root, &sym_root.join("a"), "test").is_err());
        assert!(prune_empty_dirs(&sym_root).is_ok());

        let mut step_rec = MergeRecord::default();
        assert!(
            apply_migration_step(dir.path(), "not_a_dir/sub", KNOWLEDGE_DIR, &mut step_rec)
                .is_err()
        );
        assert!(apply_migration_step(
            dir.path(),
            LEGACY_KNOWLEDGE_DIR,
            "not_a_dir/sub",
            &mut step_rec
        )
        .is_err());
        // Recreate wiki/file to trigger target ENOTDIR
        dir.seed_file("wiki/x.md", "x");
        assert!(apply_migration_step(
            dir.path(),
            LEGACY_KNOWLEDGE_DIR,
            "not_a_dir/sub",
            &mut step_rec
        )
        .is_err());

        // migrate_project_dirs_conflicts ENOTDIR on target path
        let conf_dir = TempDir::new("w3c-pm-conf");
        conf_dir.seed_file("wiki/p/a.md", "a");
        conf_dir.seed_file("QM/p", "file-not-dir");
        assert!(migrate_project_dirs_conflicts(conf_dir.path()).is_err());

        // merge_legacy_into_target skips symlinked files inside legacy dir
        let sym_src_dir = TempDir::new("w3c-pm-symsrc");
        fs::create_dir_all(sym_src_dir.join("wiki")).expect("mkdir wiki");
        fs::create_dir_all(sym_src_dir.join("QM")).expect("mkdir QM");
        let ext_file = outside.join("ext.md");
        fs::write(&ext_file, "ext").expect("write ext");
        symlink(&ext_file, sym_src_dir.join("wiki/link.md")).expect("symlink file");
        let mut files = Vec::new();
        collect_relative_files(
            &sym_src_dir.join("wiki"),
            &sym_src_dir.join("wiki"),
            &mut files,
        )
        .expect("collect skips symlink");
        assert!(files.is_empty());
    }
}
