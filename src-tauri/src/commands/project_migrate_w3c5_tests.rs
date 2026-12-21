// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

#[cfg(unix)]
use super::*;
#[cfg(unix)]
use std::os::unix::fs::{symlink, PermissionsExt};

#[cfg(unix)]
struct DirGuard(PathBuf);

#[cfg(unix)]
impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-proj-mig-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

#[cfg(unix)]
impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
struct ModeRestore(PathBuf, u32);

#[cfg(unix)]
impl Drop for ModeRestore {
    fn drop(&mut self) {
        let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_project_migrate_enotdir_symlinks_and_permission_errors() {
    let dir = DirGuard::new("unix-mig");
    let root = dir.0.clone();
    let outside = root.join("outside");
    fs::create_dir_all(&outside).unwrap();

    let reg_file = root.join("reg-file");
    fs::write(&reg_file, b"not-a-dir").unwrap();

    // L42-44: reject_if_symlink_or_reparse hits ENOTDIR on file/child
    let err_rej = reject_if_symlink_or_reparse(&reg_file.join("child"), "测试路径")
        .map(|_| ())
        .expect_err("ENOTDIR must fail reject_if_symlink_or_reparse");
    assert!(err_rej.contains("读取测试路径元数据失败"), "{err_rej}");

    // L229: apply_migration_step hits ENOTDIR inspecting source
    let mut rec = MergeRecord::default();
    let err_src_step = apply_migration_step(&reg_file, LEGACY_META_DIR, META_DIR, &mut rec)
        .map(|_| ())
        .expect_err("ENOTDIR source must fail apply_migration_step");
    assert!(err_src_step.contains("读取迁移源"), "{err_src_step}");

    // L250: apply_migration_step hits ENOTDIR inspecting target `file_a/b`
    let step_root = root.join("step-root");
    fs::create_dir_all(step_root.join(LEGACY_META_DIR)).unwrap();
    fs::write(step_root.join("file_a"), b"x").unwrap();
    let err_dst_step = apply_migration_step(&step_root, LEGACY_META_DIR, "file_a/b", &mut rec)
        .map(|_| ())
        .expect_err("ENOTDIR target must fail apply_migration_step");
    assert!(err_dst_step.contains("读取迁移目标"), "{err_dst_step}");

    // L319: merge_legacy_into_target hits ENOTDIR on dst `target/a/b.txt` when `target/a` is a regular file
    let merge_root = root.join("merge-root");
    fs::create_dir_all(merge_root.join(LEGACY_META_DIR).join("a")).unwrap();
    fs::write(
        merge_root.join(LEGACY_META_DIR).join("a").join("b.txt"),
        b"legacy",
    )
    .unwrap();
    fs::create_dir_all(merge_root.join(META_DIR)).unwrap();
    fs::write(merge_root.join(META_DIR).join("a"), b"blocker").unwrap();
    let mut merge_rec = MergeRecord::default();
    let err_merge =
        merge_legacy_into_target(&merge_root, LEGACY_META_DIR, META_DIR, &mut merge_rec)
            .map(|_| ())
            .expect_err("ENOTDIR dst must fail merge_legacy_into_target");
    assert!(
        err_merge.contains("读取目标") || err_merge.contains("读取迁移目标路径元数据失败"),
        "{err_merge}"
    );

    // L574: migrate_project_dirs_conflicts hits ENOTDIR on target_path `META_DIR/a/b.txt`
    let err_conf = migrate_project_dirs_conflicts(&merge_root)
        .map(|_| ())
        .expect_err("ENOTDIR target_path must fail conflict report");
    assert!(
        err_conf.contains("读取目标") || err_conf.contains("读取迁移目标路径元数据失败"),
        "{err_conf}"
    );

    // L634, L644, L653, L663: rename_dir_if_safe symlink and ENOTDIR errors
    let ren_root = root.join("ren-root");
    fs::create_dir_all(&ren_root).unwrap();
    symlink(&outside, ren_root.join("sym_src")).unwrap();
    let err_r_sym_src = rename_dir_if_safe(&ren_root, "sym_src", "dst")
        .map(|_| ())
        .expect_err("symlink src must fail rename_dir_if_safe");
    assert!(
        err_r_sym_src.contains("符号链接或重解析点"),
        "{err_r_sym_src}"
    );

    fs::write(ren_root.join("blk"), b"x").unwrap();
    let err_r_enotdir_src = rename_dir_if_safe(&ren_root, "blk/sub", "dst")
        .map(|_| ())
        .expect_err("ENOTDIR src must fail rename_dir_if_safe");
    assert!(
        err_r_enotdir_src.contains("读取迁移源"),
        "{err_r_enotdir_src}"
    );

    fs::create_dir_all(ren_root.join("real_src")).unwrap();
    symlink(&outside, ren_root.join("sym_dst")).unwrap();
    let err_r_sym_dst = rename_dir_if_safe(&ren_root, "real_src", "sym_dst")
        .map(|_| ())
        .expect_err("symlink dst must fail rename_dir_if_safe");
    assert!(
        err_r_sym_dst.contains("符号链接或重解析点"),
        "{err_r_sym_dst}"
    );

    let err_r_enotdir_dst = rename_dir_if_safe(&ren_root, "real_src", "blk/sub")
        .map(|_| ())
        .expect_err("ENOTDIR dst must fail rename_dir_if_safe");
    assert!(
        err_r_enotdir_dst.contains("读取迁移目标"),
        "{err_r_enotdir_dst}"
    );

    // L357: ensure_parent_dir_safe hits EACCES inspecting `locked/sub` (non-root only)
    let locked_parent = root.join("locked-parent");
    fs::create_dir_all(&locked_parent).unwrap();
    let orig = fs::metadata(&locked_parent).unwrap().permissions().mode();
    fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = ModeRestore(locked_parent.clone(), orig);
    if fs::symlink_metadata(locked_parent.join("sub")).is_err() {
        let err_l357 = ensure_parent_dir_safe(&root, &locked_parent.join("sub").join("file.md"))
            .map(|_| ())
            .expect_err("unsearchable dir must fail ensure_parent_dir_safe");
        assert!(
            err_l357.contains("读取目录") || err_l357.contains("读取迁移目标路径元数据失败"),
            "{err_l357}"
        );
    }
}

mod w3c6_tests {
    use super::super::*;

    struct W3c6Dir(PathBuf);

    impl W3c6Dir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-proj-mig-w3c6-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for W3c6Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn w3c6_merge_legacy_collect_and_backup_rename_errors() {
        let dir = W3c6Dir::new("merge-err");

        // L282: merge_legacy_into_target fails collect_relative_files when legacy is a regular file.
        let r1 = dir.0.join("r1");
        fs::create_dir_all(r1.join(META_DIR)).expect("mkdir target");
        fs::write(r1.join(LEGACY_META_DIR), b"not-a-dir").expect("write legacy file");
        let mut rec1 = MergeRecord::default();
        let err_collect = merge_legacy_into_target(&r1, LEGACY_META_DIR, META_DIR, &mut rec1)
            .expect_err("file legacy must fail collect_relative_files");
        assert!(err_collect.contains("读取目录"), "{err_collect}");

        // L315: conflict backup rename fails when backup destination is a non-empty directory.
        let r2 = dir.0.join("r2");
        fs::create_dir_all(r2.join(LEGACY_META_DIR)).expect("mkdir legacy");
        fs::write(r2.join(LEGACY_META_DIR).join("dup.md"), b"legacy").expect("write legacy dup");
        fs::create_dir_all(r2.join(META_DIR).join("dup.md")).expect("mkdir target dup dir");
        let backup_blocker = r2
            .join(LEGACY_CONFLICTS_DIR)
            .join(LEGACY_META_DIR)
            .join("dup.md");
        fs::create_dir_all(&backup_blocker).expect("mkdir backup blocker");
        fs::write(backup_blocker.join("keep.txt"), b"busy").expect("write keep.txt");
        let mut rec2 = MergeRecord::default();
        let err_bak = merge_legacy_into_target(&r2, LEGACY_META_DIR, META_DIR, &mut rec2)
            .expect_err("non-empty backup dir must fail rename");
        assert!(err_bak.contains("备份到"), "{err_bak}");
    }

    #[cfg(unix)]
    #[test]
    fn w3c6_unix_migrate_symlink_root_and_prune_edges() {
        use std::os::unix::fs::symlink;

        let dir = W3c6Dir::new("unix-sym");
        let root = &dir.0;
        let real_root = root.join("real_root");
        let outside = root.join("outside");
        fs::create_dir_all(&real_root).expect("mkdir real_root");
        fs::create_dir_all(&outside).expect("mkdir outside");
        let sym_root = root.join("sym_root");
        symlink(&real_root, &sym_root).expect("symlink root");

        // L56 / L212 / L271 / L629: reject symlink project root across helpers.
        let mut rec = MergeRecord::default();
        assert!(ensure_no_symlink_under_root(&sym_root, &sym_root.join("a"), "test").is_err());
        assert!(apply_migration_step(&sym_root, LEGACY_META_DIR, META_DIR, &mut rec).is_err());
        assert!(merge_legacy_into_target(&sym_root, LEGACY_META_DIR, META_DIR, &mut rec).is_err());
        assert!(rename_dir_if_safe(&sym_root, LEGACY_META_DIR, META_DIR).is_err());

        // L276 / L277 / L279: reject symlink legacy, target, and conflict backup subdir.
        let p_leg = root.join("p_leg");
        fs::create_dir_all(&p_leg).expect("mkdir p_leg");
        symlink(&outside, p_leg.join(LEGACY_META_DIR)).expect("symlink legacy");
        assert!(merge_legacy_into_target(&p_leg, LEGACY_META_DIR, META_DIR, &mut rec).is_err());

        let p_tgt = root.join("p_tgt");
        fs::create_dir_all(&p_tgt).expect("mkdir p_tgt");
        symlink(&outside, p_tgt.join(META_DIR)).expect("symlink target");
        assert!(merge_legacy_into_target(&p_tgt, LEGACY_META_DIR, META_DIR, &mut rec).is_err());

        let p_bak = root.join("p_bak");
        fs::create_dir_all(p_bak.join(LEGACY_CONFLICTS_DIR)).expect("mkdir conflicts");
        symlink(
            &outside,
            p_bak.join(LEGACY_CONFLICTS_DIR).join(LEGACY_META_DIR),
        )
        .expect("symlink backup subdir");
        assert!(merge_legacy_into_target(&p_bak, LEGACY_META_DIR, META_DIR, &mut rec).is_err());

        // L369 / L384: prune_empty_dirs returns Ok on symlink dir and skips symlink child.
        prune_empty_dirs(&sym_root).expect("symlink root skipped");
        let with_sym = root.join("with_sym");
        fs::create_dir_all(&with_sym).expect("mkdir with_sym");
        let sym_child = with_sym.join("link_dir");
        symlink(&outside, &sym_child).expect("symlink child");
        prune_empty_dirs(&with_sym).expect("symlink child skipped");
        assert!(sym_child.symlink_metadata().is_ok());
    }
}

#[cfg(unix)]
mod w3c7_unix_tests {
    use super::super::*;
    use super::DirGuard;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestoreVec(Vec<(PathBuf, fs::Permissions)>);

    impl ModeRestoreVec {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) {
            let orig = fs::metadata(path).expect("stat before chmod").permissions();
            self.0.push((path.to_path_buf(), orig));
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod path");
        }
    }

    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (path, perms) in self.0.drain(..).rev() {
                let _ = fs::set_permissions(&path, perms);
            }
        }
    }

    #[test]
    fn w3c7_unix_conflict_scan_skips_symlink_in_legacy_root() {
        let dir = DirGuard::new("w3c7-sym-scan");
        let proj = dir.0.join("proj");
        let outside = dir.0.join("outside");
        fs::create_dir_all(proj.join(LEGACY_META_DIR)).expect("mkdir legacy");
        fs::create_dir_all(proj.join(META_DIR)).expect("mkdir target");
        fs::create_dir_all(&outside).expect("mkdir outside");
        fs::write(proj.join(LEGACY_META_DIR).join("real.md"), b"real").expect("write real");
        fs::write(outside.join("ext.md"), b"ext").expect("write ext");
        // L597: symlink inside legacy_root is skipped without following.
        symlink(
            outside.join("ext.md"),
            proj.join(LEGACY_META_DIR).join("link.md"),
        )
        .expect("symlink link.md");

        let reports = migrate_project_dirs_conflicts(&proj).expect("conflict scan ok");
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].only_in_legacy, vec!["real.md".to_string()]);
    }

    #[test]
    fn w3c7_unix_project_migrate_permission_errors() {
        let dir = DirGuard::new("w3c7-perm");
        let mut modes = ModeRestoreVec::new();

        // L295: rename into 0o555 target dir fails.
        let r_ren = dir.0.join("r_ren");
        fs::create_dir_all(r_ren.join(LEGACY_META_DIR)).expect("mkdir legacy");
        fs::create_dir_all(r_ren.join(META_DIR)).expect("mkdir target");
        fs::write(r_ren.join(LEGACY_META_DIR).join("a.md"), b"data").expect("write a.md");
        modes.set_mode(&r_ren.join(META_DIR), 0o555);
        let probe = r_ren.join(META_DIR).join(".probe");
        if fs::write(&probe, b"x").is_ok() {
            let _ = fs::remove_file(&probe);
            return;
        }
        let mut rec = MergeRecord::default();
        let err_ren = merge_legacy_into_target(&r_ren, LEGACY_META_DIR, META_DIR, &mut rec)
            .expect_err("0o555 target must fail rename");
        assert!(err_ren.contains("合并搬入"), "{err_ren}");

        // L298 & L567: same-size chmod 0o000 target file fails files_identical.
        let r_eq = dir.0.join("r_eq");
        fs::create_dir_all(r_eq.join(LEGACY_META_DIR)).expect("mkdir legacy");
        fs::create_dir_all(r_eq.join(META_DIR)).expect("mkdir target");
        fs::write(r_eq.join(LEGACY_META_DIR).join("eq.md"), b"hello").expect("write legacy");
        let eq_tgt = r_eq.join(META_DIR).join("eq.md");
        fs::write(&eq_tgt, b"world").expect("write target");
        modes.set_mode(&eq_tgt, 0o000);
        assert!(merge_legacy_into_target(&r_eq, LEGACY_META_DIR, META_DIR, &mut rec).is_err());
        assert!(migrate_project_dirs_conflicts(&r_eq).is_err());

        // L302: removing identical legacy copy from 0o555 legacy dir fails.
        let r_rm = dir.0.join("r_rm");
        fs::create_dir_all(r_rm.join(LEGACY_META_DIR)).expect("mkdir legacy");
        fs::create_dir_all(r_rm.join(META_DIR)).expect("mkdir target");
        fs::write(r_rm.join(LEGACY_META_DIR).join("same.md"), b"same").expect("write legacy");
        fs::write(r_rm.join(META_DIR).join("same.md"), b"same").expect("write target");
        modes.set_mode(&r_rm.join(LEGACY_META_DIR), 0o555);
        let err_rm = merge_legacy_into_target(&r_rm, LEGACY_META_DIR, META_DIR, &mut rec)
            .expect_err("0o555 legacy dir must fail remove_file");
        assert!(err_rm.contains("丢弃同名一致旧副本"), "{err_rm}");

        // L381: prune_empty_dirs skips child whose symlink_metadata fails in 0o444 dir.
        let d_prune = dir.0.join("d_prune");
        fs::create_dir_all(&d_prune).expect("mkdir d_prune");
        fs::write(d_prune.join("child.txt"), b"keep").expect("write child");
        modes.set_mode(&d_prune, 0o444);
        prune_empty_dirs(&d_prune).expect("prune skips EACCES child");

        // L595: collect_relative_files fails symlink_metadata in 0o444 dir.
        let mut collected = Vec::new();
        let err_col = collect_relative_files(&d_prune, &d_prune, &mut collected)
            .expect_err("0o444 dir must fail symlink_metadata");
        assert!(err_col.contains("读取文件类型"), "{err_col}");

        // L554: migrate_project_dirs_conflicts fails reading 0o111 subdir in legacy_root.
        let r_exec = dir.0.join("r_exec");
        let exec_sub = r_exec.join(LEGACY_META_DIR).join("locked");
        fs::create_dir_all(&exec_sub).expect("mkdir locked");
        fs::create_dir_all(r_exec.join(META_DIR)).expect("mkdir target");
        modes.set_mode(&exec_sub, 0o111);
        assert!(migrate_project_dirs_conflicts(&r_exec).is_err());
    }
}

mod w3c8_tests {
    use super::super::*;

    struct W3c8Dir(PathBuf);

    impl W3c8Dir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-proj-mig-w3c8-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for W3c8Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn w3c8_apply_step_non_dir_and_rollback_conflicts_partial_errors() {
        let dir = W3c8Dir::new("conflicts");

        // L257-259: apply_migration_step skips when either target or source is not a directory.
        let r_target_file = dir.0.join("r-tgt-file");
        fs::create_dir_all(r_target_file.join(LEGACY_META_DIR)).expect("mkdir legacy");
        fs::write(r_target_file.join(META_DIR), b"file").expect("write target file");
        let mut rec = MergeRecord::default();
        assert_eq!(
            apply_migration_step(&r_target_file, LEGACY_META_DIR, META_DIR, &mut rec)
                .expect("file target skips"),
            MigrationAction::SkippedTargetExists
        );

        let r_src_file = dir.0.join("r-src-file");
        fs::create_dir_all(r_src_file.join(META_DIR)).expect("mkdir target");
        fs::write(r_src_file.join(LEGACY_META_DIR), b"file").expect("write source file");
        assert_eq!(
            apply_migration_step(&r_src_file, LEGACY_META_DIR, META_DIR, &mut rec)
                .expect("file source skips"),
            MigrationAction::SkippedTargetExists
        );

        // L179-194, L399-444, L466-477: finalize_migration_rollback with backed_up, moved_in, and rename conflicts.
        let r_conflict = dir.0.join("r-conflict");
        let src_bak = r_conflict.join(LEGACY_KNOWLEDGE_DIR).join("bak.md");
        let bak_file = r_conflict
            .join(LEGACY_CONFLICTS_DIR)
            .join(LEGACY_KNOWLEDGE_DIR)
            .join("bak.md");
        let src_moved = r_conflict.join(LEGACY_KNOWLEDGE_DIR).join("moved.md");
        let dst_moved = r_conflict.join(KNOWLEDGE_DIR).join("moved.md");
        fs::create_dir_all(src_bak.parent().expect("parent")).expect("mkdir legacy");
        fs::create_dir_all(bak_file.parent().expect("parent")).expect("mkdir backup");
        fs::create_dir_all(dst_moved.parent().expect("parent")).expect("mkdir target");
        fs::write(&src_bak, b"orig-bak").expect("write src_bak");
        fs::write(&bak_file, b"saved-bak").expect("write bak_file");
        fs::write(&src_moved, b"orig-moved").expect("write src_moved");
        fs::write(&dst_moved, b"saved-moved").expect("write dst_moved");
        fs::create_dir_all(r_conflict.join(META_DIR)).expect("mkdir current");
        fs::create_dir_all(r_conflict.join(LEGACY_META_DIR)).expect("mkdir original");

        let merges = vec![MergeRecord {
            moved_in: vec![(src_moved, dst_moved)],
            backed_up: vec![(src_bak, bak_file)],
            discarded: Vec::new(),
        }];
        let msg = finalize_migration_rollback(
            &r_conflict,
            "simulated failure",
            &[(LEGACY_META_DIR, META_DIR)],
            &merges,
        );
        assert!(msg.contains("部分回滚失败"), "{msg}");
        assert!(msg.contains("未恢复路径"), "{msg}");
        assert!(msg.contains("target already exists"), "{msg}");

        // Clean rollback path (L183-187, L417-419, L440-442, L470-471).
        let r_clean = dir.0.join("r-clean");
        let clean_src_bak = r_clean.join(LEGACY_KNOWLEDGE_DIR).join("bak.md");
        let clean_bak = r_clean
            .join(LEGACY_CONFLICTS_DIR)
            .join(LEGACY_KNOWLEDGE_DIR)
            .join("bak.md");
        let clean_src_moved = r_clean.join(LEGACY_KNOWLEDGE_DIR).join("moved.md");
        let clean_dst_moved = r_clean.join(KNOWLEDGE_DIR).join("moved.md");
        fs::create_dir_all(clean_bak.parent().expect("parent")).expect("mkdir clean backup");
        fs::create_dir_all(clean_dst_moved.parent().expect("parent")).expect("mkdir clean target");
        fs::write(&clean_bak, b"b").expect("write clean_bak");
        fs::write(&clean_dst_moved, b"m").expect("write clean_dst_moved");
        fs::create_dir_all(r_clean.join(META_DIR)).expect("mkdir clean current");
        let clean_merges = vec![MergeRecord {
            moved_in: vec![(clean_src_moved.clone(), clean_dst_moved)],
            backed_up: vec![(clean_src_bak.clone(), clean_bak)],
            discarded: Vec::new(),
        }];
        let ok_msg = finalize_migration_rollback(
            &r_clean,
            "abort",
            &[(LEGACY_META_DIR, META_DIR)],
            &clean_merges,
        );
        assert!(
            ok_msg.contains("已回滚 1/1 步已完成迁移、2 个已合并文件"),
            "{ok_msg}"
        );
        assert!(clean_src_bak.is_file());
        assert!(clean_src_moved.is_file());
        assert!(r_clean.join(LEGACY_META_DIR).is_dir());

        // Cross-platform ensure_parent_dir_safe failure inside rollback_merges (file blocks parent).
        let r_blk = dir.0.join("r-blk");
        fs::create_dir_all(&r_blk).expect("mkdir r_blk");
        let blk_parent = r_blk.join(LEGACY_KNOWLEDGE_DIR);
        fs::write(&blk_parent, b"not-a-dir").expect("write blocker");
        let blk_bak = r_blk.join("bak.md");
        let blk_dst = r_blk.join("dst.md");
        fs::write(&blk_bak, b"b").expect("write blk_bak");
        fs::write(&blk_dst, b"d").expect("write blk_dst");
        let (blk_ok, blk_fail) = rollback_merges(
            &r_blk,
            &[MergeRecord {
                moved_in: vec![(blk_parent.join("m.md"), blk_dst)],
                backed_up: vec![(blk_parent.join("b.md"), blk_bak)],
                discarded: Vec::new(),
            }],
        );
        assert_eq!(blk_ok, 0);
        assert_eq!(blk_fail.len(), 2, "{blk_fail:?}");
    }
}

#[cfg(unix)]
mod w3c8_unix_tests {
    use super::super::*;
    use super::DirGuard;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreGuard(Vec<(PathBuf, u32)>);

    impl ModeRestoreGuard {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) {
            let orig = fs::metadata(path)
                .expect("stat before chmod")
                .permissions()
                .mode();
            self.0.push((path.to_path_buf(), orig));
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod path");
        }
    }

    impl Drop for ModeRestoreGuard {
        fn drop(&mut self) {
            for (path, mode) in self.0.drain(..).rev() {
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(mode));
            }
        }
    }

    #[test]
    fn w3c8_unix_rollback_and_rename_dir_if_safe_permission_errors() {
        let dir = DirGuard::new("w3c8-unix-perm");
        let mut modes = ModeRestoreGuard::new();

        // L408-416 & L431-439: rollback_merges fails rename when src parent dir is 0o555.
        let r_rb = dir.0.join("r-rb");
        let ro_legacy = r_rb.join(LEGACY_KNOWLEDGE_DIR);
        let bak_dir = r_rb.join(LEGACY_CONFLICTS_DIR).join(LEGACY_KNOWLEDGE_DIR);
        let dst_dir = r_rb.join(KNOWLEDGE_DIR);
        fs::create_dir_all(&ro_legacy).expect("mkdir ro_legacy");
        fs::create_dir_all(&bak_dir).expect("mkdir bak_dir");
        fs::create_dir_all(&dst_dir).expect("mkdir dst_dir");
        let bak_file = bak_dir.join("bak.md");
        let dst_file = dst_dir.join("moved.md");
        fs::write(&bak_file, b"b").expect("write bak_file");
        fs::write(&dst_file, b"m").expect("write dst_file");
        modes.set_mode(&ro_legacy, 0o555);
        let probe = ro_legacy.join(".probe");
        if fs::write(&probe, b"x").is_ok() {
            let _ = fs::remove_file(&probe);
            return;
        }
        let (ok, failed) = rollback_merges(
            &r_rb,
            &[MergeRecord {
                moved_in: vec![(ro_legacy.join("moved.md"), dst_file)],
                backed_up: vec![(ro_legacy.join("bak.md"), bak_file)],
                discarded: Vec::new(),
            }],
        );
        assert_eq!(ok, 0);
        assert_eq!(failed.len(), 2, "{failed:?}");

        // L472-475: rollback_renames fails rename inside 0o555 root.
        let r_ren_rb = dir.0.join("r-ren-rb");
        fs::create_dir_all(r_ren_rb.join(META_DIR)).expect("mkdir META_DIR");
        modes.set_mode(&r_ren_rb, 0o555);
        let (ren_ok, ren_fail) = rollback_renames(&r_ren_rb, &[(LEGACY_META_DIR, META_DIR)]);
        assert_eq!(ren_ok, 0);
        assert_eq!(ren_fail.len(), 1, "{ren_fail:?}");

        // L670-677: rename_dir_if_safe fails rename inside 0o555 root.
        let r_safe = dir.0.join("r-safe");
        fs::create_dir_all(r_safe.join(LEGACY_META_DIR)).expect("mkdir legacy");
        modes.set_mode(&r_safe, 0o555);
        let err_safe = rename_dir_if_safe(&r_safe, LEGACY_META_DIR, META_DIR)
            .expect_err("0o555 root must fail rename_dir_if_safe");
        assert!(err_safe.contains("迁移目录"), "{err_safe}");
    }
}

mod w3c9_tests {
    use super::super::*;

    struct W3c9Dir(PathBuf);

    impl W3c9Dir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-proj-mig-w3c9-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for W3c9Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn w3c9_ensure_parent_dir_safe_outside_root_and_file_blocker() {
        let dir = W3c9Dir::new("parent-safe");
        let root = dir.0.join("proj");
        fs::create_dir_all(&root).expect("mkdir proj");

        // L342: path == root has parent outside root, rejected by strip_prefix.
        let err_out = ensure_parent_dir_safe(&root, &root)
            .expect_err("ensure_parent_dir_safe(root, root) must fail");
        assert!(err_out.contains("超出项目根目录"), "{err_out}");

        // L350 (Windows) / ENOTDIR metadata guard (Unix): regular file blocking an intermediate directory fails closed.
        fs::write(root.join("blocker"), b"not-a-dir").expect("write blocker");
        let err_file = ensure_parent_dir_safe(&root, &root.join("blocker/sub/file.md"))
            .expect_err("file blocking parent dir must fail");
        assert!(
            err_file.contains("路径不是目录") || err_file.contains("读取迁移目标路径元数据失败"),
            "{err_file}"
        );
    }
}

#[cfg(unix)]
#[test]
fn w3c10_unix_ensure_parent_dir_safe_readonly_root() {
    let dir = DirGuard::new("w3c10-ro-root");
    let ro_root = dir.0.join("ro-root");
    fs::create_dir_all(&ro_root).expect("mkdir ro_root");
    let orig = fs::metadata(&ro_root)
        .expect("stat ro_root")
        .permissions()
        .mode();
    fs::set_permissions(&ro_root, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _restore = ModeRestore(ro_root.clone(), orig);
    let probe = ro_root.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
        return;
    }
    // L354: create_dir fails inside 0o555 root.
    let err = ensure_parent_dir_safe(&ro_root, &ro_root.join("sub/file.md"))
        .expect_err("0o555 root must fail create_dir in ensure_parent_dir_safe");
    assert!(err.contains("创建目录"), "{err}");
}
