// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use std::os::unix::fs::symlink;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let raw = std::env::temp_dir().join(format!(
                "nb-gate-policy-w3c5-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&raw).expect("mkdir temp");
            let canon = std::fs::canonicalize(&raw).unwrap_or(raw);
            Self(crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon))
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
    fn w3c5_unix_enotdir_and_enametoolong_chain_paths() {
        let tmp = TempDirGuard::new("enotdir");
        let file = tmp.path().join("plain.txt");
        std::fs::write(&file, b"ok").expect("write plain");
        let under_file = file.join("child");

        // Hits `NotADirectory` under non-dir parent at L212 and L292.
        assert!(assert_no_symlink_chain(&under_file).is_ok());
        assert!(assert_no_symlink_in_ancestors(tmp.path(), &under_file).is_ok());

        // ENAMETOOLONG fails even as root.
        let too_long = tmp.path().join("a".repeat(300));
        assert!(assert_no_symlink_chain(&too_long).is_err());
    }

    #[test]
    fn w3c5_unix_scope_cached_and_uncached_symlink_and_dotdot_root_paths() {
        let tmp = TempDirGuard::new("scope");
        let sub_a = tmp.path().join("sub_a");
        let real_dir = tmp.path().join("real_dir");
        std::fs::create_dir_all(&sub_a).expect("mkdir sub_a");
        std::fs::create_dir_all(&real_dir).expect("mkdir real_dir");
        let real_file = real_dir.join("file.md");
        std::fs::write(&real_file, b"data").expect("write file.md");

        let sym_root = tmp.path().join("sym_root");
        symlink(&real_dir, &sym_root).expect("symlink root");
        let long_root = tmp.path().join("a".repeat(300));
        let dotdot_root = sub_a.join("..").join("real_dir");

        // 1) `sym_root` cache with `canon_resolved: false`:
        //    - target under `sym_root` hits L333;
        //    - target under `real_dir` hits L346-349.
        let cache_sym = ActiveRootCache {
            raw: Arc::new(sym_root.clone()),
            stripped_canon: Arc::new(sym_root.clone()),
            canon_resolved: false,
        };
        assert!(assert_no_symlink_or_reparse_in_scope_cached(
            &sym_root.join("child.md"),
            Some(&cache_sym)
        )
        .is_err());
        assert!(assert_no_symlink_or_reparse_in_scope_cached(
            &real_dir.join("future.md"),
            Some(&cache_sym)
        )
        .is_err());

        // 2) `long_root` hits L332 `?` (`ENAMETOOLONG`) and L402 `?`.
        let cache_long = ActiveRootCache {
            raw: Arc::new(long_root.clone()),
            stripped_canon: Arc::new(long_root.clone()),
            canon_resolved: false,
        };
        assert!(assert_no_symlink_or_reparse_in_scope_cached(
            &long_root.join("child.md"),
            Some(&cache_long)
        )
        .is_err());
        assert!(
            assert_no_symlink_or_reparse_in_scope(&long_root.join("child"), Some(&long_root))
                .is_err()
        );

        // 3) `dotdot_root` canonicalizes to `real_dir`, hitting L354 and L421.
        let cache_dotdot = ActiveRootCache {
            raw: Arc::new(dotdot_root.clone()),
            stripped_canon: Arc::new(dotdot_root.clone()),
            canon_resolved: false,
        };
        assert!(
            assert_no_symlink_or_reparse_in_scope_cached(&real_file, Some(&cache_dotdot)).is_ok()
        );
        assert!(assert_no_symlink_or_reparse_in_scope(&real_file, Some(&dotdot_root)).is_ok());

        // 4) Uncached `sym_root` with canonical target hits L416.
        assert!(assert_no_symlink_or_reparse_in_scope(&real_file, Some(&sym_root)).is_err());
    }
}
