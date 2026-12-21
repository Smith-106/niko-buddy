// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-pm-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
    }

    fn write(&self, rel: &str, content: &str) {
        let p = self.path.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).expect("mkdir parent");
        }
        fs::write(&p, content).expect("write file");
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c3_finalize_migration_rollback_formats_clean_and_partial_errors() {
    // 1) Clean rollback: all merges and renames restore without conflicts.
    let clean = TempDirGuard::new("rb-clean");
    clean.write("QM/moved.md", "m");
    clean.write("legacy-conflicts/wiki/bak.md", "b");
    fs::create_dir_all(clean.path.join(META_DIR)).expect("mkdir META_DIR");
    let clean_merges = vec![MergeRecord {
        moved_in: vec![(
            clean.path.join("wiki/moved.md"),
            clean.path.join("QM/moved.md"),
        )],
        backed_up: vec![(
            clean.path.join("wiki/bak.md"),
            clean.path.join("legacy-conflicts/wiki/bak.md"),
        )],
        discarded: Vec::new(),
    }];
    let msg_clean = finalize_migration_rollback(
        &clean.path,
        "boom",
        &[(LEGACY_META_DIR, META_DIR)],
        &clean_merges,
    );
    assert!(msg_clean.contains("boom"), "{msg_clean}");
    assert!(
        msg_clean.contains("已回滚 1/1 步已完成迁移、2 个已合并文件"),
        "{msg_clean}"
    );
    assert!(clean.path.join("wiki/moved.md").is_file());
    assert!(clean.path.join("wiki/bak.md").is_file());
    assert!(clean.path.join(LEGACY_META_DIR).is_dir());

    // 2) Partial rollback failure: original paths already exist before rollback.
    let partial = TempDirGuard::new("rb-partial");
    partial.write("wiki/moved.md", "orig");
    partial.write("QM/moved.md", "new");
    fs::create_dir_all(partial.path.join(META_DIR)).expect("mkdir META_DIR");
    fs::create_dir_all(partial.path.join(LEGACY_META_DIR)).expect("mkdir LEGACY_META_DIR");
    let partial_merges = vec![MergeRecord {
        moved_in: vec![(
            partial.path.join("wiki/moved.md"),
            partial.path.join("QM/moved.md"),
        )],
        backed_up: Vec::new(),
        discarded: Vec::new(),
    }];
    let msg_partial = finalize_migration_rollback(
        &partial.path,
        "step failed",
        &[(LEGACY_META_DIR, META_DIR)],
        &partial_merges,
    );
    assert!(msg_partial.contains("部分回滚失败"), "{msg_partial}");
    assert!(msg_partial.contains("未恢复路径"), "{msg_partial}");
}

#[cfg(unix)]
#[test]
fn w3c3_unix_merge_legacy_rejects_symlinks_and_file_parent_blocker() {
    let mut tmp = TempDirGuard::new("unix-merge-sym");
    let outside = tmp.path.join("outside");
    fs::create_dir_all(&outside).expect("mkdir outside");

    // Symlinked `legacy-conflicts` directory is rejected.
    let proj1 = tmp.path.join("p1");
    fs::create_dir_all(proj1.join("wiki")).expect("mkdir wiki");
    fs::create_dir_all(proj1.join("QM")).expect("mkdir QM");
    let link_conflicts = proj1.join(LEGACY_CONFLICTS_DIR);
    std::os::unix::fs::symlink(&outside, &link_conflicts).expect("symlink conflicts");
    tmp.register_link(link_conflicts);
    let mut rec = MergeRecord::default();
    assert!(
        merge_legacy_into_target(&proj1, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec).is_err()
    );

    // Symlinked `legacy-conflicts/wiki` subdirectory is rejected.
    let proj2 = tmp.path.join("p2");
    fs::create_dir_all(proj2.join("wiki")).expect("mkdir wiki");
    fs::create_dir_all(proj2.join("QM")).expect("mkdir QM");
    fs::create_dir_all(proj2.join(LEGACY_CONFLICTS_DIR)).expect("mkdir conflicts");
    let link_sub = proj2.join(LEGACY_CONFLICTS_DIR).join("wiki");
    std::os::unix::fs::symlink(&outside, &link_sub).expect("symlink conflicts/wiki");
    tmp.register_link(link_sub);
    assert!(
        merge_legacy_into_target(&proj2, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec).is_err()
    );

    // Regular file occupying `QM/sub` blocks `ensure_parent_dir_safe` on `wiki/sub/a.md`.
    let proj3 = tmp.path.join("p3");
    fs::create_dir_all(proj3.join("wiki/sub")).expect("mkdir wiki/sub");
    fs::write(proj3.join("wiki/sub/a.md"), b"data").expect("write a.md");
    fs::create_dir_all(proj3.join("QM")).expect("mkdir QM");
    fs::write(proj3.join("QM/sub"), b"blocker").expect("write blocker");
    let err = merge_legacy_into_target(&proj3, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        .expect_err("file parent blocker must fail");
    assert!(
        err.contains("不是目录") || err.contains("Not a directory"),
        "{err}"
    );
}

#[cfg(unix)]
#[test]
fn w3c3_unix_permission_error_paths_with_restore_guard() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    // 1) Unreadable `wiki/` dir fails `collect_relative_files` on non-root.
    {
        let tmp = TempDirGuard::new("perm-unreadable-legacy");
        let legacy = tmp.path.join("wiki");
        fs::create_dir_all(&legacy).expect("mkdir wiki");
        fs::create_dir_all(tmp.path.join("QM")).expect("mkdir QM");
        fs::set_permissions(&legacy, fs::Permissions::from_mode(0o000)).expect("chmod 000");
        let _restore = ModeRestore {
            path: legacy,
            mode: 0o755,
        };
        let mut rec = MergeRecord::default();
        if let Err(err) =
            merge_legacy_into_target(&tmp.path, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        {
            assert!(err.contains("读取目录"), "{err}");
        }
        // `prune_empty_dirs` ignores unreadable `read_dir` errors gracefully.
        assert!(prune_empty_dirs(&tmp.path.join("wiki")).is_ok());
    }

    // 2) Read-only `QM/` dir fails `fs::rename(&src, &dst)` on non-root.
    {
        let tmp = TempDirGuard::new("perm-ro-target");
        tmp.write("wiki/only.md", "data");
        let target = tmp.path.join("QM");
        fs::create_dir_all(&target).expect("mkdir QM");
        fs::set_permissions(&target, fs::Permissions::from_mode(0o555)).expect("chmod 555");
        let _restore = ModeRestore {
            path: target,
            mode: 0o755,
        };
        let mut rec = MergeRecord::default();
        if let Err(err) =
            merge_legacy_into_target(&tmp.path, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        {
            assert!(err.contains("合并搬入"), "{err}");
        }
    }

    // 3) Unreadable `src` file with matching size fails `files_identical` in both merge & conflicts.
    {
        let tmp = TempDirGuard::new("perm-unreadable-src");
        tmp.write("wiki/same.md", "abcd");
        tmp.write("QM/same.md", "abcd");
        let src = tmp.path.join("wiki/same.md");
        fs::set_permissions(&src, fs::Permissions::from_mode(0o000)).expect("chmod 000");
        let _restore = ModeRestore {
            path: src,
            mode: 0o644,
        };
        let mut rec = MergeRecord::default();
        if let Err(err) =
            merge_legacy_into_target(&tmp.path, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        {
            assert!(err.contains("读取文件"), "{err}");
        }
        if let Err(err) = migrate_project_dirs_conflicts(&tmp.path) {
            assert!(err.contains("读取文件"), "{err}");
        }
    }

    // 4) Read-only `wiki/` dir on identical file fails `fs::remove_file(&src)` on non-root.
    {
        let tmp = TempDirGuard::new("perm-ro-legacy");
        tmp.write("wiki/same.md", "abcd");
        tmp.write("QM/same.md", "abcd");
        let legacy = tmp.path.join("wiki");
        fs::set_permissions(&legacy, fs::Permissions::from_mode(0o555)).expect("chmod 555");
        let _restore = ModeRestore {
            path: legacy,
            mode: 0o755,
        };
        let mut rec = MergeRecord::default();
        if let Err(err) =
            merge_legacy_into_target(&tmp.path, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        {
            assert!(err.contains("丢弃同名一致旧副本"), "{err}");
        }
    }
}

#[cfg(unix)]
#[test]
fn w3c4_unix_enotdir_symlink_roots_prune_and_readonly_conflict_paths() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    let mut tmp = TempDirGuard::new("w3c4-unix");
    let reg_file = tmp.path.join("reg_file");
    fs::write(&reg_file, b"x").unwrap();
    let real_dir = tmp.path.join("real_dir");
    fs::create_dir_all(&real_dir).unwrap();
    let sym_root = tmp.path.join("sym_root");
    symlink(&real_dir, &sym_root).unwrap();
    tmp.register_link(sym_root.clone());

    // L42-44: reject_if_symlink_or_reparse hits ENOTDIR on file/child (even as root)
    let err_enotdir = reject_if_symlink_or_reparse(&reg_file.join("child"), "测试")
        .expect_err("ENOTDIR must fail");
    assert!(err_enotdir.contains("读取测试元数据失败"), "{err_enotdir}");

    // L56: ensure_no_symlink_under_root rejects symlink root
    assert!(ensure_no_symlink_under_root(&sym_root, &sym_root.join("a"), "测试").is_err());

    // L212: apply_migration_step rejects symlink root
    let mut rec = MergeRecord::default();
    assert!(
        apply_migration_step(&sym_root, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec).is_err()
    );

    // L229: apply_migration_step ENOTDIR on source when root is a regular file
    let err_src = apply_migration_step(&reg_file, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
        .expect_err("ENOTDIR on migration source must fail");
    assert!(err_src.contains("读取迁移源"), "{err_src}");

    // L250: apply_migration_step ENOTDIR on target when `from` is a regular file and `to` is `from/sub`
    let p_target_err = tmp.path.join("target_enotdir");
    fs::create_dir_all(&p_target_err).unwrap();
    fs::write(p_target_err.join("wiki"), b"file").unwrap();
    let err_dst = apply_migration_step(&p_target_err, "wiki", "wiki/sub", &mut rec)
        .expect_err("ENOTDIR on migration target must fail");
    assert!(err_dst.contains("读取迁移目标"), "{err_dst}");

    // L271, L276, L277: merge_legacy_into_target rejects symlink root, legacy, and target
    assert!(
        merge_legacy_into_target(&sym_root, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec).is_err()
    );
    let p_sym_leg = tmp.path.join("sym_leg_proj");
    fs::create_dir_all(p_sym_leg.join("QM")).unwrap();
    let sym_leg = p_sym_leg.join("wiki");
    symlink(&real_dir, &sym_leg).unwrap();
    tmp.register_link(sym_leg);
    assert!(
        merge_legacy_into_target(&p_sym_leg, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
            .is_err()
    );

    let p_sym_tgt = tmp.path.join("sym_tgt_proj");
    fs::create_dir_all(p_sym_tgt.join("wiki")).unwrap();
    let sym_tgt = p_sym_tgt.join("QM");
    symlink(&real_dir, &sym_tgt).unwrap();
    tmp.register_link(sym_tgt);
    assert!(
        merge_legacy_into_target(&p_sym_tgt, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
            .is_err()
    );

    // L369: prune_empty_dirs returns Ok(()) immediately on symlinked dir
    prune_empty_dirs(&sym_root).expect("symlink dir prune is noop");
    assert!(real_dir.is_dir());

    // L384: prune_empty_dirs skips symlinked child inside dir
    let with_sym_child = tmp.path.join("with_sym_child");
    fs::create_dir_all(&with_sym_child).unwrap();
    let child_link = with_sym_child.join("link");
    symlink(&real_dir, &child_link).unwrap();
    tmp.register_link(child_link.clone());
    prune_empty_dirs(&with_sym_child).expect("dir with symlink child prunes safely");
    assert!(fs::symlink_metadata(&child_link).is_ok());

    // L315: conflict backup rename fails when legacy-conflicts/wiki is read-only (non-root)
    {
        let p_ro_bak = tmp.path.join("ro_backup");
        fs::create_dir_all(p_ro_bak.join("wiki")).unwrap();
        fs::create_dir_all(p_ro_bak.join("QM")).unwrap();
        let bak_dir = p_ro_bak.join(LEGACY_CONFLICTS_DIR).join("wiki");
        fs::create_dir_all(&bak_dir).unwrap();
        fs::write(p_ro_bak.join("wiki/c.md"), b"old").unwrap();
        fs::write(p_ro_bak.join("QM/c.md"), b"new").unwrap();
        let orig = fs::metadata(&bak_dir).unwrap().permissions().mode();
        fs::set_permissions(&bak_dir, fs::Permissions::from_mode(0o555)).unwrap();
        let _restore = ModeRestore {
            path: bak_dir.clone(),
            mode: orig,
        };
        if fs::write(bak_dir.join(".probe"), b"x").is_err() {
            let err_bak =
                merge_legacy_into_target(&p_ro_bak, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut rec)
                    .expect_err("read-only backup dir must fail");
            assert!(err_bak.contains("备份到"), "{err_bak}");
        } else {
            let _ = fs::remove_file(bak_dir.join(".probe"));
        }
    }

    // L354: ensure_parent_dir_safe create_dir fails when QM/ is read-only (non-root)
    {
        let p_ro_mkdir = tmp.path.join("ro_mkdir");
        fs::create_dir_all(p_ro_mkdir.join("wiki/sub")).unwrap();
        fs::write(p_ro_mkdir.join("wiki/sub/a.md"), b"data").unwrap();
        let qm = p_ro_mkdir.join("QM");
        fs::create_dir_all(&qm).unwrap();
        let orig = fs::metadata(&qm).unwrap().permissions().mode();
        fs::set_permissions(&qm, fs::Permissions::from_mode(0o555)).unwrap();
        let _restore = ModeRestore {
            path: qm.clone(),
            mode: orig,
        };
        if fs::write(qm.join(".probe"), b"x").is_err() {
            let err_mk = merge_legacy_into_target(
                &p_ro_mkdir,
                LEGACY_KNOWLEDGE_DIR,
                KNOWLEDGE_DIR,
                &mut rec,
            )
            .expect_err("read-only QM must fail create_dir");
            assert!(err_mk.contains("创建目录"), "{err_mk}");
        } else {
            let _ = fs::remove_file(qm.join(".probe"));
        }
    }
}
