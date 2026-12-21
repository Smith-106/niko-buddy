// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::fs_scope::{with_test_scope_override, AppDirs};

struct TempProj(PathBuf);

impl TempProj {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-wiki-paths-w3c6-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("mkdir temp proj");
        Self(dir)
    }
}

impl Drop for TempProj {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_targeted_scope_denies_hit_wiki_root_db_and_file_guards() {
    let tmp = TempProj::new("scope");
    let qm = tmp.0.join(PRIMARY_WIKI_DIR);
    let notes = qm.join("notes");
    let meta = tmp.0.join(META_DIR);
    fs::create_dir_all(&notes).expect("mkdir QM/notes");
    fs::create_dir_all(&meta).expect("mkdir .niko-buddy");
    let proj = normalize_slashes(&tmp.0.to_string_lossy());

    // L156: deny only QM so validate_project_root passes and resolve_wiki_root fails at wiki_root.
    with_test_scope_override(
        false,
        Some(AppDirs {
            app_data_dir: Some(qm.clone()),
            ..Default::default()
        }),
        || {
            let err = resolve_wiki_root(&proj).expect_err("denied QM must fail at L156");
            assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
        },
    );

    // L243: mark tmp root as readonly via resource_dir with strict_no_temp_dir=true so Read passes
    // validate_project_root / resolve_wiki_root and Write fails at physical_path (L243).
    with_test_scope_override(
        true,
        Some(AppDirs {
            resource_dir: Some(tmp.0.clone()),
            ..Default::default()
        }),
        || {
            let err = resolve_wiki_file_path(&proj, "notes/a.md", Access::Write)
                .expect_err("readonly notes must fail Write at L243");
            assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
        },
    );

    // L243 (Read): deny only QM/notes via app_data_dir so resolve_wiki_root passes and Read fails.
    with_test_scope_override(
        false,
        Some(AppDirs {
            app_data_dir: Some(notes),
            ..Default::default()
        }),
        || {
            let err = resolve_wiki_file_path(&proj, "notes/a.md", Access::Read)
                .expect_err("denied notes must fail Read at L243");
            assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
        },
    );

    // L173: deny only .niko-buddy via app_data_dir so wiki_fts_db_path fails at db_path.
    with_test_scope_override(
        false,
        Some(AppDirs {
            app_data_dir: Some(meta),
            ..Default::default()
        }),
        || {
            let err = wiki_fts_db_path(&proj, Access::Read)
                .expect_err("denied meta dir must fail db path check");
            assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
        },
    );
}

#[cfg(unix)]
#[test]
fn w3c6_unix_validate_project_root_rejects_symlink_l96() {
    use std::os::unix::fs::symlink;

    let tmp = TempProj::new("unix-sym");
    let real_root = tmp.0.join("real_root");
    fs::create_dir_all(&real_root).expect("mkdir real_root");
    let sym_root = tmp.0.join("sym_root");
    symlink(&real_root, &sym_root).expect("symlink root");

    with_test_scope_override(false, None, || {
        let err = validate_project_root(&sym_root.to_string_lossy(), Access::Read)
            .expect_err("symlink project root must fail");
        assert!(err.contains("symlink") || err.contains("reparse"), "{err}");
    });
}

#[cfg(unix)]
#[test]
fn w3c7_unix_symlink_components_rejected_for_db_and_wiki_file() {
    use std::os::unix::fs::symlink;

    let tmp = TempProj::new("unix-sym-comp");
    let proj_dir = tmp.0.join("proj");
    let outside = tmp.0.join("outside");
    fs::create_dir_all(proj_dir.join(PRIMARY_WIKI_DIR)).expect("mkdir QM");
    fs::create_dir_all(&outside).expect("mkdir outside");
    symlink(&outside, proj_dir.join(META_DIR)).expect("symlink .niko-buddy");
    symlink(&outside, proj_dir.join(PRIMARY_WIKI_DIR).join("notes")).expect("symlink QM/notes");
    let proj = normalize_slashes(&proj_dir.to_string_lossy());

    with_test_scope_override(false, None, || {
        // L174: symlinked .niko-buddy rejected by ensure_no_symlink_components.
        let db_err = wiki_fts_db_path(&proj, Access::Read)
            .expect_err("symlinked meta dir must fail wiki_fts_db_path");
        assert!(
            db_err.contains("symlink") || db_err.contains("reparse"),
            "{db_err}"
        );

        // L244: symlinked QM/notes rejected by ensure_no_symlink_components.
        let file_err = resolve_wiki_file_path(&proj, "notes/a.md", Access::Read)
            .expect_err("symlinked wiki subdir must fail resolve_wiki_file_path");
        assert!(
            file_err.contains("symlink") || file_err.contains("reparse"),
            "{file_err}"
        );
    });
}

#[cfg(windows)]
#[test]
fn w3c7_windows_resolve_wiki_file_path_rejects_bare_slash() {
    let tmp = TempProj::new("win-slash");
    fs::create_dir_all(tmp.0.join(PRIMARY_WIKI_DIR)).expect("mkdir QM");
    let proj = normalize_slashes(&tmp.0.to_string_lossy());

    with_test_scope_override(false, None, || {
        let err = resolve_wiki_file_path(&proj, "/", Access::Read)
            .expect_err("bare slash must fail after stripping wiki prefix on Windows");
        assert!(!err.is_empty());
    });
}

#[test]
fn w3c9_resolve_wiki_root_rejects_legacy_wiki_regular_file() {
    let tmp = TempProj::new("w3c9-legacy-file");
    // L137: no QM/ dir and <proj>/wiki is a regular file.
    fs::write(tmp.0.join("wiki"), b"not-a-dir").expect("write wiki blocker");
    let proj = normalize_slashes(&tmp.0.to_string_lossy());

    with_test_scope_override(false, None, || {
        let err = resolve_wiki_root(&proj)
            .expect_err("regular file legacy wiki path must fail resolve_wiki_root");
        assert!(err.contains("遗留知识目录路径已存在但不是目录"), "{err}");
    });
}
