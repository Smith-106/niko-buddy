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
