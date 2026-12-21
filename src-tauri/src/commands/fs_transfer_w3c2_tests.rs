// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-transfer-w3c2-{prefix}-{}-{}",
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
fn copy_file_and_exclusive_staged_cover_dir_source_symlink_and_fallback() {
    let tmp = TempDir::new("copy-file");
    let root = tmp.path();
    let src_dir = root.join("src_dir");
    let src_file = root.join("src.md");
    let dest_new = root.join("dest_new.md");
    let dest_ex = root.join("dest_ex.md");
    fs::create_dir_all(&src_dir).expect("mkdir src_dir");
    fs::write(&src_file, "hello").expect("write src");

    // Directory as copy source returns explicit error (Unix opens dir then rejects via is_dir()).
    let err_dir_src = do_copy_file(
        &src_dir.to_string_lossy(),
        &dest_new.to_string_lossy(),
        false,
    )
    .unwrap_err();
    assert!(!err_dir_src.is_empty(), "{err_dir_src}");

    // Non-exclusive copy and exclusive copy (new + already existing regular file + dir dest).
    do_copy_file(
        &src_file.to_string_lossy(),
        &dest_new.to_string_lossy(),
        false,
    )
    .expect("non-exclusive copy ok");
    assert_eq!(fs::read_to_string(&dest_new).unwrap(), "hello");

    do_copy_file(
        &src_file.to_string_lossy(),
        &dest_ex.to_string_lossy(),
        true,
    )
    .expect("exclusive copy ok");
    assert_eq!(fs::read_to_string(&dest_ex).unwrap(), "hello");

    // Existing regular file short-circuits Ok(()).
    fs::write(&dest_ex, "original").expect("overwrite dest_ex");
    do_copy_file(
        &src_file.to_string_lossy(),
        &dest_ex.to_string_lossy(),
        true,
    )
    .expect("exclusive copy preserves existing");
    assert_eq!(fs::read_to_string(&dest_ex).unwrap(), "original");

    // Existing directory as exclusive dest fails.
    assert!(do_copy_file(
        &src_file.to_string_lossy(),
        &src_dir.to_string_lossy(),
        true
    )
    .is_err());

    // commit_exclusive_staged fallback when hard_link returns Unsupported.
    let fb_dest = root.join("fb.md");
    let mut staged = StagedBytes::prepare_from_reader(&fb_dest, std::io::Cursor::new(b"fb"), None)
        .expect("stage fb");
    commit_exclusive_staged(&mut staged, &fb_dest, |_from, _to| {
        Err(std::io::Error::from(ErrorKind::Unsupported))
    })
    .expect("fallback rename ok");
    assert_eq!(fs::read_to_string(&fb_dest).unwrap(), "fb");

    // commit_exclusive_staged AlreadyExists on regular file is Ok, on directory is Err.
    let mut staged2 =
        StagedBytes::prepare_from_reader(&fb_dest, std::io::Cursor::new(b"fb2"), None)
            .expect("stage fb2");
    commit_exclusive_staged(&mut staged2, &fb_dest, |_from, _to| {
        Err(std::io::Error::from(ErrorKind::AlreadyExists))
    })
    .expect("already exists regular file ok");

    let mut staged3 =
        StagedBytes::prepare_from_reader(&src_dir.join("x"), std::io::Cursor::new(b"x"), None)
            .expect("stage3");
    assert!(
        commit_exclusive_staged(&mut staged3, &src_dir, |_from, _to| {
            Err(std::io::Error::from(ErrorKind::AlreadyExists))
        })
        .is_err()
    );

    // commit_exclusive_staged Unsupported with non-NotFound inspect error on Unix.
    #[cfg(unix)]
    {
        let under_file = fb_dest.join("child.md");
        let mut staged4 =
            StagedBytes::prepare_from_reader(&fb_dest, std::io::Cursor::new(b"x"), None)
                .expect("stage4");
        assert!(
            commit_exclusive_staged(&mut staged4, &under_file, |_from, _to| {
                Err(std::io::Error::from(ErrorKind::Unsupported))
            })
            .is_err()
        );
        assert!(do_copy_file(
            &src_file.to_string_lossy(),
            &under_file.to_string_lossy(),
            true
        )
        .is_err());
        assert!(resolve_copy_dest_path(&under_file).is_err());
        assert!(check_target_not_symlink_or_reparse(&under_file, "inspect").is_err());
        assert!(verify_rollback_target_removed(&under_file).is_err());
    }
}

#[test]
fn copy_directory_handles_nested_overwrite_symlinks_and_self_copy() {
    let tmp = TempDir::new("copy-dir");
    let root = tmp.path();
    let src = root.join("src");
    let sub = src.join("sub");
    let dest = root.join("dest");
    let outside = root.join("outside");
    for d in [&sub, &outside] {
        fs::create_dir_all(d).expect("mkdir");
    }
    fs::write(src.join("a.md"), "alpha").expect("write a");
    fs::write(src.join(".hidden"), "skip").expect("write hidden");
    fs::write(sub.join("b.md"), "beta").expect("write b");

    let link_in_src = src.join("linked_sub");
    let _ = create_symlink_dir(&link_in_src, &outside);

    // Pre-create an existing file in dest to exercise overwrite path.
    fs::create_dir_all(&dest).expect("mkdir dest");
    fs::write(dest.join("a.md"), "old-alpha").expect("write old a");

    let copied = do_copy_directory(&src.to_string_lossy(), &dest.to_string_lossy())
        .expect("copy_directory ok");
    assert_eq!(copied.len(), 2, "copied={copied:?}");
    assert_eq!(fs::read_to_string(dest.join("a.md")).unwrap(), "alpha");
    assert_eq!(
        fs::read_to_string(dest.join("sub").join("b.md")).unwrap(),
        "beta"
    );
    assert!(!dest.join(".hidden").exists());
    assert!(!dest.join("linked_sub").exists());

    // Self-copy rejected.
    assert!(do_copy_directory(
        &src.to_string_lossy(),
        &src.join("nested_dest").to_string_lossy()
    )
    .is_err());

    // Symlink source rejected.
    let link_src = root.join("link_src");
    if create_symlink_dir(&link_src, &src) {
        assert!(do_copy_directory(
            &link_src.to_string_lossy(),
            &root.join("dest2").to_string_lossy()
        )
        .is_err());
        assert!(resolve_copy_dest_path(&link_src).is_err());
    }
}

#[test]
fn delete_and_verify_rollback_cover_file_dir_missing_and_symlink() {
    let tmp = TempDir::new("delete");
    let root = tmp.path();
    let file = root.join("gone.md");
    let dir = root.join("gone_dir");
    let missing = root.join("missing.md");
    fs::write(&file, "bye").expect("write file");
    fs::create_dir_all(dir.join("inner")).expect("mkdir inner");
    fs::write(dir.join("inner").join("x.md"), "x").expect("write x");

    // Existing file fails verify_rollback_target_removed; missing file succeeds.
    assert!(verify_rollback_target_removed(&file).is_err());
    assert!(verify_rollback_target_removed(&missing).is_ok());

    // Delete file, directory, and missing file.
    delete_path_locked_with_retries(&file, "gone.md").expect("delete file ok");
    assert!(!file.exists());
    delete_path_locked_with_retries(&dir, "gone_dir").expect("delete dir ok");
    assert!(!dir.exists());
    assert!(delete_path_locked_with_retries(&missing, "missing.md").is_err());

    // Symlink target refused.
    let target = root.join("target_dir");
    let link = root.join("link_dir");
    fs::create_dir_all(&target).expect("mkdir target");
    if create_symlink_dir(&link, &target) {
        assert!(delete_path_locked_with_retries(&link, "link_dir").is_err());
    }
}
