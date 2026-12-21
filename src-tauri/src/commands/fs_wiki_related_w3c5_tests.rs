// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3c5-fswiki-{tag}-{}-{}",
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
fn w3c5_wiki_dir_scope_deny_after_project_root_allowed() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("scope-wiki");
    let qm = tmp.path.join(KNOWLEDGE_DIR);
    fs::create_dir_all(&qm).expect("mkdir QM");
    let proj_str = tmp.path.to_string_lossy().into_owned();

    // Verify wiki_dir fails fs_scope when only an unrelated sibling file is granted.
    let sibling_file = tmp.path.join("unrelated.txt");
    fs::write(&sibling_file, "ok").expect("write sibling");
    crate::fs_scope::grant_open_file(&sibling_file).expect("grant sibling file");
    crate::fs_scope::with_test_scope_override(true, None, || {
        let err = do_find_related_wiki_pages_detailed(&proj_str, "ref.pdf")
            .expect_err("wiki_dir must fail fs_scope exact-file grant");
        assert!(err.contains("FS_SCOPE_DENIED"), "unexpected err: {err}");
    });
}

#[test]
fn w3c5_double_truncation_paths_skip_duplicate_warnings() {
    let tmp = TempDirGuard::new("double-trunc");
    fs::write(tmp.path.join("a.md"), "sources: [\"ref.pdf\"]").expect("write a.md");
    fs::write(tmp.path.join("b.md"), "sources: [\"ref.pdf\"]").expect("write b.md");

    // L248: depth >= max_depth when truncated is already true.
    let mut r1 = RelatedWikiPagesReport {
        truncated: true,
        ..Default::default()
    };
    let mut rem1 = 10;
    collect_related_pages_with_limits(&tmp.path, "ref.pdf", 0, 0, &mut rem1, &mut r1)
        .expect("already-truncated depth check ok");
    assert!(r1.truncated);

    // L258: remaining == 0 on entry when truncated is already true.
    let mut r2 = RelatedWikiPagesReport {
        truncated: true,
        ..Default::default()
    };
    let mut rem2 = 0;
    collect_related_pages_with_limits(&tmp.path, "ref.pdf", 0, 5, &mut rem2, &mut r2)
        .expect("already-truncated zero-budget entry ok");
    assert!(r2.truncated);

    // L299: remaining hits 0 inside loop when truncated is already true.
    let mut r3 = RelatedWikiPagesReport {
        truncated: true,
        ..Default::default()
    };
    let mut rem3 = 1;
    collect_related_pages_with_limits(&tmp.path, "ref.pdf", 0, 5, &mut rem3, &mut r3)
        .expect("already-truncated mid-loop limit ok");
    assert!(r3.truncated);
    assert_eq!(rem3, 0);
}

#[cfg(unix)]
struct ModeGuard {
    path: PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_unreadable_subdirectory_increments_skipped_errors() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("unreadable-sub");
    let sub = tmp.path.join("locked_sub");
    fs::create_dir_all(&sub).expect("mkdir sub");
    fs::write(sub.join("note.md"), "sources: [\"ref.pdf\"]").expect("write note");
    fs::set_permissions(&sub, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = ModeGuard {
        path: sub.clone(),
        mode: 0o755,
    };
    // Skip cleanly if running as root (chmod 000 does not block read_dir).
    if fs::read_dir(&sub).is_ok() {
        return;
    }

    let mut report = RelatedWikiPagesReport::default();
    let mut rem = 50;
    collect_related_pages_with_limits(&tmp.path, "ref.pdf", 0, 5, &mut rem, &mut report)
        .expect("unreadable subdir must be skipped without aborting scan");
    assert_eq!(report.skipped_errors, 1);
    assert!(!report.truncated);
}

#[test]
fn w3c6_collect_related_pages_error_and_targeted_wiki_dir_scope_deny() {
    let tmp = TempDirGuard::new("w3c6-core");
    let qm = tmp.path.join(KNOWLEDGE_DIR);
    fs::create_dir_all(&qm).expect("mkdir QM");
    let proj_str = tmp.path.to_string_lossy().into_owned();

    // L111: collect_related_pages propagates unreadable root error.
    let mut out = Vec::new();
    let err = collect_related_pages(&tmp.path.join("missing"), "ref.pdf", &mut out)
        .expect_err("missing root must fail collect_related_pages");
    assert!(err.contains("Failed to read knowledge directory"), "{err}");

    // L61: deny only QM via app_data_dir so project_root passes and wiki_dir assert_path fails.
    crate::fs_scope::with_test_scope_override(
        false,
        Some(crate::fs_scope::AppDirs {
            app_data_dir: Some(qm.clone()),
            ..Default::default()
        }),
        || {
            let err_scope = do_find_related_wiki_pages_detailed(&proj_str, "ref.pdf")
                .expect_err("denied QM dir must fail fs_scope");
            assert!(err_scope.contains("FS_SCOPE_DENIED"), "{err_scope}");
        },
    );
}

#[cfg(unix)]
#[test]
fn w3c6_unix_symlink_project_and_wiki_dir_rejected() {
    use std::os::unix::fs::symlink;

    let tmp = TempDirGuard::new("w3c6-unix-sym");
    let real_proj = tmp.path.join("real_proj");
    let outside = tmp.path.join("outside");
    fs::create_dir_all(&real_proj).expect("mkdir real_proj");
    fs::create_dir_all(&outside).expect("mkdir outside");

    // L57: symlink project root fails assert_safe_fs_path.
    let sym_proj = tmp.path.join("sym_proj");
    symlink(&real_proj, &sym_proj).expect("symlink proj");
    let err_proj = do_find_related_wiki_pages_detailed(&sym_proj.to_string_lossy(), "ref.pdf")
        .expect_err("symlink project root must fail");
    assert!(
        err_proj.contains("symlink") || err_proj.contains("reparse"),
        "{err_proj}"
    );

    // L62: real project root with symlink QM passes resolve_knowledge_dir then fails assert_safe_fs_path.
    symlink(&outside, real_proj.join(KNOWLEDGE_DIR)).expect("symlink QM");
    let err_wiki = do_find_related_wiki_pages_detailed(&real_proj.to_string_lossy(), "ref.pdf")
        .expect_err("symlink QM dir must fail");
    assert!(
        err_wiki.contains("symlink") || err_wiki.contains("reparse"),
        "{err_wiki}"
    );
}

#[test]
fn w3c8_resolve_knowledge_dir_fallback_and_inspect_errors() {
    let tmp = TempDirGuard::new("w3c8-resolve");
    let proj = &tmp.path;

    // L29-32: regular file fails inspect_optional_dir with non-directory error.
    let reg_file = proj.join("not_a_dir");
    fs::write(&reg_file, b"file").expect("write reg_file");
    let err_file = inspect_optional_dir(&reg_file, "knowledge").expect_err("file rejected");
    assert!(err_file.contains("is not a directory"), "{err_file}");

    // L34-37: file/QM triggers ENOTDIR on Unix.
    #[cfg(unix)]
    {
        let err_enotdir = inspect_optional_dir(&reg_file.join(KNOWLEDGE_DIR), "knowledge")
            .expect_err("ENOTDIR must fail");
        assert!(err_enotdir.contains("Failed to inspect"), "{err_enotdir}");
    }

    // L46-47: missing QM falls back to legacy wiki dir.
    let legacy = proj.join(LEGACY_KNOWLEDGE_DIR);
    fs::create_dir_all(&legacy).expect("mkdir wiki");
    assert_eq!(
        resolve_knowledge_dir(proj).expect("fallback ok"),
        Some(legacy)
    );
}

#[test]
fn w3c8_do_find_related_wiki_pages_only_corrupt_utf8_and_matching_rules() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c8-match");
    let qm = tmp.path.join(KNOWLEDGE_DIR);
    let sources_dir = qm.join("sources");
    fs::create_dir_all(&sources_dir).expect("mkdir QM/sources");

    // L86-91: only corrupt UTF-8 .md file present -> Err with read error count.
    fs::write(qm.join("broken.md"), [0xffu8, 0xfe, 0xfd]).expect("write broken");
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = do_find_related_wiki_pages(&tmp.path.to_string_lossy(), "alpha.pdf")
            .expect_err("only unreadable md must fail");
        assert!(
            err.contains("Failed to scan related wiki pages cleanly")
                && err.contains("1 file/directory read error"),
            "{err}"
        );
    });

    // L194-204: sources/ stem match, inline YAML, multiline YAML, quoted body matches, and exclusions.
    fs::remove_file(qm.join("broken.md")).expect("remove broken");
    fs::write(sources_dir.join("alpha-summary.md"), "No filename in body").expect("write source");
    fs::write(
        qm.join("inline.md"),
        "---\nsources: [\"alpha.pdf\"]\n---\nbody",
    )
    .expect("write inline");
    fs::write(
        qm.join("multiline.md"),
        "---\nsources:\n  - other.pdf\n  - alpha.pdf\ntitle: End\n---\nbody",
    )
    .expect("write multiline");
    fs::write(
        qm.join("other_field.md"),
        "---\nsources:\n  - unrelated.pdf\ntitle: alpha.pdf\n---\nbody",
    )
    .expect("write other_field");
    fs::write(qm.join("quoted_double.md"), "See \"alpha.pdf\" here.").expect("write dq");
    fs::write(qm.join("quoted_single.md"), "See 'alpha.pdf' here.").expect("write sq");
    fs::write(qm.join("index.md"), "sources: [\"alpha.pdf\"]").expect("write index");

    let mut pages = Vec::new();
    collect_related_pages(&qm, "dir/alpha.pdf", &mut pages).expect("collect ok");
    assert_eq!(pages.len(), 5, "{pages:?}");
    assert!(pages.iter().any(|p| p.ends_with("alpha-summary.md")));
    assert!(pages.iter().any(|p| p.ends_with("inline.md")));
    assert!(pages.iter().any(|p| p.ends_with("multiline.md")));
    assert!(pages.iter().any(|p| p.ends_with("quoted_double.md")));
    assert!(pages.iter().any(|p| p.ends_with("quoted_single.md")));
    assert!(!pages.iter().any(|p| p.ends_with("other_field.md")));
    assert!(!pages.iter().any(|p| p.ends_with("index.md")));
}

#[cfg(unix)]
#[test]
fn w3c8_unix_skips_symlink_entries() {
    use std::os::unix::fs::symlink;

    let tmp = TempDirGuard::new("w3c8-unix-sym-skip");
    let qm = tmp.path.join(KNOWLEDGE_DIR);
    let outside = tmp.path.join("outside");
    fs::create_dir_all(&qm).expect("mkdir QM");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let target_md = outside.join("target.md");
    fs::write(&target_md, "sources: [\"alpha.pdf\"]").expect("write target");

    // L317-319: both symlinked file and symlinked directory are skipped.
    symlink(&target_md, qm.join("sym.md")).expect("symlink file");
    symlink(&outside, qm.join("sym_dir")).expect("symlink dir");
    let mut pages = Vec::new();
    collect_related_pages(&qm, "alpha.pdf", &mut pages).expect("collect ok");
    assert!(pages.is_empty(), "symlinks must be skipped: {pages:?}");
}

#[cfg(unix)]
#[test]
fn w3c9_unix_unreadable_qm_root_returns_error() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c9-unreadable-qm");
    let qm = tmp.path.join(KNOWLEDGE_DIR);
    fs::create_dir_all(&qm).expect("mkdir QM");
    fs::set_permissions(&qm, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = ModeGuard {
        path: qm.clone(),
        mode: 0o755,
    };
    if fs::read_dir(&qm).is_ok() {
        return;
    }

    // L73: unreadable QM root propagates Err from collect_related_pages_with_limits(depth == 0).
    let proj_str = tmp.path.to_string_lossy().into_owned();
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = match do_find_related_wiki_pages_detailed(&proj_str, "ref.pdf") {
            Ok(_) => panic!("unreadable QM root must return Err"),
            Err(e) => e,
        };
        assert!(err.contains("Failed to read knowledge directory"), "{err}");
    });
}

#[test]
fn w3c10_collect_related_pages_with_reader_counts_entry_and_stat_errors() {
    let tmp = TempDirGuard::new("w3c10-reader-errs");
    let bad_stat_path = tmp.path.join("bad-stat.md");
    let keys = parse_source_match_keys("ref.pdf");
    let mut report = RelatedWikiPagesReport::default();
    let mut rem = 50;

    let reader = |_: &Path| {
        Ok(vec![
            Err(std::io::Error::other("dir entry")),
            Ok(RelatedDirEntry {
                path: bad_stat_path.clone(),
                kind: Err(std::io::Error::other("stat")),
            }),
        ])
    };
    collect_related_pages_with_reader(&tmp.path, &keys, 0, 5, &mut rem, &mut report, &reader)
        .expect("injected entry and stat errors must be skipped");
    assert_eq!(report.skipped_errors, 2);
    assert!(report.pages.is_empty());
    assert!(!report.truncated);
}
