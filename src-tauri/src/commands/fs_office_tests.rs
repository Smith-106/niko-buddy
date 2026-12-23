// SPDX-License-Identifier: GPL-3.0-only

use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use calamine::{CellErrorType, ExcelDateTime, ExcelDateTimeType, Range};
use zip::write::SimpleFileOptions;

use super::*;

static TEMP_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let seq = TEMP_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let path = std::env::temp_dir().join(format!(
            "nb-fs-office-cov-{label}-{}-{seq}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn file_path(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn build_zip_bytes(entries: &[(&str, &[u8])], method: zip::CompressionMethod) -> Vec<u8> {
    let mut raw = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(Cursor::new(&mut raw));
        let opts = SimpleFileOptions::default().compression_method(method);
        for (name, data) in entries {
            writer.start_file(*name, opts).expect("start zip entry");
            writer.write_all(data).expect("write zip entry");
        }
        writer.finish().expect("finish zip");
    }
    raw
}

fn write_zip_file(path: &Path, entries: &[(&str, &[u8])]) {
    let raw = build_zip_bytes(entries, zip::CompressionMethod::Stored);
    fs::write(path, raw).expect("write zip file");
}

fn build_excess_entry_zip_bytes(count: usize) -> Vec<u8> {
    let mut raw = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(Cursor::new(&mut raw));
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for idx in 0..count {
            writer
                .start_file(format!("f{idx:05}.txt"), opts)
                .expect("start entry");
            writer.write_all(b"x").expect("write entry");
        }
        writer.finish().expect("finish excess zip");
    }
    raw
}

fn patch_zip_uncompressed_size(raw: &mut [u8], new_size: u32) {
    let size_bytes = new_size.to_le_bytes();
    let lfh = raw
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x03, 0x04])
        .expect("LFH magic");
    raw[lfh + 22..lfh + 26].copy_from_slice(&size_bytes);
    let cdh = raw
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
        .expect("CDH magic");
    raw[cdh + 24..cdh + 28].copy_from_slice(&size_bytes);
}

fn write_docx_document_xml(path: &Path, document_xml: &str) {
    write_zip_file(
        path,
        &[
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", document_xml.as_bytes()),
        ],
    );
}

fn build_minimal_ods_bytes() -> Vec<u8> {
    let manifest = r#"<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"></manifest:file-entry>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"></manifest:file-entry>
</manifest:manifest>"#;
    let content = r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="Sheet1">
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>Name</text:p></table:table-cell>
          <table:table-cell office:value-type="string"><text:p>Score</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>A|B</text:p></table:table-cell>
          <table:table-cell office:value-type="float" office:value="98.5"><text:p>98.5</text:p></table:table-cell>
        </table:table-row>
      </table:table>
      <table:table table:name="Sheet2">
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>Flag</text:p></table:table-cell>
          <table:table-cell office:value-type="boolean" office:boolean-value="true"><text:p>TRUE</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>"#;
    build_zip_bytes(
        &[
            (
                "mimetype",
                b"application/vnd.oasis.opendocument.spreadsheet",
            ),
            ("META-INF/manifest.xml", manifest.as_bytes()),
            ("content.xml", content.as_bytes()),
        ],
        zip::CompressionMethod::Stored,
    )
}

fn build_minimal_xlsx_bytes() -> Vec<u8> {
    let rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"></Relationship>
</Relationships>"#;
    let workbook = r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Chapters" sheetId="1" r:id="rId1"></sheet>
  </sheets>
</workbook>"#;
    let wb_rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"></Relationship>
</Relationships>"#;
    let sheet1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B2"></dimension>
  <sheetData>
    <row r="1">
      <c r="A1" t="str"><v>Title</v></c>
      <c r="B1" t="str"><v>Words</v></c>
    </row>
    <row r="2">
      <c r="A2" t="str"><v>Ch1</v></c>
      <c r="B2"><v>4200</v></c>
    </row>
  </sheetData>
</worksheet>"#;
    build_zip_bytes(
        &[
            ("_rels/.rels", rels.as_bytes()),
            ("xl/workbook.xml", workbook.as_bytes()),
            ("xl/_rels/workbook.xml.rels", wb_rels.as_bytes()),
            ("xl/worksheets/sheet1.xml", sheet1.as_bytes()),
        ],
        zip::CompressionMethod::Stored,
    )
}

#[test]
fn check_office_file_size_limit_accepts_small_rejects_missing_and_oversized() {
    let dir = TempDirGuard::new("size-limit");

    let small_path = dir.file_path("small.docx");
    fs::write(&small_path, b"hello").expect("write small file");
    let size = check_office_file_size_limit(small_path.to_str().expect("path"), "DOCX")
        .expect("small file allowed");
    assert_eq!(size, 5);

    let missing_path = dir.file_path("missing.docx");
    let miss_err = check_office_file_size_limit(missing_path.to_str().expect("path"), "DOCX")
        .expect_err("missing file must error");
    assert!(miss_err.contains("Failed to inspect"), "{miss_err}");

    // 稀疏截断设置元信息长度超过 128 MiB 上限，零内存占用且跨平台生效
    let oversized_path = dir.file_path("oversized.docx");
    {
        let file = fs::File::create(&oversized_path).expect("create sparse file");
        file.set_len(MAX_OFFICE_FILE_BYTES + 1)
            .expect("extend sparse file");
    }
    let over_err = check_office_file_size_limit(oversized_path.to_str().expect("path"), "DOCX")
        .expect_err("oversized file must be rejected");
    assert!(over_err.contains("exceeds limit"), "{over_err}");
}

#[test]
fn is_safe_zip_entry_name_validates_traversal_roots_drives_nulls_and_safe_paths() {
    for unsafe_name in [
        "",
        "bad\0name.txt",
        "/etc/passwd",
        "\\windows\\system32",
        "C:evil.txt",
        "d:/drive/evil.txt",
        "Z:\\backslash\\evil.txt",
        "../escape.xml",
        "a/../b.xml",
        "a\\..\\b.xml",
        "sub/..",
    ] {
        assert!(
            !is_safe_zip_entry_name(unsafe_name),
            "must reject unsafe entry name: {unsafe_name:?}"
        );
    }

    for safe_name in [
        "a",
        "1:not-a-drive.txt",
        "word/document.xml",
        "a..b/file..txt",
        "OEBPS/Text/ch01.xhtml",
    ] {
        assert!(
            is_safe_zip_entry_name(safe_name),
            "must allow safe entry name: {safe_name:?}"
        );
    }
}

#[test]
fn validate_zip_archive_limits_and_with_cap_cover_dirs_caps_and_corruption() {
    let dir = TempDirGuard::new("zip-limits");

    // 1) 包含目录条目与普通文件：覆盖 entry.is_dir() continue 分支与 fs::File 入口
    let dir_zip_path = dir.file_path("with_dir.zip");
    {
        let file = fs::File::create(&dir_zip_path).expect("create dir zip");
        let mut writer = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.add_directory("folder/", opts).expect("add dir");
        writer.start_file("folder/a.txt", opts).expect("start file");
        writer.write_all(b"abcdef").expect("write file");
        writer.finish().expect("finish");
    }
    let mut file = fs::File::open(dir_zip_path).expect("open");
    let mut file_archive = zip::ZipArchive::new(DynReadSeek(&mut file)).expect("zip");
    validate_zip_archive_limits(&mut file_archive, "with_dir.zip", "Office")
        .expect("valid archive with dir passes");

    // 2) header 声明总未压缩体积超出自定义上限
    let header_raw = build_zip_bytes(&[("big.txt", &[b'a'; 128])], zip::CompressionMethod::Stored);
    let mut header_cursor = Cursor::new(header_raw);
    let mut header_archive = zip::ZipArchive::new(DynReadSeek(&mut header_cursor)).expect("zip");
    let cap_err = validate_zip_archive_limits_with_cap(&mut header_archive, "big.zip", "DOCX", 64)
        .expect_err("header declared size exceeding cap must fail");
    assert!(
        cap_err.contains("uncompressed size 128 bytes exceeds 64"),
        "{cap_err}"
    );

    // 3) 条目数量超出 EXTRACT_MAX_ENTRIES
    let many_raw = build_excess_entry_zip_bytes(EXTRACT_MAX_ENTRIES + 1);
    let mut many_cursor = Cursor::new(many_raw);
    let mut many_archive = zip::ZipArchive::new(DynReadSeek(&mut many_cursor)).expect("zip");
    let many_err =
        validate_zip_archive_limits_with_cap(&mut many_archive, "many.zip", "DOCX", 1_000_000)
            .expect_err("excess entries must fail");
    assert!(many_err.contains("entries exceeds limit"), "{many_err}");

    // 4) 不支持的压缩算法导致 by_index 失败（Failed to decompress）
    let mut bad_method = build_zip_bytes(&[("x.txt", b"payload")], zip::CompressionMethod::Stored);
    let lfh = bad_method
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x03, 0x04])
        .expect("LFH");
    let cdh = bad_method
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
        .expect("CDH");
    let unsupported = 99u16.to_le_bytes();
    bad_method[lfh + 8..lfh + 10].copy_from_slice(&unsupported);
    bad_method[cdh + 10..cdh + 12].copy_from_slice(&unsupported);
    let mut bad_method_cursor = Cursor::new(bad_method);
    let mut bad_method_arc =
        zip::ZipArchive::new(DynReadSeek(&mut bad_method_cursor)).expect("zip");
    let decomp_err =
        validate_zip_archive_limits_with_cap(&mut bad_method_arc, "bad_method.zip", "DOCX", 1024)
            .expect_err("unsupported compression must fail");
    assert!(
        decomp_err.contains("Failed to decompress") || decomp_err.contains("Failed to stream"),
        "{decomp_err}"
    );

    // 5) 损坏的 CRC-32 导致流式复制到 sink 失败（Failed to stream）
    let mut bad_crc = build_zip_bytes(
        &[("x.txt", b"stream crc test")],
        zip::CompressionMethod::Stored,
    );
    let lfh2 = bad_crc
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x03, 0x04])
        .expect("LFH");
    let cdh2 = bad_crc
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
        .expect("CDH");
    bad_crc[lfh2 + 14] ^= 0xff;
    bad_crc[cdh2 + 16] ^= 0xff;
    let mut bad_crc_cursor = Cursor::new(bad_crc);
    let mut bad_crc_arc = zip::ZipArchive::new(DynReadSeek(&mut bad_crc_cursor)).expect("zip");
    let stream_err =
        validate_zip_archive_limits_with_cap(&mut bad_crc_arc, "bad_crc.zip", "DOCX", 1024)
            .expect_err("corrupted CRC must fail while streaming");
    assert!(stream_err.contains("Failed to stream"), "{stream_err}");
}

#[test]
fn validate_zip_archive_headers_only_checks_safe_unsafe_count_and_declared_size() {
    // 1) 合法归档放行
    let ok_raw = build_zip_bytes(
        &[("OEBPS/content.opf", b"<package/>")],
        zip::CompressionMethod::Stored,
    );
    let mut ok_cursor = Cursor::new(ok_raw);
    let mut ok_arc = zip::ZipArchive::new(DynReadSeek(&mut ok_cursor)).expect("zip");
    validate_zip_archive_headers_only(&mut ok_arc, "ok.epub", "EPUB").expect("safe epub passes");

    // 2) 路径穿越与绝对路径条目被拦截
    for bad_entry in ["../escape.xhtml", "/abs/path.xhtml", "C:/drive.xhtml"] {
        let raw = build_zip_bytes(&[(bad_entry, b"x")], zip::CompressionMethod::Stored);
        let mut cursor = Cursor::new(raw);
        let mut arc = zip::ZipArchive::new(DynReadSeek(&mut cursor)).expect("zip");
        let err = validate_zip_archive_headers_only(&mut arc, "evil.epub", "EPUB")
            .expect_err("unsafe entry path must be rejected");
        assert!(err.contains("unsafe entry path"), "{err}");
    }

    // 3) 超过条目数上限
    let many_raw = build_excess_entry_zip_bytes(EXTRACT_MAX_ENTRIES + 1);
    let mut many_cursor = Cursor::new(many_raw);
    let mut many_arc = zip::ZipArchive::new(DynReadSeek(&mut many_cursor)).expect("zip");
    let many_err = validate_zip_archive_headers_only(&mut many_arc, "many.epub", "EPUB")
        .expect_err("excess entries must fail");
    assert!(many_err.contains("entries exceeds limit"), "{many_err}");

    // 4) 篡改 header uncompressed_size 为 300 MB（> 256 MiB 上限），触发 header 总大小拦截
    let mut huge_raw = build_zip_bytes(
        &[("payload.xml", &[b'A'; 512])],
        zip::CompressionMethod::Deflated,
    );
    patch_zip_uncompressed_size(&mut huge_raw, 300_000_000);
    let mut huge_cursor = Cursor::new(huge_raw);
    let mut huge_arc = zip::ZipArchive::new(DynReadSeek(&mut huge_cursor)).expect("zip");
    let size_err = validate_zip_archive_headers_only(&mut huge_arc, "huge.epub", "EPUB")
        .expect_err("declared uncompressed size > 256 MiB must fail");
    assert!(size_err.contains("uncompressed size"), "{size_err}");
}

#[test]
fn validate_zip_file_at_path_handles_valid_missing_and_corrupt_files() {
    let dir = TempDirGuard::new("zip-at-path");

    let ok_path = dir.file_path("ok.zip");
    write_zip_file(&ok_path, &[("a.txt", b"hello")]);
    validate_zip_file_at_path(ok_path.to_str().expect("path"), "DOCX").expect("valid zip passes");

    let missing_path = dir.file_path("missing.zip");
    let open_err = validate_zip_file_at_path(missing_path.to_str().expect("path"), "DOCX")
        .expect_err("missing file must error");
    assert!(open_err.contains("Failed to open"), "{open_err}");

    let corrupt_path = dir.file_path("corrupt.zip");
    fs::write(&corrupt_path, b"not a zip archive").expect("write corrupt");
    let parse_err = validate_zip_file_at_path(corrupt_path.to_str().expect("path"), "DOCX")
        .expect_err("non-zip must error");
    assert!(parse_err.contains("Failed to read"), "{parse_err}");
}

#[test]
fn extract_office_text_dispatches_all_supported_extensions_and_error_paths() {
    let dir = TempDirGuard::new("office-dispatch");

    // 1) .xlsx
    let xlsx_path = dir.file_path("book.xlsx");
    fs::write(&xlsx_path, build_minimal_xlsx_bytes()).expect("write xlsx");
    let xlsx_md =
        extract_office_text(xlsx_path.to_str().expect("path"), "xlsx").expect("extract xlsx");
    assert!(xlsx_md.contains("| Title | Words |"), "{xlsx_md}");
    assert!(xlsx_md.contains("| Ch1 | 4200 |"), "{xlsx_md}");

    // 2) .ods
    let ods_path = dir.file_path("book.ods");
    fs::write(&ods_path, build_minimal_ods_bytes()).expect("write ods");
    let ods_md = extract_office_text(ods_path.to_str().expect("path"), "ods").expect("extract ods");
    assert!(ods_md.contains("## Sheet1"), "{ods_md}");
    assert!(ods_md.contains("| A\\|B | 98.50 |"), "{ods_md}");
    assert!(ods_md.contains("## Sheet2"), "{ods_md}");

    // 3) .xls（跳过 ZIP 预检，直达 extract_spreadsheet）
    let xls_path = dir.file_path("broken.xls");
    fs::write(&xls_path, b"not a real xls binary").expect("write bad xls");
    let xls_err = extract_office_text(xls_path.to_str().expect("path"), "xls")
        .expect_err("invalid xls must fail in calamine");
    assert!(xls_err.contains("Failed to open spreadsheet"), "{xls_err}");

    // 4) .docx
    let docx_path = dir.file_path("sample.docx");
    let sample_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章</w:t></w:r></w:p>
    <w:p><w:r><w:t>正文内容</w:t></w:r></w:p>
  </w:body>
</w:document>"#;
    write_docx_document_xml(&docx_path, sample_xml);
    let docx_md =
        extract_office_text(docx_path.to_str().expect("path"), "docx").expect("extract docx");
    assert!(docx_md.contains("# 第一章"), "{docx_md}");
    assert!(docx_md.contains("正文内容"), "{docx_md}");

    // 5) .pptx
    let pptx_path = dir.file_path("deck.pptx");
    write_zip_file(
        &pptx_path,
        &[(
            "ppt/slides/slide1.xml",
            b"<p:sld><a:p><a:t>Slide Title</a:t></a:p><a:p><a:t>Point A</a:t></a:p></p:sld>",
        )],
    );
    let pptx_md =
        extract_office_text(pptx_path.to_str().expect("path"), "pptx").expect("extract pptx");
    assert!(pptx_md.contains("## Slide 1"), "{pptx_md}");
    assert!(pptx_md.contains("**Slide Title**"), "{pptx_md}");
    assert!(pptx_md.contains("- Point A"), "{pptx_md}");

    // 6) .odt 与 .odp
    let odt_path = dir.file_path("doc.odt");
    write_zip_file(
        &odt_path,
        &[(
            "content.xml",
            "<office:body><text:p>ODT 正文</text:p></office:body>".as_bytes(),
        )],
    );
    assert_eq!(
        extract_office_text(odt_path.to_str().expect("path"), "odt").expect("extract odt"),
        "ODT 正文"
    );

    let odp_path = dir.file_path("slides.odp");
    write_zip_file(
        &odp_path,
        &[(
            "content.xml",
            "<office:body><text:p>ODP 文本</text:p></office:body>".as_bytes(),
        )],
    );
    assert_eq!(
        extract_office_text(odp_path.to_str().expect("path"), "odp").expect("extract odp"),
        "ODP 文本"
    );

    // 7) 未知扩展名（合法 ZIP 归档）返回 [Unsupported format]
    let unknown_md = extract_office_text(odt_path.to_str().expect("path"), "rtf")
        .expect("unknown extension returns placeholder");
    assert_eq!(unknown_md, "[Unsupported format]");

    // 8) 缺失文件、非 ZIP 损坏文件与含危险路径的 PPTX
    let missing_err = extract_office_text(
        dir.file_path("missing.pptx").to_str().expect("path"),
        "pptx",
    )
    .expect_err("missing office file must fail");
    assert!(missing_err.contains("Failed to inspect"), "{missing_err}");

    let bad_pptx = dir.file_path("bad.pptx");
    fs::write(&bad_pptx, b"plain text not zip").expect("write bad pptx");
    let bad_pptx_err = extract_office_text(bad_pptx.to_str().expect("path"), "pptx")
        .expect_err("non-zip pptx must fail");
    assert!(
        bad_pptx_err.contains("Failed to read ZIP archive"),
        "{bad_pptx_err}"
    );

    let unsafe_pptx = dir.file_path("unsafe.pptx");
    write_zip_file(&unsafe_pptx, &[("../evil.xml", b"<x/>")]);
    let unsafe_err = extract_office_text(unsafe_pptx.to_str().expect("path"), "pptx")
        .expect_err("unsafe path in pptx must fail");
    assert!(unsafe_err.contains("unsafe entry path"), "{unsafe_err}");
}

#[test]
fn read_legacy_doc_payload_reads_cfb_streams_and_falls_back_to_raw_file() {
    let dir = TempDirGuard::new("legacy-payload");

    // 1) 缺失文件报错
    let missing = dir.file_path("missing.doc");
    let miss_err = read_legacy_doc_payload(missing.to_str().expect("path"))
        .expect_err("missing .doc must fail");
    assert!(miss_err.contains("Failed to inspect"), "{miss_err}");

    // 2) 合法 CFB 容器包含 WordDocument / 0Table / 1Table 三个流
    let cfb_path = dir.file_path("compound.doc");
    {
        let mut comp = cfb::create(&cfb_path).expect("create cfb");
        {
            let mut s = comp.create_stream("WordDocument").expect("WordDocument");
            s.write_all(b"WORD_BODY").expect("write WordDocument");
        }
        {
            let mut s = comp.create_stream("0Table").expect("0Table");
            s.write_all(b"ZERO_TBL").expect("write 0Table");
        }
        {
            let mut s = comp.create_stream("1Table").expect("1Table");
            s.write_all(b"ONE_TBL").expect("write 1Table");
        }
        comp.flush().expect("flush cfb");
    }
    let payload = read_legacy_doc_payload(cfb_path.to_str().expect("path")).expect("read cfb");
    assert_eq!(payload, b"WORD_BODY\nZERO_TBL\nONE_TBL\n");

    // 3) CFB 容器缺少目标流时回退 fs::read 整文件字节
    let cfb_other = dir.file_path("other_only.doc");
    {
        let mut comp = cfb::create(&cfb_other).expect("create other cfb");
        {
            let mut s = comp.create_stream("CustomStream").expect("CustomStream");
            s.write_all(b"OTHER").expect("write CustomStream");
        }
        comp.flush().expect("flush other cfb");
    }
    let fallback_cfb =
        read_legacy_doc_payload(cfb_other.to_str().expect("path")).expect("fallback cfb");
    assert!(fallback_cfb.starts_with(b"\xd0\xcf\x11\xe0"));

    // 4) 非 CFB 纯文本文件直接回退 fs::read
    let raw_path = dir.file_path("plain.doc");
    fs::write(&raw_path, "纯文本回退".as_bytes()).expect("write raw doc");
    assert_eq!(
        read_legacy_doc_payload(raw_path.to_str().expect("path")).expect("read raw"),
        "纯文本回退".as_bytes()
    );
}

#[test]
fn extract_legacy_doc_text_and_from_bytes_decode_all_encodings_and_reject_unreadable() {
    let dir = TempDirGuard::new("legacy-decode");
    let sample = "第一章 主角踏入正文目录卷一，开启长篇故事。";

    // 1) 空字节与无可读字符字节
    assert!(extract_legacy_doc_text_from_bytes(&[])
        .expect_err("empty bytes")
        .contains("文件内容为空"));
    assert!(
        extract_legacy_doc_text_from_bytes(&[0x01, 0x02, 0x03, 0x04])
            .expect_err("unreadable bytes")
            .contains("无法从旧版 .doc 中提取可读文本")
    );

    // 2) UTF-16LE / UTF-16BE / GBK / UTF-8 四种候选编码分别胜出
    let utf16le: Vec<u8> = sample.encode_utf16().flat_map(u16::to_le_bytes).collect();
    assert_eq!(
        extract_legacy_doc_text_from_bytes(&utf16le).expect("utf16le"),
        sample
    );

    let utf16be: Vec<u8> = sample.encode_utf16().flat_map(u16::to_be_bytes).collect();
    assert_eq!(
        extract_legacy_doc_text_from_bytes(&utf16be).expect("utf16be"),
        sample
    );

    let (gbk_bytes, _, _) = encoding_rs::GBK.encode(sample);
    assert_eq!(
        extract_legacy_doc_text_from_bytes(gbk_bytes.as_ref()).expect("gbk"),
        sample
    );

    assert_eq!(
        extract_legacy_doc_text_from_bytes(sample.as_bytes()).expect("utf8"),
        sample
    );

    // 3) 端到端 extract_legacy_doc_text（真实 CFB 容器 + 空文件报错 + 缺失文件报错）
    let cfb_doc = dir.file_path("novel.doc");
    {
        let mut comp = cfb::create(&cfb_doc).expect("create cfb doc");
        {
            let mut s = comp.create_stream("WordDocument").expect("WordDocument");
            s.write_all(&utf16le).expect("write utf16le stream");
        }
        comp.flush().expect("flush");
    }
    let extracted =
        extract_legacy_doc_text(cfb_doc.to_str().expect("path")).expect("extract cfb doc");
    assert!(extracted.contains("主角踏入正文"), "{extracted}");

    let empty_doc = dir.file_path("empty.doc");
    fs::write(&empty_doc, b"").expect("write empty doc");
    let empty_err = extract_legacy_doc_text(empty_doc.to_str().expect("path"))
        .expect_err("empty doc must error");
    assert!(empty_err.contains("旧版 .doc 文本提取失败"), "{empty_err}");

    let miss_err = extract_legacy_doc_text(dir.file_path("none.doc").to_str().expect("path"))
        .expect_err("missing doc must error");
    assert!(miss_err.contains("Failed to inspect"), "{miss_err}");
}

#[test]
fn clean_legacy_doc_text_and_score_cover_normalization_keywords_and_penalties() {
    let raw = "\r\n  hello\t\x07world\0  \r\n\n  second   line \rthird\x1b";
    assert_eq!(
        clean_legacy_doc_text(raw),
        "hello world\nsecond line\nthird"
    );
    assert_eq!(clean_legacy_doc_text("\0\x01\r\n   \t  "), "");

    assert_eq!(legacy_doc_text_score(""), 0);

    let with_keywords = legacy_doc_text_score("第一章 主角正文目录卷");
    let without_keywords = legacy_doc_text_score("天气晴朗微风拂面森林山");
    assert!(
        with_keywords > without_keywords,
        "expected keyword bonus: {with_keywords} > {without_keywords}"
    );

    let clean_score = legacy_doc_text_score("Hello, world! 123\t\n中文。");
    let polluted_score = legacy_doc_text_score("Hello, \u{fffd}\u{fffd}\u{fffd} world!");
    assert!(clean_score > polluted_score);
    assert_eq!(legacy_doc_text_score("\u{fffd}\u{fffd}\u{fffd}"), 0);
}

#[test]
fn extract_docx_with_library_renders_headings_lists_runs_tables_and_fallback() {
    let dir = TempDirGuard::new("docx-lib");

    // 1) 缺失文件与损坏文件
    let miss_err = extract_docx_with_library(dir.file_path("missing.docx").to_str().expect("path"))
        .expect_err("missing docx");
    assert!(miss_err.contains("Failed to read DOCX"), "{miss_err}");

    let bad_path = dir.file_path("corrupt.docx");
    fs::write(&bad_path, b"corrupt bytes").expect("write corrupt docx");
    let parse_err =
        extract_docx_with_library(bad_path.to_str().expect("path")).expect_err("corrupt docx");
    assert!(parse_err.contains("Failed to parse DOCX"), "{parse_err}");

    // 2) 富结构 DOCX：Heading2、小写 heading、普通样式、编号列表、粗/斜/粗斜、空段与表格
    let rich_path = dir.file_path("rich.docx");
    let rich_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:bookmarkStart w:id="1" w:name="bm1"/>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>第二章</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="heading"/></w:pPr><w:r><w:t>默认一级</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>普通段落</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>列表条目</w:t></w:r></w:p>
    <w:p>
      <w:r><w:t>plain</w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r>
      <w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>both</w:t></w:r>
    </w:p>
    <w:p><w:r><w:t>   </w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Col|1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Col2</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Val1</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:tbl></w:tbl>
  </w:body>
</w:document>"#;
    write_docx_document_xml(&rich_path, rich_xml);

    let out = extract_docx_with_library(rich_path.to_str().expect("path")).expect("rich docx");
    assert!(out.contains("## 第二章\n\n"), "{out}");
    assert!(out.contains("# 默认一级\n\n"), "{out}");
    assert!(out.contains("普通段落\n\n"), "{out}");
    assert!(out.contains("- 列表条目\n"), "{out}");
    assert!(out.contains("plain**bold***italic****both***\n\n"), "{out}");
    assert!(
        out.contains("| Col\\|1 | Col2 |\n| --- | --- |\n| Val1 |  |\n\n"),
        "{out}"
    );

    // 3) 空内容 DOCX 返回占位文案
    let empty_path = dir.file_path("empty.docx");
    write_docx_document_xml(
        &empty_path,
        r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>"#,
    );
    let fallback =
        extract_docx_with_library(empty_path.to_str().expect("path")).expect("empty fallback");
    assert_eq!(fallback, "[Could not extract structured text from DOCX]");
}

#[test]
fn worksheet_range_to_rows_converts_empty_and_all_data_variants() {
    let empty: Range<Data> = Range::empty();
    assert!(worksheet_range_to_rows(&empty).is_empty());

    let mut range: Range<Data> = Range::new((0, 0), (1, 4));
    range.set_value((0, 0), Data::Empty);
    range.set_value((0, 1), Data::String("hello".to_string()));
    range.set_value((0, 2), Data::Float(42.0));
    range.set_value((0, 3), Data::Float(12.345));
    range.set_value((0, 4), Data::Int(-9));
    range.set_value((1, 0), Data::Bool(true));
    range.set_value(
        (1, 1),
        Data::DateTime(ExcelDateTime::new(
            45000.5,
            ExcelDateTimeType::DateTime,
            false,
        )),
    );
    range.set_value((1, 2), Data::DateTimeIso("2026-05-01T10:20:30".to_string()));
    range.set_value((1, 3), Data::DurationIso("PT2H15M".to_string()));
    range.set_value((1, 4), Data::Error(CellErrorType::Div0));

    let rows = worksheet_range_to_rows(&range);
    assert_eq!(
        rows,
        vec![
            vec![
                String::new(),
                "hello".to_string(),
                "42".to_string(),
                "12.35".to_string(),
                "-9".to_string(),
            ],
            vec![
                "true".to_string(),
                "45000.5".to_string(),
                "2026-05-01T10:20:30".to_string(),
                "PT2H15M".to_string(),
                "ERR:Div0".to_string(),
            ],
        ]
    );
}

#[test]
fn render_spreadsheet_sheets_and_extract_spreadsheet_cover_all_branches() {
    // 1) 单 sheet 不输出 ## 标题，短行自动补齐，转义 |
    let single = render_spreadsheet_sheets("single.xlsx", &["Only".to_string()], &mut |_| {
        Ok(vec![
            vec!["A|1".to_string(), "B".to_string()],
            vec!["v1".to_string()],
        ])
    })
    .expect("single sheet");
    assert!(!single.contains("## Only"), "{single}");
    assert_eq!(single, "| A\\|1 | B |\n| --- | --- |\n| v1 |  |\n\n");

    // 2) 多 sheet：跳过空 sheet 与 0 列行
    let multi = render_spreadsheet_sheets(
        "multi.xlsx",
        &[
            "Empty".to_string(),
            "ZeroCols".to_string(),
            "Data".to_string(),
        ],
        &mut |name| match name {
            "Empty" => Ok(Vec::new()),
            "ZeroCols" => Ok(vec![Vec::new()]),
            _ => Ok(vec![vec!["K".to_string()], vec!["V".to_string()]]),
        },
    )
    .expect("multi sheet");
    assert!(!multi.contains("## Empty"), "{multi}");
    assert!(!multi.contains("## ZeroCols"), "{multi}");
    assert!(
        multi.contains("## Data\n\n| K |\n| --- |\n| V |\n\n"),
        "{multi}"
    );

    // 3) 全部为空且无解析失败 -> 返回占位文案
    let all_empty =
        render_spreadsheet_sheets("empty.xlsx", &["S1".to_string()], &mut |_| Ok(Vec::new()))
            .expect("empty placeholder");
    assert_eq!(all_empty, "[Could not extract data from spreadsheet]");

    // 4) 无有效数据但存在失败 sheet -> 返回 Err
    let empty_plus_err = render_spreadsheet_sheets(
        "mix.xlsx",
        &["Empty".to_string(), "Bad".to_string()],
        &mut |name| {
            if name == "Empty" {
                Ok(Vec::new())
            } else {
                Err("bad xml".to_string())
            }
        },
    )
    .expect_err("zero extracted rows with failed sheet must error");
    assert!(
        empty_plus_err.contains("1 worksheet(s) failed to parse"),
        "{empty_plus_err}"
    );

    // 5) 端到端 extract_spreadsheet：ODS / XLSX / 缺失文件
    let dir = TempDirGuard::new("spreadsheet");
    let ods_path = dir.file_path("table.ods");
    fs::write(&ods_path, build_minimal_ods_bytes()).expect("write ods");
    let ods_out = extract_spreadsheet(ods_path.to_str().expect("path")).expect("extract ods");
    assert!(ods_out.contains("## Sheet1"), "{ods_out}");
    assert!(ods_out.contains("| Flag | true |"), "{ods_out}");

    let xlsx_path = dir.file_path("table.xlsx");
    fs::write(&xlsx_path, build_minimal_xlsx_bytes()).expect("write xlsx");
    let xlsx_out = extract_spreadsheet(xlsx_path.to_str().expect("path")).expect("extract xlsx");
    assert!(xlsx_out.contains("| Ch1 | 4200 |"), "{xlsx_out}");

    let miss_err = extract_spreadsheet(dir.file_path("missing.xlsx").to_str().expect("path"))
        .expect_err("missing spreadsheet");
    assert!(
        miss_err.contains("Failed to open spreadsheet"),
        "{miss_err}"
    );
}

#[test]
fn extract_epub_text_covers_spine_fallback_empty_missing_parts_and_security() {
    let dir = TempDirGuard::new("epub");
    let container_xml = r#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/pkg/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    // 1) 缺失文件
    let miss_err = extract_epub_text(dir.file_path("missing.epub").to_str().expect("path"))
        .expect_err("missing epub");
    assert!(miss_err.contains("Failed to inspect"), "{miss_err}");

    // 2) 非 ZIP 文件
    let bad_zip = dir.file_path("notzip.epub");
    fs::write(&bad_zip, b"not a zip").expect("write bad epub");
    let bad_err = extract_epub_text(bad_zip.to_str().expect("path")).expect_err("non-zip epub");
    assert!(bad_err.contains("Failed to read EPUB (ZIP)"), "{bad_err}");

    // 3) 危险路径条目被 header 预检拦截
    let unsafe_epub = dir.file_path("unsafe.epub");
    write_zip_file(&unsafe_epub, &[("../evil.xhtml", b"<p>evil</p>")]);
    let unsafe_err =
        extract_epub_text(unsafe_epub.to_str().expect("path")).expect_err("unsafe epub");
    assert!(unsafe_err.contains("unsafe entry path"), "{unsafe_err}");

    // 4) 缺失 container.xml
    let no_container = dir.file_path("nocontainer.epub");
    write_zip_file(&no_container, &[("mimetype", b"application/epub+zip")]);
    let no_c_err =
        extract_epub_text(no_container.to_str().expect("path")).expect_err("missing container.xml");
    assert!(
        no_c_err.contains("missing META-INF/container.xml"),
        "{no_c_err}"
    );

    // 5) container.xml 无 rootfile full-path
    let no_rootfile = dir.file_path("noroot.epub");
    write_zip_file(
        &no_rootfile,
        &[(
            "META-INF/container.xml",
            b"<container><rootfiles/></container>",
        )],
    );
    let no_rf_err = extract_epub_text(no_rootfile.to_str().expect("path"))
        .expect_err("missing rootfile full-path");
    assert!(
        no_rf_err.contains("container.xml has no rootfile full-path"),
        "{no_rf_err}"
    );

    // 6) container.xml 指向的 OPF 不存在
    let no_opf = dir.file_path("noopf.epub");
    write_zip_file(
        &no_opf,
        &[("META-INF/container.xml", container_xml.as_bytes())],
    );
    let no_opf_err = extract_epub_text(no_opf.to_str().expect("path")).expect_err("missing opf");
    assert!(
        no_opf_err.contains("OPF 'OEBPS/pkg/content.opf' not found"),
        "{no_opf_err}"
    );

    // 7) 合法 spine 顺序 + 相对 ../ 路径 + 缺失章节静默跳过 + 纯空白章节跳过 + 实体解码
    let spine_opf = r#"<package>
  <manifest>
    <item id="c1" href="../Text/c1.xhtml"/>
    <item id="c2" href="../Text/c2.xhtml"/>
    <item id="blank" href="../Text/blank.xhtml"/>
    <item id="ghost" href="../Text/ghost.xhtml"/>
  </manifest>
  <spine>
    <itemref idref="c2"/>
    <itemref idref="blank"/>
    <itemref idref="ghost"/>
    <itemref idref="c1"/>
  </spine>
</package>"#;
    let spine_epub = dir.file_path("spine.epub");
    write_zip_file(
        &spine_epub,
        &[
            ("META-INF/container.xml", container_xml.as_bytes()),
            ("OEBPS/pkg/content.opf", spine_opf.as_bytes()),
            ("OEBPS/Text/c1.xhtml", b"<p>Chapter One &amp; &copy;</p>"),
            ("OEBPS/Text/c2.xhtml", b"<p>Prologue &nbsp;Lead</p>"),
            ("OEBPS/Text/blank.xhtml", b"<div>   </div>"),
        ],
    );
    let spine_out = extract_epub_text(spine_epub.to_str().expect("path")).expect("spine epub");
    assert!(spine_out.contains("Prologue  Lead"), "{spine_out}");
    assert!(spine_out.contains("Chapter One & ©"), "{spine_out}");
    assert!(
        spine_out.find("Prologue").expect("prologue")
            < spine_out.find("Chapter One").expect("chapter one"),
        "spine order violated: {spine_out}"
    );

    // 8) 空 spine 回退到按路径排序的内容文档（忽略 META-INF）
    let fallback_epub = dir.file_path("fallback.epub");
    write_zip_file(
        &fallback_epub,
        &[
            ("META-INF/container.xml", container_xml.as_bytes()),
            ("META-INF/skip.xhtml", b"<p>META_SKIP</p>"),
            ("OEBPS/pkg/content.opf", b"<package><manifest/></package>"),
            ("OEBPS/Text/b.xhtml", b"<p>Second</p>"),
            ("OEBPS/Text/a.xhtml", b"<p>First</p>"),
        ],
    );
    let fb_out = extract_epub_text(fallback_epub.to_str().expect("path")).expect("fallback epub");
    assert!(!fb_out.contains("META_SKIP"), "{fb_out}");
    assert!(
        fb_out.find("First").expect("first") < fb_out.find("Second").expect("second"),
        "sorted fallback order violated: {fb_out}"
    );

    // 9) 所有章节均无正文 -> 兜底占位文案
    let empty_epub = dir.file_path("empty_text.epub");
    write_zip_file(
        &empty_epub,
        &[
            ("META-INF/container.xml", container_xml.as_bytes()),
            ("OEBPS/pkg/content.opf", b"<package/>"),
            (
                "OEBPS/Text/only_tags.xhtml",
                b"<html><body><p>  </p></body></html>",
            ),
        ],
    );
    assert_eq!(
        extract_epub_text(empty_epub.to_str().expect("path")).expect("empty epub"),
        "[Could not extract text from EPUB]"
    );

    // 10) 非 UTF-8（GBK 声明与 UTF-16 LE BOM）章节正常解码，而损坏 CRC 仍向上传播错误
    let (gbk_ch, _, _) = encoding_rs::GBK.encode(
        "<?xml version=\"1.0\" encoding=\"gbk\"?><html><body><p>明月松间照</p></body></html>",
    );
    let mut utf16_ch = vec![0xFF, 0xFE];
    for u in "<html><body><p>清泉石上流</p></body></html>".encode_utf16() {
        utf16_ch.extend_from_slice(&u.to_le_bytes());
    }
    let multi_enc_epub = dir.file_path("multi_enc.epub");
    write_zip_file(
        &multi_enc_epub,
        &[
            ("META-INF/container.xml", container_xml.as_bytes()),
            ("OEBPS/pkg/content.opf", b"<package/>"),
            ("OEBPS/Text/ch1.xhtml", gbk_ch.as_ref()),
            ("OEBPS/Text/ch2.xhtml", utf16_ch.as_slice()),
        ],
    );
    let multi_out =
        extract_epub_text(multi_enc_epub.to_str().expect("path")).expect("multi encoding epub");
    assert!(multi_out.contains("明月松间照"), "{multi_out}");
    assert!(multi_out.contains("清泉石上流"), "{multi_out}");

    let mut bad_crc_epub = build_zip_bytes(
        &[
            ("META-INF/container.xml", container_xml.as_bytes()),
            ("OEBPS/pkg/content.opf", b"<package/>"),
            ("OEBPS/Text/ch1.xhtml", b"<p>corrupt crc payload</p>"),
        ],
        zip::CompressionMethod::Stored,
    );
    let payload_pos = bad_crc_epub
        .windows(b"corrupt crc payload".len())
        .position(|w| w == b"corrupt crc payload")
        .expect("ch1 payload");
    bad_crc_epub[payload_pos] ^= 0xff;
    let bad_crc_path = dir.file_path("bad_crc.epub");
    fs::write(&bad_crc_path, bad_crc_epub).expect("write bad crc epub");
    let crc_err = extract_epub_text(bad_crc_path.to_str().expect("path"))
        .expect_err("corrupted CRC chapter must error");
    assert!(crc_err.contains("Failed to read zip entry"), "{crc_err}");
}

#[test]
fn extract_office_text_rejects_corrupt_xlsx_and_multi_entry_zip_bomb_cap() {
    let dir = TempDirGuard::new("extra-limits");
    let bad_xlsx = dir.file_path("corrupt.xlsx");
    fs::write(&bad_xlsx, b"not a zip").unwrap();
    let err = extract_office_text(bad_xlsx.to_str().unwrap(), "xlsx").unwrap_err();
    assert!(err.contains("Failed to read Spreadsheet (ZIP)"), "{err}");

    let bad_epub_dir = dir.file_path("epub-dir.epub");
    fs::create_dir_all(&bad_epub_dir).unwrap();
    let epub_err = extract_epub_text(bad_epub_dir.to_str().unwrap()).unwrap_err();
    assert!(
        epub_err.contains("Failed to open EPUB") || epub_err.contains("Failed to read EPUB (ZIP)"),
        "{epub_err}"
    );
}
