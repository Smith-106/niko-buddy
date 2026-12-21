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
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-office-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c5_legacy_doc_cfb_stream_exceeds_limit_and_unsupported_zip_method() {
    let tmp = TempDir::new("limits");

    // L233: CFB stream payload exceeding max_input returns explicit rejection error.
    let doc_path = tmp.path.join("oversized.doc");
    {
        let file = fs::File::create(&doc_path).expect("create doc");
        let mut comp = cfb::CompoundFile::create(file).expect("create cfb");
        let mut stream = comp
            .create_stream("WordDocument")
            .expect("create WordDocument");
        stream.write_all(&[b'A'; 64]).expect("write stream");
    }
    let err = read_legacy_doc_payload_with_limit(&doc_path.to_string_lossy(), 16)
        .expect_err("CFB stream > limit must fail");
    assert!(err.contains("stream payload exceeds limit"), "{err}");

    // L96: Corrupt Local File Header magic so ZipArchive::new parses CDH while by_index fails immediately.
    let mut raw = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(Cursor::new(&mut raw));
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("a.txt", opts).expect("start entry");
        writer.write_all(b"hello").expect("write entry");
        writer.finish().expect("finish zip");
    }
    if let Some(lfh) = raw.windows(4).position(|w| w == [0x50, 0x4b, 0x03, 0x04]) {
        raw[lfh..lfh + 4].copy_from_slice(&[0x00, 0x00, 0x00, 0x00]);
    }
    let mut cur = Cursor::new(raw.as_slice());
    let mut arc = zip::ZipArchive::new(DynReadSeek(&mut cur)).expect("zip header parses");
    let err_zip = validate_zip_archive_limits_with_cap(&mut arc, "bad.docx", "DOCX", 1024)
        .expect_err("corrupt local header must fail by_index");
    assert!(
        err_zip.contains("Failed to decompress") || err_zip.contains("Failed to inspect"),
        "{err_zip}"
    );
}

#[cfg(unix)]
struct ModeGuard {
    path: PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_office_unreadable_and_directory_targets_fail_cleanly() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("unix");

    // 1. Directory passed as pptx/epub/doc fails cleanly (EISDIR / read error).
    let dir_target = tmp.path.join("is_a_dir.pptx");
    fs::create_dir_all(&dir_target).expect("mkdir dir_target");
    assert!(extract_office_text(&dir_target.to_string_lossy(), "pptx").is_err());
    assert!(extract_epub_text(&dir_target.to_string_lossy()).is_err());
    assert!(extract_legacy_doc_text(&dir_target.to_string_lossy()).is_err());

    // 2. Unreadable chmod 000 files hit L195 / L214 / L499 (skip if running as root).
    let secret = tmp.path.join("secret.pptx");
    fs::write(&secret, b"PK\x03\x04").expect("write secret");
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = ModeGuard {
        path: secret.clone(),
        mode: 0o644,
    };
    if fs::File::open(&secret).is_ok() {
        return;
    }
    let secret_str = secret.to_string_lossy();
    let e_pptx = extract_office_text(&secret_str, "pptx").expect_err("unreadable pptx must err");
    assert!(
        e_pptx.contains("Failed to open") || e_pptx.contains("Permission denied"),
        "{e_pptx}"
    );
    let e_epub = extract_epub_text(&secret_str).expect_err("unreadable epub must err");
    assert!(
        e_epub.contains("Failed to open") || e_epub.contains("Permission denied"),
        "{e_epub}"
    );
    let e_doc = extract_legacy_doc_text(&secret_str).expect_err("unreadable doc must err");
    assert!(
        e_doc.contains("Failed to read") || e_doc.contains("Permission denied"),
        "{e_doc}"
    );
}

fn build_raw_single_entry_zip_with_flags(name: &[u8], flags: u16) -> Vec<u8> {
    let mut out = Vec::<u8>::new();
    out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
    out.extend_from_slice(&20u16.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&[0u8; 18]);
    out.extend_from_slice(&(name.len() as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(name);

    let cd_offset = out.len() as u32;
    let mut cd = Vec::<u8>::new();
    cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
    cd.extend_from_slice(&20u16.to_le_bytes());
    cd.extend_from_slice(&20u16.to_le_bytes());
    cd.extend_from_slice(&flags.to_le_bytes());
    cd.extend_from_slice(&[0u8; 18]);
    cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
    cd.extend_from_slice(&[0u8; 16]);
    cd.extend_from_slice(name);
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);

    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&[0u8; 4]);
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

#[test]
fn w3c6_zip_invalid_utf8_entry_name_and_truncated_cfb_stream() {
    let tmp = TempDir::new("w3c6-edges");

    // L153: validate_zip_archive_headers_only rejects invalid UTF-8 entry name (GP flag 0x0800)
    let raw = build_raw_single_entry_zip_with_flags(b"\xff\xfe.xml", 0x0800);
    let mut cur = Cursor::new(raw.as_slice());
    if let Ok(mut arc) = zip::ZipArchive::new(DynReadSeek(&mut cur)) {
        if arc.by_index_raw(0).is_ok_and(|e| e.name().is_err()) {
            let err = validate_zip_archive_headers_only(&mut arc, "bad.pptx", "Office archive")
                .expect_err("invalid UTF-8 zip entry name must fail");
            assert!(err.contains("invalid entry #0 name"), "{err}");
        }
    }

    // L234: CFB WordDocument stream truncated on disk so open_stream succeeds while read_to_end errs
    let doc_path = tmp.path.join("truncated.doc");
    {
        let file = fs::File::create(&doc_path).expect("create doc");
        let mut comp = cfb::CompoundFile::create(file).expect("create cfb");
        let mut stream = comp
            .create_stream("WordDocument")
            .expect("create WordDocument");
        stream
            .write_all(&vec![b'A'; 16384])
            .expect("write WordDocument");
    }
    let full_bytes = fs::read(&doc_path).expect("read full doc");
    let mut hit_stream_err = false;
    for shrink in [512usize, 1024, 2048, 4096] {
        if full_bytes.len() <= shrink {
            continue;
        }
        fs::write(&doc_path, &full_bytes[..full_bytes.len() - shrink]).expect("write truncated");
        if let Err(err) = read_legacy_doc_payload_with_limit(&doc_path.to_string_lossy(), 65536) {
            if err.contains("Failed to read .doc stream") {
                hit_stream_err = true;
                break;
            }
        }
    }
    assert!(
        hit_stream_err,
        "expected truncated WordDocument stream read error"
    );
}

#[test]
fn w3c7_validate_zip_rejects_spoofed_zero_uncompressed_size() {
    let mut cursor = Cursor::new(Vec::<u8>::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let opts =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        writer.start_file("a.txt", opts).expect("start a.txt");
        writer.write_all(&vec![b'A'; 500]).expect("write payload");
        writer.finish().expect("finish zip");
    }
    let mut raw = cursor.into_inner();
    let target_name = b"a.txt";
    let mut patched_lfh = 0usize;
    let mut patched_cdh = 0usize;
    let mut i = 0usize;
    while i + 30 <= raw.len() {
        if &raw[i..i + 4] == b"PK\x03\x04" {
            let name_len = u16::from_le_bytes([raw[i + 26], raw[i + 27]]) as usize;
            let name_start = i + 30;
            if name_start + name_len <= raw.len()
                && &raw[name_start..name_start + name_len] == target_name
            {
                raw[i + 22..i + 26].copy_from_slice(&0u32.to_le_bytes());
                patched_lfh += 1;
            }
        } else if i + 46 <= raw.len() && &raw[i..i + 4] == b"PK\x01\x02" {
            let name_len = u16::from_le_bytes([raw[i + 28], raw[i + 29]]) as usize;
            let name_start = i + 46;
            if name_start + name_len <= raw.len()
                && &raw[name_start..name_start + name_len] == target_name
            {
                raw[i + 24..i + 28].copy_from_slice(&0u32.to_le_bytes());
                patched_cdh += 1;
            }
        }
        i += 1;
    }
    assert_eq!(patched_lfh, 1, "expected 1 patched LFH");
    assert_eq!(patched_cdh, 1, "expected 1 patched CDH");

    // L106-107: header pre-check sees 0 <= 64, streaming decompress hits 65 > 64.
    let mut cur = Cursor::new(raw.as_slice());
    let mut arc = zip::ZipArchive::new(DynReadSeek(&mut cur)).expect("open spoofed zip");
    let err = validate_zip_archive_limits_with_cap(&mut arc, "bomb.docx", "DOCX", 64)
        .expect_err("spoofed size=0 bomb must fail streaming cap");
    assert!(
        err.contains("actual uncompressed size exceeds limit 64")
            || err.contains("File is larger than its declared uncompressed size"),
        "unexpected err: {err}"
    );
}

fn w3c8_write_zip(path: &std::path::Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(path).expect("create zip");
    let mut writer = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, bytes) in entries {
        writer.start_file(*name, opts).expect("start zip entry");
        writer.write_all(bytes).expect("write zip entry");
    }
    writer.finish().expect("finish zip");
}

#[test]
fn w3c8_sparse_oversize_unsafe_zip_unsupported_ext_legacy_doc_and_empty_sheet() {
    let tmp = TempDir::new("w3c8-office");

    // L42-48: sparse file exceeding MAX_OFFICE_FILE_BYTES is rejected.
    let big = tmp.path.join("huge.docx");
    {
        let f = fs::File::create(&big).expect("create sparse file");
        f.set_len(MAX_OFFICE_FILE_BYTES + 1)
            .expect("set sparse len");
    }
    let err_big = check_office_file_size_limit(&big.to_string_lossy(), "Office document")
        .expect_err("oversized file must fail");
    assert!(err_big.contains("exceeds limit"), "{err_big}");

    // L154-158: unsafe zip entry path `../evil.xml` rejected.
    let evil = tmp.path.join("evil.pptx");
    w3c8_write_zip(&evil, &[("../evil.xml", b"<x/>")]);
    let err_evil = extract_office_text(&evil.to_string_lossy(), "pptx")
        .expect_err("path traversal zip entry must fail");
    assert!(err_evil.contains("unsafe entry path"), "{err_evil}");
    assert!(!is_safe_zip_entry_name(""));
    assert!(!is_safe_zip_entry_name("a\0b"));
    assert!(!is_safe_zip_entry_name("/abs.xml"));
    assert!(!is_safe_zip_entry_name("C:/win.xml"));
    assert!(!is_safe_zip_entry_name("a\\..\\b.xml"));
    assert!(is_safe_zip_entry_name("OEBPS/ch1.xhtml"));

    // L208: valid zip with unsupported extension returns placeholder.
    let other = tmp.path.join("archive.unknown");
    w3c8_write_zip(&other, &[("a.txt", b"ok")]);
    let unsup = extract_office_text(&other.to_string_lossy(), "unknown")
        .expect("unsupported ext returns placeholder");
    assert_eq!(unsup, "[Unsupported format]");

    // L254-256 & L294-296: empty and control-only legacy .doc bytes rejected.
    let err_empty = extract_legacy_doc_text_from_bytes(&[]).expect_err("empty doc rejected");
    assert!(err_empty.contains("文件内容为空"), "{err_empty}");
    let err_garbage = extract_legacy_doc_text_from_bytes(&[0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
        .expect_err("control-only doc rejected");
    assert!(err_garbage.contains("无法从旧版 .doc"), "{err_garbage}");

    // L459-460: empty worksheet returns spreadsheet placeholder.
    let empty_sheet =
        render_spreadsheet_sheets("empty.xlsx", &["Sheet1".to_string()], &mut |_| Ok(vec![]))
            .expect("empty sheet ok");
    assert_eq!(empty_sheet, "[Could not extract data from spreadsheet]");
}

#[test]
fn w3c8_incomplete_epub_variants_and_empty_spine_fallback() {
    let tmp = TempDir::new("w3c8-epub");

    // L527-529: missing META-INF/container.xml.
    let no_container = tmp.path.join("no_container.epub");
    w3c8_write_zip(&no_container, &[("content.xhtml", b"<p>hi</p>")]);
    let err1 = extract_epub_text(&no_container.to_string_lossy())
        .expect_err("missing container.xml must fail");
    assert!(err1.contains("missing META-INF/container.xml"), "{err1}");

    // L530-532: container.xml present without rootfile full-path.
    let no_rootfile = tmp.path.join("no_rootfile.epub");
    w3c8_write_zip(&no_rootfile, &[("META-INF/container.xml", b"<container/>")]);
    let err2 = extract_epub_text(&no_rootfile.to_string_lossy())
        .expect_err("container without rootfile must fail");
    assert!(err2.contains("has no rootfile full-path"), "{err2}");

    // L533-540: container.xml points to missing OPF.
    let missing_opf = tmp.path.join("missing_opf.epub");
    let container = br#"<container><rootfiles><rootfile full-path="OEBPS/missing.opf"/></rootfiles></container>"#;
    w3c8_write_zip(&missing_opf, &[("META-INF/container.xml", container)]);
    let err3 =
        extract_epub_text(&missing_opf.to_string_lossy()).expect_err("missing OPF must fail");
    assert!(err3.contains("OPF 'OEBPS/missing.opf' not found"), "{err3}");

    // L544-545 & L574: empty spine falls back to sorted content paths and extracts text.
    let fallback_epub = tmp.path.join("fallback.epub");
    let ok_container =
        br#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#;
    let empty_opf = br#"<package><manifest/><spine/></package>"#;
    w3c8_write_zip(
        &fallback_epub,
        &[
            ("META-INF/container.xml", ok_container),
            ("OEBPS/content.opf", empty_opf),
            (
                "OEBPS/ch1.xhtml",
                b"<html><body><p>Fallback chapter</p></body></html>",
            ),
        ],
    );
    let extracted =
        extract_epub_text(&fallback_epub.to_string_lossy()).expect("empty spine fallback ok");
    assert!(extracted.contains("Fallback chapter"), "{extracted}");

    // L571-572: empty spine with blank XHTML returns placeholder.
    let empty_epub = tmp.path.join("empty.epub");
    w3c8_write_zip(
        &empty_epub,
        &[
            ("META-INF/container.xml", ok_container),
            ("OEBPS/content.opf", empty_opf),
            ("OEBPS/blank.xhtml", b"<html><body>   </body></html>"),
        ],
    );
    let blank = extract_epub_text(&empty_epub.to_string_lossy()).expect("blank epub ok");
    assert_eq!(blank, "[Could not extract text from EPUB]");
}
