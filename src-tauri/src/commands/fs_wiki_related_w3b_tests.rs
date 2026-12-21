// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3b2c-fswiki-{tag}-{}-{}",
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
fn w3b2c_inspect_frontmatter_and_parse_source_key_edges() {
    // Non-NotFound metadata error via NUL byte (lines 34-35)
    let err = inspect_optional_dir(Path::new("bad\0dir"), "knowledge").unwrap_err();
    assert!(err.contains("Failed to inspect"), "{err}");

    // Unclosed frontmatter (line 121), inline sources (line 129), indented list, no-extension key (line 172)
    assert!(!frontmatter_mentions_source_lower(
        "---\ntitle: test\n",
        "a.pdf"
    ));
    assert!(frontmatter_mentions_source_lower(
        "---\nsources: [\"a.pdf\"]\n---\nbody",
        "a.pdf"
    ));
    assert!(frontmatter_mentions_source_lower(
        "---\nsources:\n  - a.pdf\nother: x\n---\nbody",
        "a.pdf"
    ));
    assert!(!frontmatter_mentions_source_lower(
        "---\nsources:\n  - b.pdf\nother: a.pdf\n---\nbody",
        "a.pdf"
    ));
    let keys = parse_source_match_keys("README");
    assert_eq!(keys.file_stem_lower, "readme");
    assert_eq!(keys.file_name_lower, "readme");
}

#[test]
fn w3b2c_detailed_and_wrapper_find_related_pages_paths() {
    let tmp = TempDirGuard::new("detailed");
    let proj = tmp.path.to_string_lossy().into_owned();

    crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(do_find_related_wiki_pages_detailed(&proj, "ref.pdf").is_err());
    });

    crate::fs_scope::with_test_scope_override(false, None, || {
        // Missing QM/wiki returns empty default report (lines 58-59)
        let empty = do_find_related_wiki_pages_detailed(&proj, "ref.pdf").unwrap();
        assert!(empty.pages.is_empty());
        assert!(!empty.truncated);

        // QM with matching markdown and skipped index.md
        let qm = tmp.path.join(KNOWLEDGE_DIR);
        let sources = qm.join("sources");
        fs::create_dir_all(&sources).unwrap();
        fs::write(qm.join("index.md"), "sources: [\"ref.pdf\"]").unwrap();
        fs::write(qm.join("hit.md"), "---\nsources: [\"ref.pdf\"]\n---\nbody").unwrap();
        fs::write(sources.join("ref-summary.md"), "# Summary").unwrap();

        let detailed = do_find_related_wiki_pages_detailed(&proj, "ref.pdf").unwrap();
        assert_eq!(detailed.pages.len(), 2);
        let found = do_find_related_wiki_pages(&proj, "ref.pdf").unwrap();
        assert_eq!(found.len(), 2);

        // Direct call to collect_related_pages (lines 97-113)
        let mut results = Vec::new();
        collect_related_pages(&qm, "ref.pdf", &mut results).unwrap();
        assert_eq!(results.len(), 2);

        // remaining == 0 on entry hits lines 252-260
        let mut zero_report = RelatedWikiPagesReport::default();
        let mut zero_rem = 0usize;
        collect_related_pages_with_limits(&qm, "ref.pdf", 0, 5, &mut zero_rem, &mut zero_report)
            .unwrap();
        assert!(zero_report.truncated);
    });

    // Only invalid UTF-8 file causes do_find_related_wiki_pages to fail (lines 86-87)
    let err_tmp = TempDirGuard::new("only-err");
    let err_qm = err_tmp.path.join(KNOWLEDGE_DIR);
    fs::create_dir_all(&err_qm).unwrap();
    fs::write(err_qm.join("broken.md"), [0xffu8, 0xfe, 0xfd]).unwrap();
    let err_proj = err_tmp.path.to_string_lossy().into_owned();
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = do_find_related_wiki_pages(&err_proj, "ref.pdf").unwrap_err();
        assert!(
            err.contains("Failed to scan related wiki pages cleanly"),
            "{err}"
        );
    });
}

#[test]
fn w3b2c_scan_skips_symlink_or_junction_subdir() {
    let tmp = TempDirGuard::new("sym");
    let outside = TempDirGuard::new("outside");
    fs::write(outside.path.join("ext.md"), "sources: [\"ref.pdf\"]").unwrap();
    let link = tmp.path.join("linked_dir");
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&outside.path)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&outside.path, &link).is_ok();
    if linked {
        let mut report = RelatedWikiPagesReport::default();
        let mut rem = 50;
        collect_related_pages_with_limits(&tmp.path, "ref.pdf", 0, 5, &mut rem, &mut report)
            .unwrap();
        assert!(report.pages.is_empty());
        #[cfg(windows)]
        let _ = fs::remove_dir(&link);
        #[cfg(not(windows))]
        let _ = fs::remove_file(&link);
    }
}

#[test]
fn w3c4_detailed_rejects_non_dir_knowledge_and_symlink_paths() {
    let tmp = TempDirGuard::new("w3c4-nondir");
    let proj_str = tmp.path.to_string_lossy().into_owned();
    fs::write(tmp.path.join(KNOWLEDGE_DIR), b"not-a-dir").expect("write QM file");
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = do_find_related_wiki_pages_detailed(&proj_str, "ref.pdf")
            .expect_err("non-dir knowledge dir must fail");
        assert!(err.contains("not a directory"), "{err}");
    });
}

#[cfg(unix)]
#[test]
fn w3c4_detailed_unix_symlink_project_wiki_and_unreadable_root() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeGuard {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    let tmp = TempDirGuard::new("w3c4-unix");
    let real_proj = tmp.path.join("real_proj");
    fs::create_dir_all(&real_proj).expect("mkdir real_proj");
    let sym_proj = tmp.path.join("sym_proj");
    symlink(&real_proj, &sym_proj).expect("symlink proj");

    crate::fs_scope::with_test_scope_override(false, None, || {
        assert!(
            do_find_related_wiki_pages_detailed(&sym_proj.to_string_lossy(), "ref.pdf").is_err()
        );

        // Symlinked QM dir inside real project is rejected by assert_safe_fs_path(&wiki_dir).
        let outside = tmp.path.join("outside_qm");
        fs::create_dir_all(&outside).expect("mkdir outside_qm");
        let qm_link = real_proj.join(KNOWLEDGE_DIR);
        symlink(&outside, &qm_link).expect("symlink QM");
        assert!(
            do_find_related_wiki_pages_detailed(&real_proj.to_string_lossy(), "ref.pdf").is_err()
        );
        let _ = fs::remove_file(&qm_link);

        // Unreadable QM dir propagates root read error (skip if running as root).
        let qm_dir = real_proj.join(KNOWLEDGE_DIR);
        fs::create_dir_all(&qm_dir).expect("mkdir QM");
        fs::set_permissions(&qm_dir, fs::Permissions::from_mode(0o000)).expect("chmod 000 QM");
        let _guard = ModeGuard {
            path: qm_dir.clone(),
            mode: 0o755,
        };
        if fs::read_dir(&qm_dir).is_err() {
            let err = do_find_related_wiki_pages_detailed(&real_proj.to_string_lossy(), "ref.pdf")
                .expect_err("unreadable QM dir must err");
            assert!(err.contains("Failed to read knowledge directory"), "{err}");
        }
    });
}
