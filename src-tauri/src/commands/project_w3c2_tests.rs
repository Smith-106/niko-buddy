// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-proj-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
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
fn w3c2_create_project_impl_validation_bootstrap_and_symlinks() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("create");

    // Validation failures before creating anything.
    assert!(create_project_impl("book".to_string(), "   ".to_string()).is_err());
    assert!(create_project_impl("book".to_string(), "bad\0path".to_string()).is_err());
    assert!(create_project_impl("book".to_string(), "bad\npath".to_string()).is_err());
    assert!(create_project_impl(
        "book".to_string(),
        tmp.path.join("a/../b").to_string_lossy().to_string()
    )
    .is_err());

    let regular_file = tmp.path.join("not-a-dir");
    fs::write(&regular_file, b"x").expect("write regular");
    assert!(create_project_impl(
        "book".to_string(),
        regular_file.to_string_lossy().to_string()
    )
    .is_err());

    // Happy-path full bootstrap creates layout, markdown files, .obsidian, and .novel/status.json.
    let parent_str = tmp.path.to_string_lossy().to_string();
    let proj =
        create_project_impl("novel-alpha".to_string(), parent_str.clone()).expect("create project");
    assert_eq!(proj.name, "novel-alpha");
    let proj_root = tmp.path.join("novel-alpha");
    for rel in [
        "schema.md",
        "purpose.md",
        "QM/index.md",
        "QM/log.md",
        "QM/overview.md",
        ".obsidian/app.json",
        ".obsidian/appearance.json",
        ".obsidian/core-plugins.json",
        ".novel/status.json",
    ] {
        assert!(proj_root.join(rel).is_file(), "missing {rel}");
    }

    // Re-calling `bootstrap_novel_status` preserves existing status.json.
    bootstrap_novel_status(&proj_root).expect("idempotent status bootstrap");

    // Target already exists.
    assert!(create_project_impl("novel-alpha".to_string(), parent_str.clone()).is_err());

    #[cfg(unix)]
    {
        let mut tmp_unix = TempDirGuard::new("unix-create");
        let real_parent = tmp_unix.path.join("real-parent");
        fs::create_dir_all(&real_parent).expect("mkdir real-parent");
        let link_parent = tmp_unix.path.join("link-parent");
        std::os::unix::fs::symlink(&real_parent, &link_parent).expect("symlink parent");
        tmp_unix.register_link(link_parent.clone());
        assert!(create_project_impl(
            "child".to_string(),
            link_parent.to_string_lossy().to_string()
        )
        .is_err());

        let link_target = real_parent.join("linked-proj");
        let target_dir = tmp_unix.path.join("outside-target");
        fs::create_dir_all(&target_dir).expect("mkdir outside-target");
        std::os::unix::fs::symlink(&target_dir, &link_target).expect("symlink target");
        tmp_unix.register_link(link_target);
        assert!(create_project_impl(
            "linked-proj".to_string(),
            real_parent.to_string_lossy().to_string()
        )
        .is_err());

        // `symlink_metadata` under a regular file hits non-NotFound ENOTDIR error arm.
        let reg = tmp_unix.path.join("blocker");
        fs::write(&reg, b"x").expect("write blocker");
        assert!(create_project_impl(
            "child".to_string(),
            reg.join("sub").to_string_lossy().to_string()
        )
        .is_err());
    }
}

#[test]
fn w3c2_validate_wiki_project_root_and_open_targets() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("validate");

    // Missing and non-dir root.
    assert!(validate_wiki_project_root(&tmp.path.join("missing")).is_err());
    let reg = tmp.path.join("reg.txt");
    fs::write(&reg, b"hi").expect("write reg");
    assert!(validate_wiki_project_root(&reg).is_err());

    // Empty dir rejected.
    let empty_dir = tmp.path.join("empty");
    fs::create_dir_all(&empty_dir).expect("mkdir empty");
    assert!(validate_wiki_project_root(&empty_dir).is_err());

    // Dir with a single `.md` file auto-creates `schema.md` and `QM/`.
    let md_only = tmp.path.join("md-only");
    fs::create_dir_all(&md_only).expect("mkdir md-only");
    fs::write(md_only.join("notes.md"), b"# Notes").expect("write notes.md");
    assert!(validate_wiki_project_root(&md_only)
        .expect_err("unapproved md-only must be rejected")
        .contains("FS_SCOPE_DENIED"));
    crate::fs_scope::grant_dir_subtree(&md_only).expect("grant md-only");
    validate_wiki_project_root(&md_only).expect("authorized md-only accepted");
    assert!(md_only.join("schema.md").is_file());
    assert!(md_only.join(KNOWLEDGE_DIR).is_dir());

    // `prepare_project_open` validation arms + happy path.
    assert!(prepare_project_open("  ").is_err());
    assert!(prepare_project_open("bad\0root").is_err());
    let opened = prepare_project_open(&md_only.to_string_lossy()).expect("prepare open");
    assert_eq!(opened.name, "md-only");

    // `open_project_with_optional_app` without AppHandle succeeds.
    let opened_no_app = open_project_with_optional_app::<tauri::test::MockRuntime>(
        None,
        &md_only.to_string_lossy(),
    )
    .expect("open without app");
    assert_eq!(opened_no_app.name, "md-only");

    // `validate_open_project_folder_target` and `validate_open_file_location_target`.
    assert!(validate_open_project_folder_target("  ").is_err());
    assert!(validate_open_project_folder_target("bad\0path").is_err());
    let folder_canon = validate_open_project_folder_target(&md_only.to_string_lossy())
        .expect("folder target valid");
    assert!(folder_canon.is_dir());

    assert!(
        validate_open_file_location_target(&md_only.join("missing.md").to_string_lossy()).is_err()
    );
    let file_canon =
        validate_open_file_location_target(&md_only.join("notes.md").to_string_lossy())
            .expect("file target valid");
    assert!(file_canon.is_file());

    #[cfg(unix)]
    {
        let mut tmp_unix = TempDirGuard::new("unix-validate");
        let real_root = tmp_unix.path.join("real-root");
        fs::create_dir_all(&real_root).expect("mkdir real-root");
        let link_root = tmp_unix.path.join("link-root");
        std::os::unix::fs::symlink(&real_root, &link_root).expect("symlink root");
        tmp_unix.register_link(link_root.clone());
        assert!(validate_wiki_project_root(&link_root).is_err());

        // Symlink marker inside project root is rejected.
        let marker_target = tmp_unix.path.join("target-schema.md");
        fs::write(&marker_target, b"# schema").expect("write target schema");
        let link_marker = real_root.join("schema.md");
        std::os::unix::fs::symlink(&marker_target, &link_marker).expect("symlink schema.md");
        tmp_unix.register_link(link_marker);
        assert!(validate_wiki_project_root(&real_root).is_err());

        // `symlink_metadata(root)` under a regular file hits non-NotFound ENOTDIR error arm.
        let reg = tmp_unix.path.join("file-blocker");
        fs::write(&reg, b"x").expect("write blocker");
        assert!(validate_wiki_project_root(&reg.join("child")).is_err());

        // `write_project_file` rejects symlink target.
        let link_out = tmp_unix.path.join("link-out.md");
        std::os::unix::fs::symlink(&marker_target, &link_out).expect("symlink out");
        tmp_unix.register_link(link_out.clone());
        assert!(write_project_file(link_out, "bad").is_err());
    }
}
