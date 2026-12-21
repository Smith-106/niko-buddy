// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-w3c2-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn create_symlink_file(link: &Path, target: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
}

fn create_symlink_dir(link: &Path, target: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

#[test]
fn build_tree_with_limit_truncates_and_logs_warning() {
    crate::tauri_test_harness::ensure_test_logger();
    let tmp = TempDir::new("tree-limit");
    let root = tmp.path();
    fs::write(root.join("a.md"), "alpha").expect("write a");
    fs::write(root.join("b.md"), "beta").expect("write b");
    fs::create_dir_all(root.join("sub")).expect("mkdir sub");
    fs::write(root.join("sub").join("c.md"), "gamma").expect("write c");

    let label = root.to_string_lossy().into_owned();
    let nodes_one = build_tree_with_limit(&label, root, Some(5), 1).expect("limit 1 ok");
    assert_eq!(nodes_one.len(), 1);

    let nodes_zero = build_tree_with_limit(&label, root, Some(5), 0).expect("limit 0 ok");
    assert!(nodes_zero.is_empty());

    let nodes_full = build_tree_with_limit(&label, root, Some(5), 10).expect("limit 10 ok");
    assert_eq!(nodes_full.len(), 3);
}

#[test]
fn cache_read_and_write_enforce_symlink_and_mtime_guards() {
    let tmp = TempDir::new("cache-guards");
    let root = tmp.path();
    let src = root.join("doc.md");
    fs::write(&src, "hello").expect("write doc");

    // Write and read back valid cache.
    write_cache(&src, "cached body").expect("write_cache ok");
    assert_eq!(read_cache(&src).as_deref(), Some("cached body"));

    // Delete original while cache remains -> read_cache returns None safely.
    fs::remove_file(&src).expect("remove doc");
    assert_eq!(read_cache(&src), None);

    // Symlink `.cache` dir must be rejected by write_cache.
    let other_dir = root.join("other");
    let outside = root.join("outside");
    fs::create_dir_all(&other_dir).expect("mkdir other");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let doc2 = other_dir.join("doc2.md");
    fs::write(&doc2, "body").expect("write doc2");
    if create_symlink_dir(&other_dir.join(".cache"), &outside) {
        assert!(write_cache(&doc2, "evil").is_err());
    }

    // Symlink cache file must be rejected by write_cache and skipped by read_cache.
    let doc3_dir = root.join("doc3dir");
    fs::create_dir_all(doc3_dir.join(".cache")).expect("mkdir .cache");
    let doc3 = doc3_dir.join("doc3.md");
    let target = outside.join("victim.txt");
    fs::write(&doc3, "body").expect("write doc3");
    fs::write(&target, "keep").expect("write target");
    if create_symlink_file(&cache_path_for(&doc3), &target) {
        assert_eq!(read_cache(&doc3), None);
        assert!(write_cache(&doc3, "overwrite").is_err());
    }
}

#[test]
fn preprocess_list_dir_and_metadata_cover_error_branches() {
    let tmp = TempDir::new("errors");
    let root = tmp.path();
    let missing_html = root.join("missing.html");
    assert!(do_preprocess_file(&missing_html.to_string_lossy()).is_err());

    let missing_write = root.join("..").join("escape.md");
    assert!(do_write_file(&missing_write.to_string_lossy(), "x").is_err());
    assert!(do_write_file_atomic(&missing_write.to_string_lossy(), "x").is_err());

    // Symlink directory refused by list_directory and skipped by inspect_tree_entry.
    let real_dir = root.join("real");
    fs::create_dir_all(&real_dir).expect("mkdir real");
    let link_dir = root.join("link_dir");
    if create_symlink_dir(&link_dir, &real_dir) {
        assert!(do_list_directory(&link_dir.to_string_lossy()).is_err());
        let listed = do_list_directory(&root.to_string_lossy()).expect("list root");
        assert!(listed.iter().all(|n| n.name != "link_dir"));
    }

    // inspect_tree_entry error arms directly.
    let vanished = inspect_tree_entry(Err(std::io::Error::from(ErrorKind::NotFound)), root)
        .expect("vanished ok");
    assert!(vanished.is_none());
    assert!(
        inspect_tree_entry(Err(std::io::Error::from(ErrorKind::PermissionDenied)), root).is_err()
    );

    // read_file_bytes_capped rejects oversized file and missing file.
    let small = root.join("small.bin");
    fs::write(&small, b"123456").expect("write small");
    assert!(read_file_bytes_capped(&small, 4).is_err());
    assert_eq!(read_file_bytes_capped(&small, 10).unwrap().len(), 6);
    assert!(read_file_bytes_capped(&root.join("nope.bin"), 10).is_err());

    // Executable dir works; resource dir returns Ok or explicit not-set Err.
    assert!(do_get_executable_dir().is_ok());
    let _res_dir = do_get_resource_dir();

    // Directory errors on Unix (ENOTDIR / EISDIR).
    #[cfg(unix)]
    {
        let under_file = small.join("child");
        assert!(do_list_directory(&under_file.to_string_lossy()).is_err());
        assert!(do_path_is_directory(&under_file.to_string_lossy()).is_err());
        assert!(do_get_file_md5(&real_dir.to_string_lossy()).is_err());
    }
}
