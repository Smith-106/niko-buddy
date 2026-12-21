// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-w3c3-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        let path = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon);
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

#[test]
fn resolve_project_storage_path_with_exists_covers_nested_and_dyn_errors() {
    // Plain path without legacy segments does not invoke exists_fn at all.
    let mut called = false;
    let plain = resolve_project_storage_path_with_exists("C:/proj/QM/ch1.md", &mut |_| {
        called = true;
        Ok(false)
    })
    .expect("plain path ok");
    assert_eq!(plain, "C:/proj/QM/ch1.md");
    assert!(!called);

    // Nested `.llm-wiki` segments rewrite all matching segments.
    let nested_meta = resolve_project_storage_path_with_exists(
        "C:/proj/.llm-wiki/a/.llm-wiki/s.json",
        &mut |_| Ok(false),
    )
    .expect("nested meta rewrite ok");
    assert_eq!(nested_meta, "C:/proj/.niko-buddy/a/.niko-buddy/s.json");

    // Nested `wiki` segments rewrite all matching segments when candidate exists.
    let nested_wiki =
        resolve_project_storage_path_with_exists("C:/proj/wiki/1/wiki/ch.md", &mut |p| {
            Ok(p.to_string_lossy().contains("/QM/"))
        })
        .expect("nested wiki rewrite ok");
    assert_eq!(nested_wiki, "C:/proj/QM/1/QM/ch.md");

    // Error on candidate check for `.llm-wiki` propagates cleanly.
    let err_meta = resolve_project_storage_path_with_exists("C:/proj/.llm-wiki/s.json", &mut |p| {
        if p.to_string_lossy().contains(".niko-buddy") {
            Err(std::io::Error::new(ErrorKind::PermissionDenied, "denied"))
        } else {
            Ok(true)
        }
    })
    .expect_err("candidate error must propagate");
    assert!(
        err_meta.contains("Failed to check path existence"),
        "{err_meta}"
    );

    // Error on legacy path check for `wiki` propagates cleanly.
    let err_wiki = resolve_project_storage_path_with_exists("C:/proj/wiki/ch.md", &mut |p| {
        if p.to_string_lossy().contains("/QM/") {
            Ok(false)
        } else {
            Err(std::io::Error::new(ErrorKind::PermissionDenied, "denied"))
        }
    })
    .expect_err("legacy error must propagate");
    assert!(
        err_wiki.contains("Failed to check path existence"),
        "{err_wiki}"
    );
}

#[tokio::test]
async fn read_file_exact_utf8_and_dialog_commands_fail_closed_when_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let tmp = TempDir::new("locked");
    let file = tmp.path().join("note.md");
    fs::write(&file, "secret").expect("write note");
    let path_str = file.to_string_lossy().into_owned();

    // exact_utf8 route hits resolve_and_guard_fs_path -> app_lock fail-closed on current thread.
    assert!(resolve_and_guard_fs_path(&path_str, crate::fs_scope::Access::Read).is_err());
    assert!(do_read_file(&path_str).is_err());

    // Tauri dialog wrappers fail closed at require_unlocked_async() without launching OS dialogs.
    let (app, _win) =
        crate::tauri_test_harness::build_mock_app(|b| b.plugin(tauri_plugin_dialog::init()));
    assert!(fs_pick_open(app.handle().clone(), None).await.is_err());
    assert!(fs_pick_save(app.handle().clone(), None).await.is_err());
    assert!(get_executable_dir().await.is_err());
    assert!(get_resource_dir().await.is_err());
}

#[test]
fn write_list_metadata_base64_and_cache_cover_remaining_edges() {
    let tmp = TempDir::new("edges");
    let root = tmp.path();

    // read_file_bytes_capped exact boundary.
    let bin = root.join("four.bin");
    fs::write(&bin, b"1234").expect("write bin");
    assert_eq!(read_file_bytes_capped(&bin, 4).unwrap(), b"1234");
    let over = read_file_bytes_capped(&bin, 3).expect_err("over cap must err");
    assert!(over.contains("too large for base64 read"), "{over}");

    // do_list_directory_with_depth handles missing, file, and clamped depths.
    let missing_dir = root.join("no-such-dir");
    assert!(do_list_directory_with_depth(&missing_dir.to_string_lossy(), Some(0)).is_err());
    assert!(do_list_directory_with_depth(&bin.to_string_lossy(), Some(1)).is_err());
    let sub = root.join("sub");
    fs::create_dir_all(&sub).expect("mkdir sub");
    fs::write(sub.join("item.md"), "ok").expect("write item");
    let depth_zero = do_list_directory_with_depth(&root.to_string_lossy(), Some(0))
        .expect("depth 0 clamped to 1");
    assert!(depth_zero.iter().any(|n| n.name == "sub"));
    assert!(depth_zero
        .iter()
        .find(|n| n.name == "sub")
        .is_some_and(|n| n.children.is_none()));
    let depth_high = do_list_directory_with_depth(&root.to_string_lossy(), Some(99))
        .expect("depth 99 clamped to 30");
    assert!(depth_high
        .iter()
        .find(|n| n.name == "sub")
        .is_some_and(|n| n.children.is_some()));

    // do_write_file_atomic rejects root path with no filename.
    let fs_root = if cfg!(windows) { "C:/" } else { "/" };
    assert!(do_write_file_atomic(fs_root, "x").is_err());

    // Metadata commands on missing paths return errors; path_is_directory returns Ok(false).
    let missing = root.join("missing.txt");
    let missing_str = missing.to_string_lossy().into_owned();
    assert!(do_get_file_modified_time(&missing_str).is_err());
    assert!(do_get_file_size(&missing_str).is_err());
    assert!(do_get_file_md5(&missing_str).is_err());
    assert!(!do_path_is_directory(&missing_str).unwrap());
    assert!(!do_path_is_directory(&bin.to_string_lossy()).unwrap());
    assert!(do_path_is_directory(&sub.to_string_lossy()).unwrap());

    // do_read_file_as_base64 covers mime detection branches.
    let cases = [
        ("a.png", "image/png"),
        ("a.jpg", "image/jpeg"),
        ("a.gif", "image/gif"),
        ("a.webp", "image/webp"),
        ("a.bmp", "image/bmp"),
        ("a.tif", "image/tiff"),
        ("a.svg", "image/svg+xml"),
        ("a.dat", "application/octet-stream"),
    ];
    for (name, expected_mime) in cases {
        let p = root.join(name);
        fs::write(&p, b"img").expect("write sample");
        let res = do_read_file_as_base64(&p.to_string_lossy()).expect("base64 ok");
        assert_eq!(res.mime_type, expected_mime, "file={name}");
        assert_eq!(res.base64, "aW1n");
    }

    // write_cache cleanly skips creating `.cache` when caller only has read access.
    let ro_dir = root.join("readonly-doc-dir");
    fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
    let ro_doc = ro_dir.join("book.txt");
    fs::write(&ro_doc, "body").expect("write ro_doc");
    crate::fs_scope::with_test_scope_override(true, None, || {
        write_cache(&ro_doc, "cached").expect("read-only cache skip ok");
    });
    assert!(!ro_dir.join(".cache").exists());
}

#[cfg(unix)]
#[test]
fn fs_unix_enotdir_eisdir_and_symlink_cache_errors() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("unix");
    let root = tmp.path();
    let blocker = root.join("blocker.txt");
    let dir = root.join("dir");
    fs::write(&blocker, "not-a-dir").expect("write blocker");
    fs::create_dir_all(&dir).expect("mkdir dir");

    let under_file = blocker.join("child");
    assert!(do_list_directory(&under_file.to_string_lossy()).is_err());
    assert!(do_path_is_directory(&under_file.to_string_lossy()).is_err());
    assert!(do_get_file_modified_time(&under_file.to_string_lossy()).is_err());
    assert!(do_get_file_md5(&dir.to_string_lossy()).is_err());

    // Symlink `.cache` directory must be rejected.
    let outside = root.join("outside");
    let doc_dir = root.join("doc_dir");
    fs::create_dir_all(&outside).expect("mkdir outside");
    fs::create_dir_all(&doc_dir).expect("mkdir doc_dir");
    let doc = doc_dir.join("a.md");
    fs::write(&doc, "hello").expect("write doc");
    symlink(&outside, doc_dir.join(".cache")).expect("symlink .cache");
    assert!(write_cache(&doc, "nope").is_err());
    assert!(read_cache(&doc).is_none());

    // Symlink cache file must be rejected by write_cache and skipped by read_cache.
    let doc_dir2 = root.join("doc_dir2");
    fs::create_dir_all(doc_dir2.join(".cache")).expect("mkdir .cache");
    let doc2 = doc_dir2.join("b.md");
    let victim = outside.join("victim.txt");
    fs::write(&doc2, "hello").expect("write doc2");
    fs::write(&victim, "keep").expect("write victim");
    symlink(&victim, cache_path_for(&doc2)).expect("symlink cache file");
    assert!(read_cache(&doc2).is_none());
    assert!(write_cache(&doc2, "overwrite").is_err());
    assert_eq!(fs::read_to_string(&victim).unwrap(), "keep");
}
