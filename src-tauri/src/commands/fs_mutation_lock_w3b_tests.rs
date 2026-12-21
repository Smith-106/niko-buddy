// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3b2c-fslock-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3b2c_canonicalize_lock_key_handles_empty_relative_and_dangling_link() {
    // Empty path has no file_name() -> returns stripped immediately (line 53)
    assert_eq!(canonicalize_lock_key_path(Path::new("")), PathBuf::from(""));

    // Relative non-existent single segment has empty parent -> breaks at "." (lines 57-58)
    let rel = format!("no_such_rel_{}.md", uuid::Uuid::new_v4().simple());
    let resolved_rel = canonicalize_lock_key_path(Path::new(&rel));
    assert!(resolved_rel.ends_with(&rel));

    // Dangling symlink/junction: symlink_metadata succeeds, canonicalize fails (line 66)
    let tmp = TempDirGuard::new("dangling");
    let target = tmp.path.join("gone_target");
    std::fs::create_dir_all(&target).unwrap();
    let link = tmp.path.join("dangling_link");
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&target, &link).is_ok();
    if linked {
        std::fs::remove_dir_all(&target).unwrap();
        let fallback = canonicalize_lock_key_path(&link);
        assert_eq!(fallback, link);
        #[cfg(windows)]
        let _ = std::fs::remove_dir(&link);
        #[cfg(not(windows))]
        let _ = std::fs::remove_file(&link);
    }
}

#[test]
fn w3b2c_lock_file_mutation_path_and_paths_dedup() {
    let tmp = TempDirGuard::new("guards");
    let a = tmp.path.join("a.md");
    let b = tmp.path.join("b.md");

    let g_global = lock_file_mutations().expect("global lock");
    drop(g_global);

    let g_single = lock_file_mutation_path(&a).expect("single path lock");
    drop(g_single);

    let g_empty = lock_file_mutation_paths(&[]).expect("empty batch lock");
    drop(g_empty);

    let g_multi = lock_file_mutation_paths(&[a.clone(), b, a]).expect("multi dedup lock");
    drop(g_multi);
}
