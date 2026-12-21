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
