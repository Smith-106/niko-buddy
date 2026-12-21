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
            "nb-pm-w3c2-{tag}-{}-{}",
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
fn w3c2_merge_rename_conflicts_and_dry_run_cover_all_actions() {
    let tmp = TempDirGuard::new("merge-rename");

    // Empty project is a noop.
    let dry_empty = migrate_project_dirs_dry_run(&tmp.path);
    assert!(dry_empty.is_noop());
    let run_empty = migrate_project_dirs(&tmp.path).expect("noop migrate");
    assert!(run_empty.is_noop());

    // `.llm-wiki` -> `.niko-buddy` rename; `wiki` + `QM` merge with only-in-legacy, identical,
    // conflicting, and dir-vs-file; `.qmai` vs file `.niko-buddy`? No, test file target separately.
    tmp.write(".llm-wiki/state.json", r#"{"v":1}"#);
    tmp.write("wiki/only_legacy.md", "legacy-only");
    tmp.write("wiki/same.md", "identical-bytes");
    tmp.write("QM/same.md", "identical-bytes");
    tmp.write("wiki/diff.md", "legacy-version");
    tmp.write("QM/diff.md", "new-version-longer");
    tmp.write("wiki/clash", "legacy-file");
    fs::create_dir_all(tmp.path.join("QM/clash")).expect("mkdir QM/clash");

    let conflicts = migrate_project_dirs_conflicts(&tmp.path).expect("conflicts");
    let wiki_report = conflicts
        .iter()
        .find(|r| r.from == LEGACY_KNOWLEDGE_DIR)
        .expect("wiki conflict report");
    assert!(wiki_report.has_conflicts());
    assert_eq!(wiki_report.only_in_legacy, vec!["only_legacy.md"]);
    assert_eq!(wiki_report.identical, vec!["same.md"]);
    assert!(wiki_report.conflicting.contains(&"diff.md".to_string()));
    assert!(wiki_report.conflicting.contains(&"clash".to_string()));

    let dry = migrate_project_dirs_dry_run(&tmp.path);
    assert!(!dry.is_noop());
    assert_eq!(dry.migrated().len(), 1);
    assert_eq!(dry.merged().len(), 1);

    let report = migrate_project_dirs(&tmp.path).expect("migrate");
    assert_eq!(report.migrated().len(), 1);
    assert_eq!(report.merged().len(), 1);
    assert!(tmp.path.join(".niko-buddy/state.json").is_file());
    assert_eq!(
        fs::read_to_string(tmp.path.join("QM/only_legacy.md")).expect("moved"),
        "legacy-only"
    );
    assert_eq!(
        fs::read_to_string(tmp.path.join("QM/diff.md")).expect("kept new"),
        "new-version-longer"
    );
    assert_eq!(
        fs::read_to_string(tmp.path.join(LEGACY_CONFLICTS_DIR).join("wiki/diff.md"))
            .expect("backed up legacy"),
        "legacy-version"
    );
    assert!(!tmp.path.join("wiki").exists());

    // Target occupied by a regular file produces `SkippedTargetExists`.
    let tmp_file = TempDirGuard::new("target-file");
    tmp_file.write(".llm-wiki/a.md", "legacy");
    tmp_file.write(".niko-buddy", "blocking-file");
    let mut rec = MergeRecord::default();
    let act = apply_migration_step(&tmp_file.path, LEGACY_META_DIR, META_DIR, &mut rec)
        .expect("skip when target is file");
    assert_eq!(act, MigrationAction::SkippedTargetExists);
    let c_non_dir = migrate_project_dirs_conflicts(&tmp_file.path).expect("non-dir conflicts");
    assert_eq!(c_non_dir.len(), 1);
    assert_eq!(c_non_dir[0].conflicting, vec!["."]);
}

#[test]
fn w3c2_rollback_helpers_ensure_parent_safe_and_prune_empty_dirs() {
    let tmp = TempDirGuard::new("rollback");
    tmp.write("src_moved.md", "m");
    tmp.write("dst_moved.md", "m");
    tmp.write("src_bak.md", "b");
    tmp.write("bak_file.md", "b");

    // Clean rollback of both moved_in and backed_up, plus conflict when original already exists.
    let rec_conflict = MergeRecord {
        moved_in: vec![(tmp.path.join("src_moved.md"), tmp.path.join("dst_moved.md"))],
        backed_up: vec![(tmp.path.join("src_bak.md"), tmp.path.join("bak_file.md"))],
        discarded: Vec::new(),
    };
    let (ok_count, failed) = rollback_merges(&tmp.path, &[rec_conflict]);
    assert_eq!(ok_count, 0);
    assert_eq!(failed.len(), 2);

    fs::remove_file(tmp.path.join("src_moved.md")).expect("rm src_moved");
    fs::remove_file(tmp.path.join("src_bak.md")).expect("rm src_bak");
    let rec_ok = MergeRecord {
        moved_in: vec![(tmp.path.join("src_moved.md"), tmp.path.join("dst_moved.md"))],
        backed_up: vec![(tmp.path.join("src_bak.md"), tmp.path.join("bak_file.md"))],
        discarded: Vec::new(),
    };
    let (ok_count2, failed2) = rollback_merges(&tmp.path, &[rec_ok]);
    assert_eq!(ok_count2, 2);
    assert!(failed2.is_empty());

    // `rollback_renames` clean & conflict.
    let tmp_rn = TempDirGuard::new("rn");
    fs::create_dir_all(tmp_rn.path.join(META_DIR)).expect("mkdir META");
    fs::create_dir_all(tmp_rn.path.join(LEGACY_META_DIR)).expect("mkdir LEGACY");
    let (rn_ok, rn_fail) = rollback_renames(&tmp_rn.path, &[(LEGACY_META_DIR, META_DIR)]);
    assert_eq!(rn_ok, 0);
    assert_eq!(rn_fail.len(), 1);
    fs::remove_dir_all(tmp_rn.path.join(LEGACY_META_DIR)).expect("rm LEGACY");
    let (rn_ok2, rn_fail2) = rollback_renames(&tmp_rn.path, &[(LEGACY_META_DIR, META_DIR)]);
    assert_eq!(rn_ok2, 1);
    assert!(rn_fail2.is_empty());

    // `ensure_parent_dir_safe`: outside root, file blocker, nested create.
    let other_root = TempDirGuard::new("other");
    assert!(ensure_parent_dir_safe(&tmp.path, &other_root.path.join("a/b")).is_err());
    tmp.write("file_blocker", "x");
    assert!(ensure_parent_dir_safe(&tmp.path, &tmp.path.join("file_blocker/sub/a.md")).is_err());
    ensure_parent_dir_safe(&tmp.path, &tmp.path.join("nested/deep/file.md")).expect("mkdir");
    assert!(tmp.path.join("nested/deep").is_dir());

    // `prune_empty_dirs`: removes empty nested dir, preserves non-empty dir, ok on missing.
    assert!(prune_empty_dirs(&tmp.path.join("nonexistent")).is_ok());
    let empty_nested = tmp.path.join("empty_tree/a/b");
    fs::create_dir_all(&empty_nested).expect("mkdir empty_nested");
    prune_empty_dirs(&tmp.path.join("empty_tree")).expect("prune empty");
    assert!(!tmp.path.join("empty_tree").exists());
    tmp.write("keep_tree/empty_sub/.keep", "");
    fs::create_dir_all(tmp.path.join("keep_tree/really_empty")).expect("mkdir");
    prune_empty_dirs(&tmp.path.join("keep_tree")).expect("prune partial");
    assert!(tmp.path.join("keep_tree/empty_sub/.keep").is_file());
    assert!(!tmp.path.join("keep_tree/really_empty").exists());

    // `files_identical`: same length diff bytes vs diff length.
    tmp.write("fa", "abcd");
    tmp.write("fb", "abce");
    assert!(!files_identical(&tmp.path.join("fa"), &tmp.path.join("fb")).expect("cmp"));
    tmp.write("fc", "ab");
    assert!(!files_identical(&tmp.path.join("fa"), &tmp.path.join("fc")).expect("cmp len"));
}

#[cfg(unix)]
#[test]
fn w3c2_unix_symlink_and_enotdir_guards() {
    let mut tmp = TempDirGuard::new("unix");
    let real_dir = tmp.path.join("real");
    fs::create_dir_all(&real_dir).expect("mkdir real");
    let sym_dir = tmp.path.join("sym_dir");
    std::os::unix::fs::symlink(&real_dir, &sym_dir).expect("symlink dir");
    tmp.register_link(sym_dir.clone());

    let reg = tmp.path.join("reg_file");
    fs::write(&reg, b"x").expect("write reg");

    // `reject_if_symlink_or_reparse` hits ENOTDIR arm on `file/child`.
    assert!(reject_if_symlink_or_reparse(&reg.join("child"), "test").is_err());
    assert!(reject_if_symlink_or_reparse(&sym_dir, "test").is_err());
    assert!(reject_if_symlink_or_reparse(&tmp.path.join("missing"), "test").is_ok());

    // `ensure_no_symlink_under_root` rejects outside root, symlink root, symlink child.
    assert!(ensure_no_symlink_under_root(&tmp.path, Path::new("/etc/hosts"), "t").is_err());
    assert!(ensure_no_symlink_under_root(&sym_dir, &sym_dir.join("a"), "t").is_err());
    assert!(ensure_no_symlink_under_root(&tmp.path, &sym_dir.join("a"), "t").is_err());

    // `apply_migration_step` & `rename_dir_if_safe` ENOTDIR on non-dir source/target.
    let mut rec = MergeRecord::default();
    fs::create_dir_all(tmp.path.join("present_src")).expect("mkdir present_src");
    assert!(apply_migration_step(&tmp.path, "reg_file/sub", "dst", &mut rec).is_err());
    assert!(apply_migration_step(&tmp.path, "present_src", "reg_file/sub", &mut rec).is_err());
    assert!(rename_dir_if_safe(&tmp.path, "reg_file/sub", "dst").is_err());
    assert!(rename_dir_if_safe(&tmp.path, "present_src", "reg_file/sub").is_err());

    // `rename_dir_if_safe` rejects symlink source and symlink target.
    let link_src = tmp.path.join("link_src");
    std::os::unix::fs::symlink(&real_dir, &link_src).expect("symlink src");
    tmp.register_link(link_src);
    assert!(rename_dir_if_safe(&tmp.path, "link_src", "new_dst").is_err());

    fs::create_dir_all(tmp.path.join("real_src")).expect("mkdir real_src");
    let link_dst = tmp.path.join("link_dst");
    std::os::unix::fs::symlink(&real_dir, &link_dst).expect("symlink dst");
    tmp.register_link(link_dst);
    assert!(rename_dir_if_safe(&tmp.path, "real_src", "link_dst").is_err());

    // `prune_empty_dirs` skips symlink directories without deleting target.
    let prune_root = tmp.path.join("prune_root");
    fs::create_dir_all(&prune_root).expect("mkdir prune_root");
    let inner_link = prune_root.join("inner_sym");
    std::os::unix::fs::symlink(&real_dir, &inner_link).expect("symlink inner");
    tmp.register_link(inner_link);
    prune_empty_dirs(&prune_root).expect("prune with symlink");
    assert!(real_dir.is_dir());
}
