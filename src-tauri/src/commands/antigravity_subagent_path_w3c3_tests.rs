// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct W3c3PathGuard(PathBuf);

impl W3c3PathGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-subagent-path-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for W3c3PathGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c3_active_project_root_guards_and_prefix_mismatch() {
    let tmp = W3c3PathGuard::new("guards");
    let proj = tmp.0.join("proj");
    let child = proj.join("nested");
    let sibling = tmp.0.join("proj-sibling");
    std::fs::create_dir_all(&child).expect("mkdir child");
    std::fs::create_dir_all(&sibling).expect("mkdir sibling");

    let canon_child = strip_verbatim_prefix(&std::fs::canonicalize(&child).expect("canon child"));
    let canon_sibling =
        strip_verbatim_prefix(&std::fs::canonicalize(&sibling).expect("canon sibling"));

    assert!(!is_under_verified_active_project_root(
        &child,
        &canon_child,
        None
    ));
    assert!(!is_under_verified_active_project_root(
        &child,
        &canon_child,
        Some(Path::new(r"\\server\share\dir"))
    ));
    assert!(!is_under_verified_active_project_root(
        &child,
        &canon_child,
        Some(Path::new("relative/dir"))
    ));
    assert!(!is_under_verified_active_project_root(
        &sibling,
        &canon_sibling,
        Some(&proj)
    ));
    assert!(is_under_verified_active_project_root(
        &child,
        &canon_child,
        Some(&proj)
    ));

    // Component boundary check: `/proj` must NOT match `/proj-sibling`.
    assert!(!is_component_prefix_match(&proj, &sibling));
    assert!(is_component_prefix_match(&proj, &proj));
    assert!(is_component_prefix_match(&proj, &child));

    // Control characters and blanks.
    assert!(resolve_subagent_cwd(None, None, None).is_ok());
    assert!(resolve_subagent_cwd(Some(""), None, None).is_ok());
    assert!(resolve_subagent_cwd(Some("   "), None, None).is_ok());
    assert!(resolve_subagent_cwd(Some("/tmp/bad\nline"), None, None).is_err());
}

#[cfg(unix)]
#[test]
fn w3c3_unix_symlink_candidate_and_active_root_rejected() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    let tmp = W3c3PathGuard::new("unix-sym");
    let real_root = tmp.0.join("real");
    let real_child = real_root.join("child");
    std::fs::create_dir_all(&real_child).expect("mkdir child");

    let link_child = tmp.0.join("sym-child");
    std::os::unix::fs::symlink(&real_child, &link_child).expect("symlink child");
    let link_root = tmp.0.join("sym-root");
    std::os::unix::fs::symlink(&real_root, &link_root).expect("symlink root");

    let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![]);
    let _ = store
        .add_root(&tmp.0.to_string_lossy())
        .expect("trust temp root");

    let sym_err =
        resolve_subagent_cwd(Some(&link_child.to_string_lossy()), Some(&store), None).unwrap_err();
    assert!(
        sym_err.to_ascii_lowercase().contains("symlink"),
        "got: {sym_err}"
    );

    let canon_child = strip_verbatim_prefix(&std::fs::canonicalize(&real_child).expect("canon"));
    assert!(!is_under_verified_active_project_root(
        &real_child,
        &canon_child,
        Some(&link_root)
    ));

    let non_utf8 = Path::new(OsStr::from_bytes(b"/tmp/\xfe\xff-w3c3"));
    assert!(!is_under_verified_active_project_root(
        &real_child,
        &canon_child,
        Some(non_utf8)
    ));

    let file_root = tmp.0.join("root-is-file");
    std::fs::write(&file_root, b"x").expect("write file");
    assert!(!is_under_verified_active_project_root(
        &real_child,
        &canon_child,
        Some(&file_root)
    ));

    // Real non-UTF-8 directory name on filesystems that allow raw bytes (e.g. Linux ext4/tmpfs).
    let non_utf8_dir = tmp.0.join(OsStr::from_bytes(b"nonutf8-\xfe\xff-w3c4"));
    if std::fs::create_dir(&non_utf8_dir).is_ok() {
        assert!(!is_under_verified_active_project_root(
            &real_child,
            &canon_child,
            Some(&non_utf8_dir)
        ));
    }
}
