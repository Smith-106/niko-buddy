// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::Write;
use std::path::PathBuf;

const NO_APP: Option<&AppHandle<tauri::test::MockRuntime>> = None;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-extimg-w3c5-{tag}-{}-{}",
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

fn corrupt_lfh_magic_for_entry(raw: &mut [u8], entry_name: &str) -> bool {
    let name_bytes = entry_name.as_bytes();
    let limit = raw.len().saturating_sub(30 + name_bytes.len());
    for i in 0..=limit {
        if raw[i..i + 4] == [0x50, 0x4b, 0x03, 0x04]
            && raw[i + 30..i + 30 + name_bytes.len()] == *name_bytes
        {
            raw[i..i + 4].copy_from_slice(&[0x00, 0x00, 0x00, 0x00]);
            return true;
        }
    }
    false
}

#[test]
fn w3c5_office_corrupt_lfh_skips_rels_and_media_entries() {
    let tmp = TempDirGuard::new("lfh");
    let rels_name = "ppt/slides/_rels/slide1.xml.rels";
    let media_name = "ppt/media/image1.png";

    let mut raw_zip = Vec::new();
    {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut raw_zip));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        w.start_file("ppt/presentation.xml", opts)
            .expect("start pres");
        w.write_all(b"<p:presentation/>").expect("write pres");
        w.start_file(rels_name, opts).expect("start rels");
        w.write_all(b"<Relationships/>").expect("write rels");
        w.start_file(media_name, opts).expect("start media");
        w.write_all(b"fake-png-bytes").expect("write media");
        w.finish().expect("finish zip");
    }
    assert!(
        corrupt_lfh_magic_for_entry(&mut raw_zip, rels_name),
        "rels LFH should be patched"
    );
    assert!(
        corrupt_lfh_magic_for_entry(&mut raw_zip, media_name),
        "media LFH should be patched"
    );

    let pptx_path = tmp.path.join("corrupt-lfh.pptx");
    std::fs::write(&pptx_path, &raw_zip).expect("write pptx");

    let out_dir = tmp.path.join("out");
    let saved = extract_and_save_office_images(
        NO_APP,
        &pptx_path.to_string_lossy(),
        &out_dir,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect("corrupt LFH entries are skipped cleanly");
    assert!(saved.is_empty(), "expected no saved images: {saved:?}");
}

#[test]
fn w3c5_save_one_image_enforces_scope_and_rejects_child_under_file() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("save-err");
    let out_dir = tmp.path.join("out");

    // Cross-platform scope denial.
    crate::fs_scope::with_test_scope_override(true, None, || {
        let err = save_one_image(b"png", &out_dir, &tmp.path, "img-1.png")
            .expect_err("strict scope must deny save_one_image");
        assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
    });
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    // Non-directory parent triggers ENOTDIR (L483 on Unix) or create_dir_all error cross-platform.
    let blocker = tmp.path.join("blocker.txt");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let child_dir = blocker.join("sub");
    let err_parent = save_one_image(b"png", &child_dir, &tmp.path, "img-1.png")
        .expect_err("dest_dir under regular file must fail");
    assert!(
        err_parent.contains("inspect")
            || err_parent.contains("create_dir_all")
            || err_parent.contains("Not a directory")
            || err_parent.contains("not a directory")
            || err_parent.contains("failed to inspect")
            || err_parent.contains("FS_SCOPE_DENIED"),
        "unexpected err: {err_parent}"
    );

    let err_file_dest = save_one_image(b"png", &blocker, &tmp.path, "img-1.png")
        .expect_err("regular file dest_dir must fail");
    assert!(err_file_dest.contains("non-directory"), "{err_file_dest}");
}
