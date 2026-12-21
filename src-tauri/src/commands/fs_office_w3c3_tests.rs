// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::{Cursor, Write};
use std::path::PathBuf;
use zip::write::SimpleFileOptions;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-office-w3c3-{prefix}-{}-{}",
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

use std::path::Path;

fn make_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut raw = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(Cursor::new(&mut raw));
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, data) in entries {
            writer.start_file(*name, opts).expect("start entry");
            writer.write_all(data).expect("write entry");
        }
        writer.finish().expect("finish zip");
    }
    raw
}

fn corrupt_entry_crc(raw: &mut [u8], entry_name: &str) {
    let name_bytes = entry_name.as_bytes();
    for i in 0..raw.len().saturating_sub(30 + name_bytes.len()) {
        if raw[i..i + 4] == [0x50, 0x4b, 0x03, 0x04]
            && raw[i + 30..i + 30 + name_bytes.len()] == *name_bytes
        {
            raw[i + 14] ^= 0xff;
        }
    }
    for i in 0..raw.len().saturating_sub(46 + name_bytes.len()) {
        if raw[i..i + 4] == [0x50, 0x4b, 0x01, 0x02]
            && raw[i + 46..i + 46 + name_bytes.len()] == *name_bytes
        {
            raw[i + 16] ^= 0xff;
        }
    }
}

#[test]
fn is_safe_zip_entry_name_covers_all_rejection_and_accept_cases() {
    for bad in [
        "",
        "bad\0name.xml",
        "/abs/path.xml",
        "../escape.xml",
        "sub/../../escape.xml",
        r"sub\..\escape.xml",
        "C:evil.xml",
        "D:/evil.xml",
    ] {
        assert!(!is_safe_zip_entry_name(bad), "expected unsafe: {bad:?}");
    }
    for good in [
        "META-INF/container.xml",
        "OEBPS/ch1.xhtml",
        "word/document.xml",
        "sub/chapter..1.xhtml",
    ] {
        assert!(is_safe_zip_entry_name(good), "expected safe: {good:?}");
    }
}

#[test]
fn validate_zip_dyn_read_seek_handles_empty_archive_and_dirs() {
    let raw = make_stored_zip(&[]);
    let mut cur1 = Cursor::new(raw.as_slice());
    let mut arc1 = zip::ZipArchive::new(DynReadSeek(&mut cur1)).expect("zip");
    validate_zip_archive_limits_with_cap(&mut arc1, "empty.docx", "DOCX", 1024)
        .expect("empty archive valid");

    let mut cur2 = Cursor::new(raw.as_slice());
    let mut arc2 = zip::ZipArchive::new(DynReadSeek(&mut cur2)).expect("zip");
    validate_zip_archive_headers_only(&mut arc2, "empty.epub", "EPUB")
        .expect("empty archive headers valid");
}

#[test]
fn extract_office_text_handles_missing_pptx_and_unsupported_zip_ext() {
    let tmp = TempDir::new("office-ext");
    let missing_pptx = tmp.path().join("missing.pptx");
    let err = extract_office_text(&missing_pptx.to_string_lossy(), "pptx")
        .expect_err("missing pptx must err");
    assert!(!err.is_empty(), "{err}");

    let zip_path = tmp.path().join("data.xyz");
    fs::write(&zip_path, make_stored_zip(&[("a.txt", b"hi")])).expect("write zip");
    let out = extract_office_text(&zip_path.to_string_lossy(), "xyz").expect("unsupported ok");
    assert_eq!(out, "[Unsupported format]");
}

#[test]
fn extract_epub_text_propagates_corrupted_container_and_opf_errors() {
    let tmp = TempDir::new("epub-corrupt");
    let container_xml = br#"<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#;
    let opf_xml = br#"<?xml version="1.0"?><package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>"#;

    // Corrupted container.xml CRC fails at read_zip_file_with_budget.
    let mut bad_container = make_stored_zip(&[
        ("META-INF/container.xml", container_xml),
        ("OEBPS/content.opf", opf_xml),
    ]);
    corrupt_entry_crc(&mut bad_container, "META-INF/container.xml");
    let bad_container_path = tmp.path().join("bad_container.epub");
    fs::write(&bad_container_path, &bad_container).expect("write bad_container");
    assert!(extract_epub_text(&bad_container_path.to_string_lossy()).is_err());

    // Corrupted OPF CRC fails at second read_zip_file_with_budget.
    let mut bad_opf = make_stored_zip(&[
        ("META-INF/container.xml", container_xml),
        ("OEBPS/content.opf", opf_xml),
    ]);
    corrupt_entry_crc(&mut bad_opf, "OEBPS/content.opf");
    let bad_opf_path = tmp.path().join("bad_opf.epub");
    fs::write(&bad_opf_path, &bad_opf).expect("write bad_opf");
    assert!(extract_epub_text(&bad_opf_path.to_string_lossy()).is_err());
}

#[test]
fn legacy_doc_cfb_stream_and_empty_error_branches() {
    let tmp = TempDir::new("legacy-doc");
    let cfb_doc = tmp.path().join("novel.doc");
    {
        let file = fs::File::create(&cfb_doc).expect("create doc");
        let mut comp = cfb::CompoundFile::create(file).expect("create cfb");
        let mut stream = comp
            .create_stream("WordDocument")
            .expect("create WordDocument");
        let text = "第一章 启程";
        let utf16_bytes: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        stream.write_all(&utf16_bytes).expect("write stream");
    }
    let extracted = extract_legacy_doc_text(&cfb_doc.to_string_lossy()).expect("extract cfb doc");
    assert!(extracted.contains("第一章"), "{extracted}");

    let empty_doc = tmp.path().join("empty.doc");
    fs::write(&empty_doc, b"").expect("write empty");
    assert!(extract_legacy_doc_text(&empty_doc.to_string_lossy()).is_err());
}

#[test]
fn render_spreadsheet_sheets_dyn_reports_multiple_failures_and_escapes_pipes() {
    let names = vec!["FailA".to_string(), "Data".to_string(), "FailB".to_string()];
    let mut seen = Vec::new();
    let out = render_spreadsheet_sheets("report.xlsx", &names, &mut |name| {
        seen.push(name.to_string());
        match name {
            "FailA" => Err("err-a".to_string()),
            "FailB" => Err("err-b".to_string()),
            _ => Ok(vec![vec!["Col|1".to_string(), "Col2".to_string()]]),
        }
    })
    .expect("partial spreadsheet ok");
    assert_eq!(seen, names);
    assert!(out.contains("## Data"), "{out}");
    assert!(out.contains("Col\\|1"), "{out}");
    assert!(
        out.contains("skipped 2 corrupted/unreadable worksheet(s)"),
        "{out}"
    );
    assert!(out.contains("FailA: err-a"), "{out}");
    assert!(out.contains("FailB: err-b"), "{out}");
}
