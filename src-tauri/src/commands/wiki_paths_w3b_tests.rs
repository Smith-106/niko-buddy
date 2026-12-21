// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::fs_scope::with_test_scope_override;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3b2c-wikipaths-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3b2c_normalize_and_validation_guard_edges() {
    // normalize_to_virtual_wiki_path empty project & empty rel (lines 62, 64)
    assert_eq!(normalize_to_virtual_wiki_path("", "QM", "a.md"), "QM/a.md");
    assert_eq!(
        normalize_to_virtual_wiki_path("/proj", "QM", ""),
        "/proj/QM"
    );

    // validate_no_traversal_or_trailing_dot edges (lines 72, 75, 81-82)
    assert!(validate_no_traversal_or_trailing_dot("   ").is_err());
    assert!(validate_no_traversal_or_trailing_dot("a\0b.md").is_err());
    assert!(validate_no_traversal_or_trailing_dot("dir./a.md").is_err());
    assert!(validate_no_traversal_or_trailing_dot("dir /a.md").is_err());
    assert!(validate_no_traversal_or_trailing_dot("./a.md").is_ok());

    // strip_wiki_prefix: absolute outside path (lines 221-222) and bare relative path (line 224)
    let tmp = TempDirGuard::new("strip");
    let outside = tmp.path.join("outside.md");
    assert!(strip_wiki_prefix("/other/proj", &outside.to_string_lossy()).is_err());
    assert_eq!(
        strip_wiki_prefix("/other/proj", "chapters/ch-1.md").unwrap(),
        "chapters/ch-1.md"
    );
}

#[test]
fn w3b2c_root_file_and_db_path_error_edges() {
    let tmp = TempDirGuard::new("root-err");
    let proj = normalize_slashes(&tmp.path.to_string_lossy());

    with_test_scope_override(false, None, || {
        // Empty / missing / regular-file project roots (lines 93, 98, 100)
        assert!(validate_project_root("   ", Access::Read).is_err());
        assert!(validate_project_root(&format!("{proj}/missing"), Access::Read).is_err());
        let as_file = tmp.path.join("file.txt");
        fs::write(&as_file, b"hi").unwrap();
        assert!(validate_project_root(&as_file.to_string_lossy(), Access::Read).is_err());

        // resolve_wiki_file_and_db_path happy path (line 281)
        fs::create_dir_all(tmp.path.join("QM/notes")).unwrap();
        let (resolved, db_path) =
            resolve_wiki_file_and_db_path(&proj, "notes/a.md", Access::Read, Access::Write)
                .unwrap();
        assert_eq!(resolved.rel_path, "notes/a.md");
        assert!(db_path.ends_with(WIKI_FTS_DB_FILE));

        // Absolute outside path fails resolve_wiki_file_path (line 234)
        let other = TempDirGuard::new("other");
        let outside = other.path.join("secret.md");
        assert!(resolve_wiki_file_path(&proj, &outside.to_string_lossy(), Access::Read).is_err());

        // Trailing dot relative segment fails validate_no_traversal_or_trailing_dot
        assert!(resolve_wiki_file_path(&proj, "QM/bad./a.md", Access::Read).is_err());
    });

    // Strict denied scope fails wiki_fts_db_path_from_root & wiki_fts_db_path (lines 173, 181)
    with_test_scope_override(true, None, || {
        assert!(wiki_fts_db_path_from_root(&tmp.path, Access::Read).is_err());
        assert!(wiki_fts_db_path(&proj, Access::Read).is_err());
    });

    // Junction/symlink at legacy wiki/ and .niko-buddy fails closed (lines 130, 174, 244)
    let leg_tmp = TempDirGuard::new("leg-junc");
    let leg_proj = normalize_slashes(&leg_tmp.path.to_string_lossy());
    let outside = TempDirGuard::new("junc-out");
    let legacy_link = leg_tmp.path.join(LEGACY_WIKI_DIR);
    let meta_link = leg_tmp.path.join(META_DIR);
    #[cfg(windows)]
    let mk_junc = |link: &Path, target: &Path| {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    #[cfg(unix)]
    let mk_junc = |link: &Path, target: &Path| std::os::unix::fs::symlink(target, link).is_ok();

    with_test_scope_override(false, None, || {
        if mk_junc(&legacy_link, &outside.path) {
            assert!(resolve_wiki_root(&leg_proj).is_err());
            #[cfg(windows)]
            let _ = fs::remove_dir(&legacy_link);
            #[cfg(not(windows))]
            let _ = fs::remove_file(&legacy_link);
        }
        if mk_junc(&meta_link, &outside.path) {
            assert!(wiki_fts_db_path_from_root(&leg_tmp.path, Access::Write).is_err());
            assert!(
                resolve_wiki_file_and_db_path(&leg_proj, "a.md", Access::Read, Access::Write)
                    .is_err()
            );
            #[cfg(windows)]
            let _ = fs::remove_dir(&meta_link);
            #[cfg(not(windows))]
            let _ = fs::remove_file(&meta_link);
        }
    });
}

#[test]
fn w3c5_wiki_paths_scope_and_unix_permission_edges() {
    let tmp = TempDirGuard::new("w3c5-scope");
    let proj = normalize_slashes(&tmp.path.to_string_lossy());
    fs::create_dir_all(tmp.path.join("QM/notes")).unwrap();

    // Scope denied hits L96/L156/L243
    with_test_scope_override(true, None, || {
        assert!(validate_project_root(&proj, Access::Read).is_err());
        assert!(resolve_wiki_root(&proj).is_err());
        assert!(resolve_wiki_file_path(&proj, "notes/a.md", Access::Read).is_err());
    });

    // Trailing dot in relative segment after stripping QM/ hits L235
    with_test_scope_override(false, None, || {
        assert!(resolve_wiki_file_path(&proj, "notes/bad./a.md", Access::Read).is_err());
        assert!(resolve_wiki_file_path(&proj, "notes/a.md", Access::Read).is_ok());
    });

    // On Unix, unreadable project dir triggers non-NotFound symlink_metadata errors (L141/L150)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        struct RestorePerm {
            path: PathBuf,
            mode: u32,
        }
        impl Drop for RestorePerm {
            fn drop(&mut self) {
                let mut perms = match fs::metadata(&self.path) {
                    Ok(m) => m.permissions(),
                    Err(_) => return,
                };
                perms.set_mode(self.mode);
                let _ = fs::set_permissions(&self.path, perms);
            }
        }

        let locked_dir = tmp.path.join("locked-proj");
        fs::create_dir_all(&locked_dir).unwrap();
        let orig_mode = fs::metadata(&locked_dir).unwrap().permissions().mode();
        let _restore = RestorePerm {
            path: locked_dir.clone(),
            mode: orig_mode,
        };
        let mut perms = fs::metadata(&locked_dir).unwrap().permissions();
        perms.set_mode(0o000);
        fs::set_permissions(&locked_dir, perms).unwrap();

        // Skip cleanly if running as root where mode 0o000 does not block lookup.
        if fs::symlink_metadata(locked_dir.join("QM")).is_err() {
            let locked_proj = normalize_slashes(&locked_dir.to_string_lossy());
            with_test_scope_override(false, None, || {
                let res = resolve_wiki_root(&locked_proj);
                assert!(res.is_err());
            });
        }
    }
}
