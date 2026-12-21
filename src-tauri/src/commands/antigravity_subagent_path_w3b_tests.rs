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

#[test]
fn w3c2_rejects_unc_verbatim_device_and_control_chars() {
    for raw in [
        r"\\server\share\dir",
        "//server/share/dir",
        r"\\?\C:\foo",
        r"\\.\pipe\x",
    ] {
        assert!(
            reject_unc_verbatim_or_device_prefix(raw, Path::new(raw)).is_err(),
            "must reject {raw}"
        );
    }
    assert!(resolve_subagent_cwd(Some("/tmp/bad\0dir"), None, None).is_err());
    assert!(resolve_subagent_cwd(Some("   "), None, None).is_ok());
}

#[test]
fn w3c2_resolve_subagent_cwd_file_active_root_trusted_and_untrusted() {
    let tmp = TempDirGuard::new("resolve");
    let proj = tmp.path().join("project");
    let sub = proj.join("sub");
    std::fs::create_dir_all(&sub).expect("create sub");
    let file_path = tmp.path().join("plain.txt");
    std::fs::write(&file_path, b"x").expect("write file");

    let file_err =
        resolve_subagent_cwd(Some(&file_path.to_string_lossy()), None, None).unwrap_err();
    assert!(file_err.contains("existing directory"), "got: {file_err}");

    let sub_str = sub.to_string_lossy();
    let untrusted_err = resolve_subagent_cwd(Some(&sub_str), None, None).unwrap_err();
    assert!(
        untrusted_err.contains("WORKSPACE_UNTRUSTED"),
        "got: {untrusted_err}"
    );

    let canon_sub = strip_verbatim_prefix(&std::fs::canonicalize(&sub).expect("canon sub"));
    let via_active = resolve_subagent_cwd(Some(&sub_str), None, Some(&proj))
        .expect("allowed under active project root");
    assert_eq!(via_active, canon_sub);

    let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![]);
    let _ = store.add_root(&proj.to_string_lossy()).expect("trust proj");
    let via_store = resolve_subagent_cwd(Some(&sub_str), Some(&store), None)
        .expect("allowed via trusted store");
    assert_eq!(via_store, canon_sub);

    #[cfg(unix)]
    {
        let link = tmp.path().join("sym-dir");
        std::os::unix::fs::symlink(&sub, &link).expect("symlink");
        let link_err =
            resolve_subagent_cwd(Some(&link.to_string_lossy()), Some(&store), None).unwrap_err();
        assert!(
            link_err.to_ascii_lowercase().contains("symlink"),
            "got: {link_err}"
        );
        let canon_child = strip_verbatim_prefix(&std::fs::canonicalize(&sub).expect("canon"));
        assert!(!is_under_verified_active_project_root(
            &sub,
            &canon_child,
            Some(&link)
        ));
    }
}
