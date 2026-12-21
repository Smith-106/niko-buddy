// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::Write;

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-fs-archive-w3c7-{tag}-{}-{}",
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
fn w3c7_read_zip_file_with_budget_reports_corrupt_local_header() {
    let tmp = TempDirGuard::new("corrupt-lfh");
    let zp = tmp.0.join("corrupt.zip");
    {
        let f = fs::File::create(&zp).expect("create zip");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("a.txt", opts).expect("start file");
        w.write_all(b"hello").expect("write entry");
        w.finish().expect("finish zip");
    }

    let mut bytes = fs::read(&zp).expect("read zip bytes");
    assert_eq!(&bytes[..4], b"PK\x03\x04");
    bytes[..4].copy_from_slice(&[0, 0, 0, 0]);
    fs::write(&zp, &bytes).expect("write corrupt zip");

    let mut archive = zip::ZipArchive::new(fs::File::open(&zp).expect("open zip"))
        .expect("central directory remains intact");
    let mut total = 0u64;
    let err = read_zip_file_with_budget(&mut archive, "a.txt", 1024, &mut total, 1024)
        .expect_err("corrupt local header must return open error");
    assert!(err.contains("Failed to open zip entry"), "{err}");
}

#[test]
fn w3c7_docx_flush_table_empty_rows_and_bare_heading_style() {
    let mut state = DocxMarkdownState::new();
    state.table_rows.push(vec![]);
    state.flush_table();
    assert!(state.table_rows.is_empty());
    assert!(state.result.is_empty());

    let mut i = 0usize;
    handle_docx_tag(
        &mut state,
        "w:pStyle",
        "w:pStyle w:val=Heading",
        false,
        &[],
        &mut i,
    );
    assert!(state.is_heading);
    assert_eq!(state.heading_level, 1);
}
