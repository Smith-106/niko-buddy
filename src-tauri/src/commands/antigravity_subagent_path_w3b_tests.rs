// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-subagent-path-w3b-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn path_segment_keys_and_component_prefix_match_edge_cases() {
    let cur = path_segment_keys(Path::new("./alpha/./beta")).expect("curdir normalized");
    assert!(cur
        .iter()
        .any(|k| matches!(k, PathSegKey::Normal(s) if s == "alpha")));
    assert_eq!(path_segment_keys(Path::new("alpha/../beta")), None);

    #[cfg(windows)]
    assert_eq!(path_segment_keys(Path::new("C:\\")), None);
    #[cfg(not(windows))]
    assert_eq!(path_segment_keys(Path::new("/")), None);

    assert!(!is_component_prefix_match(
        Path::new("a/../b"),
        Path::new("/tmp/x")
    ));
    assert!(!is_component_prefix_match(
        Path::new("/tmp/x"),
        Path::new("a/../b")
    ));
}

#[test]
fn is_under_verified_active_project_root_rejects_bad_roots() {
    let tmp = TempDirGuard::new("roots");
    let candidate = tmp.path().join("child");
    std::fs::create_dir_all(&candidate).expect("create child dir");
    let canon = strip_verbatim_prefix(&std::fs::canonicalize(&candidate).expect("canon"));

    let missing_root = tmp.path().join("does-not-exist");
    assert!(!is_under_verified_active_project_root(
        &candidate,
        &canon,
        Some(&missing_root)
    ));

    let file_root = tmp.path().join("regular-file.txt");
    std::fs::write(&file_root, b"not a dir").expect("write file root");
    assert!(!is_under_verified_active_project_root(
        &candidate,
        &canon,
        Some(&file_root)
    ));

    #[cfg(unix)]
    {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let non_utf8 = Path::new(OsStr::from_bytes(b"/tmp/\xff\xfe-bad"));
        assert!(!is_under_verified_active_project_root(
            &candidate,
            &canon,
            Some(non_utf8)
        ));
    }
}

#[test]
fn resolve_subagent_cwd_reports_missing_directory() {
    let tmp = TempDirGuard::new("missing");
    let missing = tmp.path().join("no-such-dir");
    let missing_str = missing.to_string_lossy();
    let err = resolve_subagent_cwd(Some(&missing_str), None, None).unwrap_err();
    let lower = err.to_ascii_lowercase();
    assert!(
        lower.contains("failed to inspect"),
        "expected inspect failure error, got: {err}"
    );
}
