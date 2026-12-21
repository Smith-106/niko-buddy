// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-scope-path-w3c4-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&raw).expect("mkdir temp");
        let canon = std::fs::canonicalize(&raw).unwrap_or(raw);
        Self(strip_verbatim_prefix(&canon))
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c4_validate_and_normalize_cover_curdir_parent_and_control_bytes() {
    assert!(validate_raw_path(Path::new("")).is_err());
    assert!(validate_raw_path(Path::new("   ")).is_err());
    assert!(validate_raw_path(Path::new("/tmp/a\0b")).is_err());
    assert!(validate_raw_path(Path::new("/tmp/a\nb")).is_err());
    assert!(validate_raw_path(Path::new("/tmp/../etc")).is_err());
    assert!(validate_raw_path(Path::new("relative/path")).is_err());

    // CurDir (`./foo` and `.`) hits Component::CurDir branch in normalize_components.
    assert_eq!(
        normalize_components(Path::new("./foo")).expect("curdir prefix"),
        vec![NormComponent::Normal("foo".to_string())]
    );
    assert!(normalize_components(Path::new("."))
        .expect("dot")
        .is_empty());
    assert!(normalize_components(Path::new("/a/../b")).is_err());
    assert!(!has_normal_component(&[NormComponent::Root]));
    assert!(has_normal_component(&[
        NormComponent::Root,
        NormComponent::Normal("x".to_string())
    ]));
    assert!(!is_components_prefix(&[], &[NormComponent::Root]));
    assert!(is_components_prefix(
        &[NormComponent::Root, NormComponent::Normal("a".to_string())],
        &[
            NormComponent::Root,
            NormComponent::Normal("a".to_string()),
            NormComponent::Normal("b".to_string())
        ]
    ));
}

#[test]
fn w3c4_verify_ancestor_chain_covers_curdir_parent_and_missing_tail() {
    let tmp = TempDirGuard::new("anc");
    assert!(verify_ancestor_chain_no_symlink(Path::new(".")).is_ok());
    assert!(verify_ancestor_chain_no_symlink(Path::new("./a")).is_ok());
    assert_eq!(
        verify_ancestor_chain_no_symlink(Path::new("/a/../b")),
        Err(ResolvePathError::Invalid)
    );
    // Deep missing tail hits `ancestor_missing = true` continuation.
    assert!(verify_ancestor_chain_no_symlink(&tmp.0.join("m1").join("m2").join("m3.md")).is_ok());

    let (resolved, comps) = resolve_path_and_components(&tmp.0.join("m1").join("m2").join("m3.md"))
        .expect("resolve nested missing");
    assert!(resolved.ends_with(Path::new("m1").join("m2").join("m3.md")));
    assert!(has_normal_component(&comps));
}

#[cfg(unix)]
#[test]
fn w3c4_unix_enotdir_symlink_and_unreadable_parent_errors() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct PermRestore(Vec<(PathBuf, u32)>);
    impl Drop for PermRestore {
        fn drop(&mut self) {
            for (path, mode) in self.0.drain(..).rev() {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode));
            }
        }
    }

    let tmp = TempDirGuard::new("unix");
    let file = tmp.0.join("plain.md");
    std::fs::write(&file, b"hello").expect("write file");

    // Regular file as parent hits prev_was_non_dir && NotADirectory.
    assert!(verify_ancestor_chain_no_symlink(&file.join("child").join("leaf.md")).is_ok());
    assert_eq!(
        resolve_path_and_components(&file.join("child")),
        Err(ResolvePathError::Invalid)
    );

    // Symlink target & symlink ancestor return SymlinkOrReparse.
    let real_dir = tmp.0.join("real");
    std::fs::create_dir_all(&real_dir).expect("mkdir real");
    let link_dir = tmp.0.join("link");
    symlink(&real_dir, &link_dir).expect("symlink dir");
    assert_eq!(
        verify_ancestor_chain_no_symlink(&link_dir.join("a")),
        Err(ResolvePathError::SymlinkOrReparse)
    );
    assert_eq!(
        resolve_path_and_components(&link_dir),
        Err(ResolvePathError::SymlinkOrReparse)
    );
    assert_eq!(
        resolve_path_and_components(&link_dir.join("missing.md")),
        Err(ResolvePathError::SymlinkOrReparse)
    );

    // chmod 0o000 parent triggers non-NotFound inspect error (skip cleanly when root).
    let locked = tmp.0.join("locked");
    let inner = locked.join("inner");
    std::fs::create_dir_all(&inner).expect("mkdir inner");
    let existing = inner.join("a.md");
    std::fs::write(&existing, b"a").expect("write existing");
    let _restore = PermRestore(vec![(locked.clone(), 0o755)]);
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if std::fs::metadata(&existing).is_err() {
        assert_eq!(
            verify_ancestor_chain_no_symlink(&inner.join("missing.md")),
            Err(ResolvePathError::Invalid)
        );
        assert_eq!(
            resolve_path_and_components(&existing),
            Err(ResolvePathError::Invalid)
        );
        assert_eq!(
            resolve_path_and_components(&inner.join("missing.md")),
            Err(ResolvePathError::Invalid)
        );
    }
}

#[cfg(windows)]
#[test]
fn w3c4_windows_ads_and_verbatim_prefix_rejected() {
    assert!(validate_raw_path(Path::new(r"\\?\relative\path")).is_err());
    assert!(normalize_components(Path::new(r"\\.\pipe\demo")).is_err());
    let tmp = TempDirGuard::new("win-ads");
    assert_eq!(
        resolve_path_and_components(&tmp.0.join("missing:stream")),
        Err(ResolvePathError::Invalid)
    );
}
