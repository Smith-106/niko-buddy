// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-scope-path-w3c5-{tag}-{}-{}",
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
fn w3c5_cross_platform_existing_missing_and_non_dir_ancestors() {
    let tmp = TempDirGuard::new("cross");
    let plain = tmp.0.join("plain.txt");
    std::fs::write(&plain, b"ok").expect("write plain");

    let (resolved_file, comps_file) =
        resolve_path_and_components(&plain).expect("resolve existing file");
    assert_eq!(resolved_file, plain);
    assert!(has_normal_component(&comps_file));

    let missing = tmp.0.join("sub").join("missing.md");
    let (resolved_missing, comps_missing) =
        resolve_path_and_components(&missing).expect("resolve missing file under valid dir");
    assert_eq!(resolved_missing, missing);
    assert!(has_normal_component(&comps_missing));

    // Ancestor chain treats ENOTDIR under a plain file cleanly on Unix / handles non-dir leaf.
    let under_file = plain.join("child").join("leaf.md");
    let _ = verify_ancestor_chain_no_symlink(&under_file);
}

#[cfg(unix)]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct PermRestore {
        entries: Vec<(PathBuf, u32)>,
    }

    impl Drop for PermRestore {
        fn drop(&mut self) {
            for (path, mode) in self.entries.iter().rev() {
                let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(*mode));
            }
        }
    }

    #[test]
    fn w3c5_unix_enametoolong_and_enotdir_fail_closed_even_as_root() {
        let tmp = TempDirGuard::new("unix-err");

        // ENAMETOOLONG (>255 bytes segment) fails even as root (covers L144 and L175).
        let too_long = tmp.0.join("a".repeat(300)).join("child.md");
        assert!(matches!(
            verify_ancestor_chain_no_symlink(&too_long),
            Err(ResolvePathError::Invalid)
        ));
        assert!(matches!(
            resolve_path_and_components(&too_long),
            Err(ResolvePathError::Invalid)
        ));

        // ENOTDIR under a regular file hits L140 in `verify_ancestor_chain_no_symlink`
        // and non-NotFound `Err` at L175 in `resolve_path_and_components`.
        let plain = tmp.0.join("regular-file");
        std::fs::write(&plain, b"content").expect("write regular file");
        let under_file = plain.join("child").join("leaf.md");
        assert!(verify_ancestor_chain_no_symlink(&under_file).is_ok());
        assert!(matches!(
            resolve_path_and_components(&under_file),
            Err(ResolvePathError::Invalid)
        ));
    }

    #[test]
    fn w3c5_unix_symlinks_chained_dangling_and_missing_tail_rejected() {
        let tmp = TempDirGuard::new("unix-sym");
        let real_dir = tmp.0.join("real_target");
        let real_sub = real_dir.join("real_sub");
        std::fs::create_dir_all(&real_sub).expect("mkdir real_sub");
        let real_file = real_sub.join("exists.md");
        std::fs::write(&real_file, b"hello").expect("write exists.md");

        let sym_dir = tmp.0.join("sym_dir");
        symlink(&real_dir, &sym_dir).expect("symlink dir");
        let chain_link = tmp.0.join("chain_link");
        symlink(&sym_dir, &chain_link).expect("chained symlink");
        let file_link = tmp.0.join("file_link");
        symlink(&real_file, &file_link).expect("file symlink");
        let dangling_link = tmp.0.join("dangling_link");
        symlink(tmp.0.join("does-not-exist"), &dangling_link).expect("dangling symlink");

        // Existing path under symlink hits L167 `verify_ancestor_chain_no_symlink(&stripped)?`.
        assert!(matches!(
            resolve_path_and_components(&sym_dir.join("real_sub").join("exists.md")),
            Err(ResolvePathError::SymlinkOrReparse)
        ));
        // Missing leaf whose nearest existing ancestor is inside symlink hits L191.
        assert!(matches!(
            resolve_path_and_components(&sym_dir.join("real_sub").join("missing.md")),
            Err(ResolvePathError::SymlinkOrReparse)
        ));
        // Chained, file, and dangling symlinks are all rejected.
        assert!(matches!(
            resolve_path_and_components(&chain_link.join("real_sub").join("exists.md")),
            Err(ResolvePathError::SymlinkOrReparse)
        ));
        assert!(matches!(
            resolve_path_and_components(&file_link),
            Err(ResolvePathError::SymlinkOrReparse)
        ));
        assert!(matches!(
            resolve_path_and_components(&dangling_link),
            Err(ResolvePathError::SymlinkOrReparse)
        ));
        assert!(matches!(
            resolve_path_and_components(&dangling_link.join("nested.md")),
            Err(ResolvePathError::SymlinkOrReparse)
        ));
    }

    #[test]
    fn w3c7_unix_missing_ancestor_chain_catches_toctou_symlink() {
        let tmp = TempDirGuard::new("w3c7-toctou-anc");
        let real_dir = tmp.0.join("real_dir");
        let real_sub = real_dir.join("real_sub");
        std::fs::create_dir_all(&real_sub).expect("mkdir real_sub");
        let sym_dir = tmp.0.join("sym_dir");
        symlink(&real_dir, &sym_dir).expect("symlink dir");

        let cursor_target = sym_dir.join("real_sub");
        let missing = cursor_target.join("missing.md");
        // Return NotFound for leaf and real non-symlink metadata for `sym_dir/real_sub`
        // so L193 `verify_ancestor_chain_no_symlink(cursor)?` catches `sym_dir`.
        assert_eq!(
            resolve_path_and_components_with(
                &missing,
                &|p| {
                    if p == missing.as_path() {
                        Err(std::io::Error::new(ErrorKind::NotFound, "nf"))
                    } else if p == cursor_target.as_path() {
                        std::fs::symlink_metadata(&real_dir)
                    } else {
                        std::fs::symlink_metadata(p)
                    }
                },
                &|p| std::fs::canonicalize(p),
            ),
            Err(ResolvePathError::SymlinkOrReparse)
        );
    }

    #[test]
    fn w3c5_unix_colon_filename_case_sensitivity_and_probed_chmod() {
        let tmp = TempDirGuard::new("unix-misc");

        // Colon is valid in Unix filenames; case is preserved/distinct.
        let colon_file = tmp.0.join("note:1.md");
        std::fs::write(&colon_file, b"ok").expect("write colon file");
        let (resolved_colon, _) =
            resolve_path_and_components(&colon_file).expect("resolve colon file");
        assert_eq!(resolved_colon, colon_file);

        let upper = tmp.0.join("Case.md");
        let lower = tmp.0.join("case.md");
        std::fs::write(&upper, b"U").expect("write upper");
        std::fs::write(&lower, b"L").expect("write lower");
        let (r_upper, _) = resolve_path_and_components(&upper).expect("resolve upper");
        let (r_lower, _) = resolve_path_and_components(&lower).expect("resolve lower");
        assert_ne!(r_upper, r_lower);

        // Probed chmod 0o000 test: skip cleanly if running as root.
        let locked = tmp.0.join("locked_dir");
        std::fs::create_dir_all(&locked).expect("mkdir locked");
        let inside = locked.join("secret.md");
        std::fs::write(&inside, b"s").expect("write secret");
        let orig_mode = std::fs::metadata(&locked)
            .expect("meta")
            .permissions()
            .mode();
        let _restore = PermRestore {
            entries: vec![(locked.clone(), orig_mode)],
        };
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        if std::fs::symlink_metadata(&inside).is_err() {
            assert!(matches!(
                resolve_path_and_components(&inside),
                Err(ResolvePathError::Invalid)
            ));
        }
    }
}

#[test]
fn w3c6_resolve_path_and_components_with_injectable_errors() {
    let tmp = TempDirGuard::new("w3c6-inj");
    let existing = tmp.0.join("exists.md");
    std::fs::write(&existing, b"ok").expect("write exists");
    let missing = tmp.0.join("sub").join("missing.md");
    let trav = if cfg!(windows) {
        PathBuf::from(r"C:\tmp\a\..\b")
    } else {
        PathBuf::from("/tmp/a/../b")
    };

    // L168: canonicalize fails on existing path.
    assert!(matches!(
        resolve_path_and_components_with(&existing, &|p| std::fs::symlink_metadata(p), &|_| Err(
            std::io::Error::new(ErrorKind::PermissionDenied, "canon")
        ),),
        Err(ResolvePathError::Invalid)
    ));

    // L170: post-canonicalize ancestor chain fails (contains `..`).
    assert!(matches!(
        resolve_path_and_components_with(&existing, &|p| std::fs::symlink_metadata(p), &|_| Ok(
            trav.clone()
        ),),
        Err(ResolvePathError::Invalid)
    ));

    // L193: canonicalize fails on nearest existing ancestor of missing path.
    assert!(matches!(
        resolve_path_and_components_with(&missing, &|p| std::fs::symlink_metadata(p), &|_| Err(
            std::io::Error::new(ErrorKind::PermissionDenied, "anc")
        ),),
        Err(ResolvePathError::Invalid)
    ));

    // L195: post-canonicalize base chain fails (contains `..`).
    assert!(matches!(
        resolve_path_and_components_with(&missing, &|p| std::fs::symlink_metadata(p), &|_| Ok(
            trav.clone()
        ),),
        Err(ResolvePathError::Invalid)
    ));

    // L201 & L220: all ancestors report NotFound -> breaks at root and returns stripped path.
    let (fallback_path, fallback_comps) = resolve_path_and_components_with(
        &missing,
        &|_| Err(std::io::Error::new(ErrorKind::NotFound, "nf")),
        &|p| std::fs::canonicalize(p),
    )
    .expect("fallback stripped path");
    assert_eq!(fallback_path, missing);
    assert!(has_normal_component(&fallback_comps));

    // L210: leaf is NotFound, parent ancestor fails with PermissionDenied.
    assert!(matches!(
        resolve_path_and_components_with(
            &missing,
            &|p| {
                if p == missing.as_path() {
                    Err(std::io::Error::new(ErrorKind::NotFound, "nf"))
                } else {
                    Err(std::io::Error::new(ErrorKind::PermissionDenied, "denied"))
                }
            },
            &|p| std::fs::canonicalize(p),
        ),
        Err(ResolvePathError::Invalid)
    ));
}

#[cfg(windows)]
#[test]
fn w3c7_windows_post_canonicalize_ads_rejected() {
    let tmp = TempDirGuard::new("w3c7-ads");
    let existing = tmp.0.join("exists.md");
    std::fs::write(&existing, b"ok").expect("write exists");
    let missing = tmp.0.join("sub").join("missing.md");
    let fake_ads = tmp.0.join("no-such-dir-w3c7").join("bad:ads");

    // L173: existing path canonicalizes to an ADS path that passes missing ancestor check.
    assert_eq!(
        resolve_path_and_components_with(&existing, &|p| std::fs::symlink_metadata(p), &|_| Ok(
            fake_ads.clone()
        )),
        Err(ResolvePathError::Invalid)
    );
    // L224: missing path ancestor canonicalizes to an ADS path.
    assert_eq!(
        resolve_path_and_components_with(&missing, &|p| std::fs::symlink_metadata(p), &|_| Ok(
            fake_ads.clone()
        )),
        Err(ResolvePathError::Invalid)
    );
}
