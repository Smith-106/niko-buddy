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
