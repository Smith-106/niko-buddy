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

#[test]
fn w3c4_zip_limits_office_errors_legacy_doc_and_epub_edges() {
    let tmp = TempDir::new("w3c4");
    let root = tmp.path();

    // 1. validate_zip_archive_limits_with_cap rejects header total_uncompressed > cap.
    let raw = make_stored_zip(&[("a.txt", b"hello world")]);
    let mut cur = Cursor::new(raw.as_slice());
    let mut arc = zip::ZipArchive::new(DynReadSeek(&mut cur)).expect("zip");
    let err_hdr = validate_zip_archive_limits_with_cap(&mut arc, "big.docx", "DOCX", 4)
        .expect_err("header uncompressed > cap must fail");
    assert!(err_hdr.contains("uncompressed size"), "{err_hdr}");

    // 2. validate_zip_archive_headers_only rejects unsafe path entry.
    let unsafe_zip = make_stored_zip(&[("../evil.xml", b"<x/>")]);
    let mut cur_u = Cursor::new(unsafe_zip.as_slice());
    let mut arc_u = zip::ZipArchive::new(DynReadSeek(&mut cur_u)).expect("zip");
    let err_unsafe = validate_zip_archive_headers_only(&mut arc_u, "evil.epub", "EPUB")
        .expect_err("traversal entry must fail");
    assert!(err_unsafe.contains("unsafe entry path"), "{err_unsafe}");

    // 3. extract_office_text error branches for missing, invalid xlsx/docx, missing xls, and odt.
    let missing = root.join("nope.docx");
    assert!(extract_office_text(&missing.to_string_lossy(), "docx").is_err());
    let not_zip = root.join("bad.xlsx");
    fs::write(&not_zip, b"not a zip").expect("write bad");
    assert!(extract_office_text(&not_zip.to_string_lossy(), "xlsx").is_err());
    assert!(extract_office_text(&not_zip.to_string_lossy(), "docx").is_err());
    assert!(extract_office_text(&root.join("missing.xls").to_string_lossy(), "xls").is_err());
    let odt = root.join("doc.odt");
    fs::write(
        &odt,
        make_stored_zip(&[(
            "content.xml",
            b"<office:body><text:p>Hi ODT</text:p></office:body>",
        )]),
    )
    .expect("write odt");
    assert!(extract_office_text(&odt.to_string_lossy(), "odt").is_ok());

    // 4. Legacy .doc plain text fallback, 0Table stream, garbage score, and clean helpers.
    assert!(extract_legacy_doc_text(&root.join("missing.doc").to_string_lossy()).is_err());
    let plain_doc = root.join("plain.doc");
    fs::write(&plain_doc, "第一章 测试正文".as_bytes()).expect("write plain doc");
    assert!(extract_legacy_doc_text(&plain_doc.to_string_lossy())
        .expect("plain fallback ok")
        .contains("第一章"));

    let table_doc = root.join("table.doc");
    {
        let file = fs::File::create(&table_doc).expect("create doc");
        let mut comp = cfb::CompoundFile::create(file).expect("create cfb");
        let mut stream = comp.create_stream("0Table").expect("create 0Table");
        stream
            .write_all(b"Chapter one table text")
            .expect("write stream");
    }
    assert!(extract_legacy_doc_text(&table_doc.to_string_lossy()).is_ok());

    assert_eq!(legacy_doc_text_score(""), 0);
    assert_eq!(clean_legacy_doc_text("a\rb\x07c\td"), "a\nb c d");
    assert!(extract_legacy_doc_text_from_bytes(&[0x00, 0x01, 0x02]).is_err());

    // 5. render_spreadsheet_sheets empty list, single sheet, and empty rows.
    assert_eq!(
        render_spreadsheet_sheets("empty.xlsx", &[], &mut |_| Ok(vec![])).expect("empty ok"),
        "[Could not extract data from spreadsheet]"
    );
    let single = render_spreadsheet_sheets("single.xlsx", &["Only".to_string()], &mut |_| {
        Ok(vec![vec!["A".to_string()]])
    })
    .expect("single ok");
    assert!(!single.contains("## Only"), "{single}");
    assert!(single.contains("| A |"), "{single}");

    assert_eq!(
        render_spreadsheet_sheets("blank.xlsx", &["Blank".to_string()], &mut |_| Ok(vec![]),)
            .expect("blank ok"),
        "[Could not extract data from spreadsheet]"
    );

    // 6. extract_epub_text missing container, missing full-path, missing OPF, empty spine, empty text.
    let epub_no_container = root.join("no_container.epub");
    fs::write(&epub_no_container, make_stored_zip(&[("a.txt", b"x")])).expect("write epub");
    assert!(extract_epub_text(&epub_no_container.to_string_lossy())
        .expect_err("missing container")
        .contains("missing META-INF/container.xml"));

    let epub_no_fullpath = root.join("no_fullpath.epub");
    fs::write(
        &epub_no_fullpath,
        make_stored_zip(&[("META-INF/container.xml", b"<container/>")]),
    )
    .expect("write epub");
    assert!(extract_epub_text(&epub_no_fullpath.to_string_lossy())
        .expect_err("missing full-path")
        .contains("no rootfile full-path"));

    let epub_no_opf = root.join("no_opf.epub");
    fs::write(
        &epub_no_opf,
        make_stored_zip(&[(
            "META-INF/container.xml",
            br#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
        )]),
    )
    .expect("write epub");
    assert!(extract_epub_text(&epub_no_opf.to_string_lossy())
        .expect_err("missing opf")
        .contains("not found"));

    let epub_empty_spine = root.join("empty_spine.epub");
    fs::write(
        &epub_empty_spine,
        make_stored_zip(&[
            (
                "META-INF/container.xml",
                br#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
            ),
            ("OEBPS/content.opf", b"<package><manifest/><spine/></package>"),
            ("OEBPS/ch1.xhtml", b"<html><body><p>Fallback</p></body></html>"),
        ]),
    )
    .expect("write epub");
    assert!(extract_epub_text(&epub_empty_spine.to_string_lossy())
        .expect("empty spine fallback ok")
        .contains("Fallback"));

    let epub_blank = root.join("blank.epub");
    fs::write(
        &epub_blank,
        make_stored_zip(&[
            (
                "META-INF/container.xml",
                br#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
            ),
            ("OEBPS/content.opf", b"<package><manifest/><spine/></package>"),
        ]),
    )
    .expect("write epub");
    assert_eq!(
        extract_epub_text(&epub_blank.to_string_lossy()).expect("blank epub ok"),
        "[Could not extract text from EPUB]"
    );
}
