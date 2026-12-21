// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use std::os::unix::fs::symlink;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nb-file-sync-watch-w3c7-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).expect("mkdir temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn w3c7_unix_supplemental_watch_dirs_skips_dangling_symlink() {
        let tmp = TempDirGuard::new("dangling");
        let dangling_target = tmp.0.join("does-not-exist");
        symlink(&dangling_target, tmp.0.join("QM")).expect("symlink dangling QM");
        assert!(supplemental_watch_dirs(&tmp.0).is_empty());
    }
}
