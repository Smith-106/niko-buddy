// SPDX-License-Identifier: GPL-3.0-only

use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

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
            "nb-fs-archive-cov-{label}-{}-{seq}-{nanos}",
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

fn build_zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut raw = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(Cursor::new(&mut raw));
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, data) in entries {
            writer.start_file(*name, opts).expect("start zip entry");
            writer.write_all(data).expect("write zip entry");
        }
        writer.finish().expect("finish zip");
    }
    raw
}

fn write_zip_file(path: &Path, entries: &[(&str, &[u8])]) {
    let bytes = build_zip_bytes(entries);
    fs::write(path, bytes).expect("write zip file");
}

fn open_zip_file(path: &Path) -> zip::ZipArchive<fs::File> {
    let file = fs::File::open(path).expect("open zip file");
    zip::ZipArchive::new(file).expect("parse zip archive")
}

fn write_excess_entry_zip(path: &Path, count: usize) {
    let file = fs::File::create(path).expect("create excess zip");
    let mut writer = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for idx in 0..count {
        writer
            .start_file(format!("e{idx:05}.txt"), opts)
            .expect("start excess entry");
        writer.write_all(b"x").expect("write excess entry");
    }
    writer.finish().expect("finish excess zip");
}

#[test]
fn read_zip_file_with_budget_handles_missing_cumulative_total_and_invalid_utf8() {
    let dir = TempDirGuard::new("budget-edges");
    let zp = dir.file_path("budget.zip");
    write_zip_file(
        &zp,
        &[
            ("first.txt", b"1234567890"),
            ("second.txt", b"abcdefghij"),
            ("empty.txt", b""),
            ("bad_utf8.txt", b"\xff\xfe\x80"),
        ],
    );
    let mut archive = open_zip_file(&zp);

    // 缺失条目返回 Ok(None) 且不消耗共享预算
    let mut total = 0u64;
    let missing =
        read_zip_file_with_budget(&mut archive, "nope.txt", 32, &mut total, 15).expect("missing");
    assert_eq!(missing, None);
    assert_eq!(total, 0);

    // 首条目成功并累计 total
    let first =
        read_zip_file_with_budget(&mut archive, "first.txt", 32, &mut total, 15).expect("first ok");
    assert_eq!(first.as_deref(), Some("1234567890"));
    assert_eq!(total, 10);

    // 次条目单条目未超限（10 <= 32），但超过剩余总预算（5）必须被拒绝
    let err = read_zip_file_with_budget(&mut archive, "second.txt", 32, &mut total, 15)
        .expect_err("cumulative budget must reject");
    assert!(err.contains("exceeds extraction budget"), "{err}");
    assert_eq!(total, 10);

    // 当 total 已耗尽总预算时，0 字节条目仍允许读取，非空条目拒绝
    let mut exhausted = 15u64;
    let empty = read_zip_file_with_budget(&mut archive, "empty.txt", 32, &mut exhausted, 15)
        .expect("empty entry fits zero remaining");
    assert_eq!(empty.as_deref(), Some(""));
    let over = read_zip_file_with_budget(&mut archive, "first.txt", 32, &mut exhausted, 15)
        .expect_err("exhausted total budget must reject non-empty");
    assert!(over.contains("exceeds extraction budget"), "{over}");

    // 非法 UTF-8 返回错误
    let mut utf8_total = 0u64;
    let utf8_err = read_zip_file_with_budget(&mut archive, "bad_utf8.txt", 32, &mut utf8_total, 64)
        .expect_err("invalid utf-8 must fail");
    assert!(utf8_err.contains("not valid UTF-8"), "{utf8_err}");
}

#[test]
fn read_zip_file_with_budget_reports_open_and_crc_read_errors() {
    let dir = TempDirGuard::new("zip-corrupt");

    // 1) 篡改压缩方法为不支持的 99，触发 archive.by_name 非 FileNotFound 错误分支
    let mut unsupported_zip = build_zip_bytes(&[("entry.txt", b"hello")]);
    let lfh = unsupported_zip
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x03, 0x04])
        .expect("LFH magic");
    let cdh = unsupported_zip
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
        .expect("CDH magic");
    let bad_method = 99u16.to_le_bytes();
    unsupported_zip[lfh + 8..lfh + 10].copy_from_slice(&bad_method);
    unsupported_zip[cdh + 10..cdh + 12].copy_from_slice(&bad_method);

    let bad_method_path = dir.file_path("bad_method.zip");
    fs::write(&bad_method_path, unsupported_zip).expect("write bad method zip");
    let mut archive_open = open_zip_file(&bad_method_path);
    let mut total = 0u64;
    let open_err = read_zip_file_with_budget(&mut archive_open, "entry.txt", 64, &mut total, 64)
        .expect_err("unsupported compression method must fail on open");
    assert!(
        open_err.contains("Failed to open zip entry")
            || open_err.contains("Failed to read zip entry"),
        "{open_err}"
    );

    // 2) 篡改 CRC-32 字段，触发 read_to_end 校验失败分支
    let mut bad_crc_zip = build_zip_bytes(&[("entry.txt", b"hello crc check")]);
    let lfh2 = bad_crc_zip
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x03, 0x04])
        .expect("LFH magic");
    let cdh2 = bad_crc_zip
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
        .expect("CDH magic");
    bad_crc_zip[lfh2 + 14] ^= 0xff;
    bad_crc_zip[cdh2 + 16] ^= 0xff;

    let bad_crc_path = dir.file_path("bad_crc.zip");
    fs::write(&bad_crc_path, bad_crc_zip).expect("write bad crc zip");
    let mut archive_read = open_zip_file(&bad_crc_path);
    let read_err = read_zip_file_with_budget(&mut archive_read, "entry.txt", 64, &mut total, 64)
        .expect_err("corrupted CRC must fail on read");
    assert!(read_err.contains("Failed to read zip entry"), "{read_err}");
}

#[test]
fn read_zip_file_returns_some_for_utf8_and_none_for_missing_or_invalid_utf8() {
    let dir = TempDirGuard::new("read-zip-file");
    let zp = dir.file_path("simple.zip");
    write_zip_file(
        &zp,
        &[
            ("ok.txt", "hello 世界".as_bytes()),
            ("bad.bin", b"\xff\xfe"),
        ],
    );
    let mut archive = open_zip_file(&zp);

    assert_eq!(
        read_zip_file(&mut archive, "ok.txt").as_deref(),
        Some("hello 世界")
    );
    assert_eq!(read_zip_file(&mut archive, "missing.txt"), None);
    assert_eq!(read_zip_file(&mut archive, "bad.bin"), None);
}

#[test]
fn decode_xml_and_html_entities_cover_all_supported_sequences() {
    let xml_in = "A &amp; B &lt;tag&gt; &quot;q&quot; &apos;s&apos; line1&#13;&#10;line2 中文";
    assert_eq!(
        decode_xml_entities(xml_in),
        "A & B <tag> \"q\" 's' line1\nline2 中文"
    );
    assert_eq!(decode_xml_entities("plain text"), "plain text");

    let html_in =
        "x&nbsp;y&#160;z &#39;a&#39; &#34;b&#34; &#38; &#60; &#62; &copy; &amp; &lt; &gt;";
    assert_eq!(
        decode_html_entities(html_in),
        "x y z 'a' \"b\" & < > © & < >"
    );
}

#[test]
fn extract_docx_markdown_renders_headings_lists_styles_and_tables() {
    let dir = TempDirGuard::new("docx-rich");
    let zp = dir.file_path("rich.docx");
    let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="heading"/></w:pPr>
      <w:r><w:t>小写标题</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="HeadingMain"/></w:pPr>
      <w:r><w:t>无数字标题</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>第二章 &amp; 序幕</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr>
      <w:r><w:t>列表一</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="listParagraph"/></w:pPr>
      <w:r><w:t>列表二</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>粗体</w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>斜体</w:t></w:r>
      <w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>粗斜</w:t></w:r>
      <w:r><w:rPr><w:b w:val="0"/><w:i w:val="false"/></w:rPr><w:t>普通一</w:t></w:r>
      <w:r><w:rPr><w:b w:val="false"/><w:i w:val="0"/></w:rPr><w:t xml:space="preserve">普通二 &lt;ok&gt;</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>   </w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr></w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>角色</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>阵营</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>林青</w:t></w:r></w:p></w:tc>
        <w:tc><w:p></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#;

    write_zip_file(&zp, &[("word/document.xml", doc_xml.as_bytes())]);
    let mut archive = open_zip_file(&zp);
    let md = extract_docx_markdown(&mut archive).expect("extract rich docx");

    assert!(md.contains("# 小写标题\n\n"), "{md}");
    assert!(md.contains("# 无数字标题\n\n"), "{md}");
    assert!(md.contains("## 第二章 & 序幕\n\n"), "{md}");
    assert!(md.contains("- 列表一\n"), "{md}");
    assert!(md.contains("- 列表二\n"), "{md}");
    assert!(
        md.contains("**粗体***斜体****粗斜***普通一普通二 <ok>\n\n"),
        "{md}"
    );
    assert!(
        md.contains("| 角色 | 阵营 |\n| --- | --- |\n| 林青 |  |\n\n"),
        "{md}"
    );
}

#[test]
fn extract_docx_markdown_handles_empty_missing_invalid_utf8_truncated_and_excess_entries() {
    let dir = TempDirGuard::new("docx-edges");

    // 1) 空文档回退占位文案
    let empty_zp = dir.file_path("empty.docx");
    write_zip_file(
        &empty_zp,
        &[(
            "word/document.xml",
            b"<w:document><w:body><w:p><w:r><w:t>   </w:t></w:r></w:p></w:body></w:document>",
        )],
    );
    let mut empty_arc = open_zip_file(&empty_zp);
    assert_eq!(
        extract_docx_markdown(&mut empty_arc).expect("empty docx"),
        "[Could not extract structured text from DOCX]"
    );

    // 2) 截断 XML / 未闭合标签与尾部 <w:t> 不应 panic
    let trunc_zp = dir.file_path("trunc.docx");
    write_zip_file(
        &trunc_zp,
        &[(
            "word/document.xml",
            b"<w:p><w:r><w:t>kept</w:t></w:r></w:p><w:p><w:t>dangling",
        )],
    );
    let mut trunc_arc = open_zip_file(&trunc_zp);
    let trunc_out = extract_docx_markdown(&mut trunc_arc).expect("truncated docx");
    assert!(trunc_out.contains("kept"), "{trunc_out}");

    let unclosed_tag_zp = dir.file_path("unclosed.docx");
    write_zip_file(
        &unclosed_tag_zp,
        &[("word/document.xml", b"<w:p><w:t>ok</w:t></w:p><w:unclosed")],
    );
    let mut unclosed_arc = open_zip_file(&unclosed_tag_zp);
    assert!(extract_docx_markdown(&mut unclosed_arc)
        .expect("unclosed tag")
        .contains("ok"));

    // 3) 缺失 word/document.xml
    let missing_zp = dir.file_path("missing.docx");
    write_zip_file(&missing_zp, &[("[Content_Types].xml", b"<Types/>")]);
    let mut missing_arc = open_zip_file(&missing_zp);
    let miss_err = extract_docx_markdown(&mut missing_arc).expect_err("missing document.xml");
    assert!(miss_err.contains("No document.xml found"), "{miss_err}");

    // 4) 非法 UTF-8
    let bad_utf8_zp = dir.file_path("bad_utf8.docx");
    write_zip_file(&bad_utf8_zp, &[("word/document.xml", b"\xff\xfe\xfd")]);
    let mut bad_utf8_arc = open_zip_file(&bad_utf8_zp);
    let utf8_err = extract_docx_markdown(&mut bad_utf8_arc).expect_err("invalid utf8 docx");
    assert!(utf8_err.contains("not valid UTF-8"), "{utf8_err}");

    // 5) 超过条目数上限
    let excess_zp = dir.file_path("excess.docx");
    write_excess_entry_zip(&excess_zp, MAX_ARCHIVE_TEXT_ENTRIES + 1);
    let mut excess_arc = open_zip_file(&excess_zp);
    let excess_err = extract_docx_markdown(&mut excess_arc).expect_err("excess entries");
    assert!(excess_err.contains("exceeding limit"), "{excess_err}");
}

#[test]
fn extract_pptx_markdown_sorts_slides_numerically_and_formats_paragraphs() {
    let dir = TempDirGuard::new("pptx-rich");
    let zp = dir.file_path("deck.pptx");

    let slide_empty =
        "<p:sld><a:p><a:t>   </a:t></a:p><a:p><a:t>unclosed</a:p><a:p><a:t</a:t></a:p></p:sld>";
    let slide1 = "<p:sld><a:p><a:r><a:t>开场标题</a:t></a:r></a:p></p:sld>";
    let slide2 = "<p:sld><a:p><a:t>第二页 &amp; 概述</a:t></a:p><a:p><a:t>要点一</a:t><a:t>合并</a:t></a:p><a:p><a:t>要点二 &lt;ok&gt;</a:t></a:p></p:sld>";
    let slide10 = "<p:sld><a:p><a:t>第十页总结</a:t></a:p><a:p><a:t>收尾</a:t></a:p></p:sld>";

    write_zip_file(
        &zp,
        &[
            ("ppt/presentation.xml", b"<p:presentation/>"),
            ("ppt/slides/_rels/slide1.xml.rels", b"<Relationships/>"),
            ("ppt/slides/slide10.xml", slide10.as_bytes()),
            ("ppt/slides/slide2.xml", slide2.as_bytes()),
            ("ppt/slides/slide1.xml", slide1.as_bytes()),
            ("ppt/slides/slideEmpty.xml", slide_empty.as_bytes()),
        ],
    );

    let mut archive = open_zip_file(&zp);
    let md = extract_pptx_markdown(&mut archive).expect("extract pptx");

    assert!(
        md.contains("## Slide 1\n\n\n## Slide 2\n\n**开场标题**"),
        "{md}"
    );
    assert!(
        md.contains("## Slide 3\n\n**第二页 & 概述**\n\n- 要点一合并\n- 要点二 <ok>\n"),
        "{md}"
    );
    assert!(
        md.contains("## Slide 4\n\n**第十页总结**\n\n- 收尾\n"),
        "{md}"
    );

    let pos_1 = md.find("开场标题").expect("slide 1");
    let pos_2 = md.find("第二页 & 概述").expect("slide 2");
    let pos_10 = md.find("第十页总结").expect("slide 10");
    assert!(
        pos_1 < pos_2 && pos_2 < pos_10,
        "numeric slide order violated: {md}"
    );
}

#[test]
fn extract_pptx_markdown_handles_no_slides_invalid_utf8_and_excess_entries() {
    let dir = TempDirGuard::new("pptx-edges");

    // 1) 无幻灯片回退占位文案
    let empty_zp = dir.file_path("empty.pptx");
    write_zip_file(&empty_zp, &[("ppt/presentation.xml", b"<p:presentation/>")]);
    let mut empty_arc = open_zip_file(&empty_zp);
    assert_eq!(
        extract_pptx_markdown(&mut empty_arc).expect("empty pptx"),
        "[Could not extract text from PPTX]"
    );

    // 2) 幻灯片包含非法 UTF-8
    let bad_zp = dir.file_path("bad.pptx");
    write_zip_file(&bad_zp, &[("ppt/slides/slide1.xml", b"\xff\xfe")]);
    let mut bad_arc = open_zip_file(&bad_zp);
    let err = extract_pptx_markdown(&mut bad_arc).expect_err("invalid utf8 slide");
    assert!(err.contains("not valid UTF-8"), "{err}");

    // 3) 超过条目数上限
    let excess_zp = dir.file_path("excess.pptx");
    write_excess_entry_zip(&excess_zp, MAX_ARCHIVE_TEXT_ENTRIES + 1);
    let mut excess_arc = open_zip_file(&excess_zp);
    let excess_err = extract_pptx_markdown(&mut excess_arc).expect_err("excess pptx entries");
    assert!(excess_err.contains("exceeding limit"), "{excess_err}");
}

#[test]
fn extract_odf_text_extracts_paragraphs_and_handles_empty_missing_invalid_and_excess() {
    let dir = TempDirGuard::new("odf");

    // 1) 正常 ODT/ODP content.xml
    let ok_zp = dir.file_path("ok.odt");
    let content_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content>
  <office:body>
    <text:p>第一段 &amp; 引用 &quot;测试&quot;</text:p>
    <text:p>   </text:p>
    <text:p>第二段 &lt;终章&gt;</text:p>
  </office:body>
</office:document-content>"#;
    write_zip_file(&ok_zp, &[("content.xml", content_xml.as_bytes())]);
    let mut ok_arc = open_zip_file(&ok_zp);
    let text = extract_odf_text(&mut ok_arc).expect("extract odf");
    assert_eq!(text, "第一段 & 引用 \"测试\"\n\n第二段 <终章>");

    // 2) 仅标签与空白的 content.xml 返回兜底文案
    let empty_zp = dir.file_path("empty.odp");
    write_zip_file(
        &empty_zp,
        &[(
            "content.xml",
            b"<office:document-content><office:body/></office:document-content>",
        )],
    );
    let mut empty_arc = open_zip_file(&empty_zp);
    assert_eq!(
        extract_odf_text(&mut empty_arc).expect("empty odf"),
        "[Could not extract text from this file]"
    );

    // 3) 缺失 content.xml
    let miss_zp = dir.file_path("missing.odt");
    write_zip_file(
        &miss_zp,
        &[("mimetype", b"application/vnd.oasis.opendocument.text")],
    );
    let mut miss_arc = open_zip_file(&miss_zp);
    let miss_err = extract_odf_text(&mut miss_arc).expect_err("missing content.xml");
    assert!(miss_err.contains("No content.xml found"), "{miss_err}");

    // 4) 非法 UTF-8 content.xml
    let bad_zp = dir.file_path("bad.odt");
    write_zip_file(&bad_zp, &[("content.xml", b"\xff\xfe")]);
    let mut bad_arc = open_zip_file(&bad_zp);
    let bad_err = extract_odf_text(&mut bad_arc).expect_err("invalid utf8 odf");
    assert!(bad_err.contains("not valid UTF-8"), "{bad_err}");

    // 5) 超过条目数上限
    let excess_zp = dir.file_path("excess.odt");
    write_excess_entry_zip(&excess_zp, MAX_ARCHIVE_TEXT_ENTRIES + 1);
    let mut excess_arc = open_zip_file(&excess_zp);
    let excess_err = extract_odf_text(&mut excess_arc).expect_err("excess odf entries");
    assert!(excess_err.contains("exceeding limit"), "{excess_err}");
}

#[test]
fn strip_html_script_style_handles_case_attributes_and_malformed_boundaries() {
    let html = "<p>A</p><SCRIPT type=\"module\">secret1()</SCRIPT   ><p>B</p><STYLE media=\"all\">.x{color:red}</STYLE ><p>C</p>";
    let stripped = strip_html_script_style(html);
    assert_eq!(stripped, "<p>A</p><p>B</p><p>C</p>");

    // 开标签缺失 '>'：按原样保留后半段，不 panic
    let unclosed_open = "before<script type=\"text/javascript\"";
    assert_eq!(strip_html_script_style(unclosed_open), unclosed_open);

    // 缺少闭合 </style>：按原样保留后半段，不 panic
    let missing_close = "head<style>body{margin:0}";
    assert_eq!(strip_html_script_style(missing_close), missing_close);

    // 闭合标签缺少 '>'：优雅截断结束，不 panic
    let truncated_close = "ok<script>drop()</script";
    assert_eq!(strip_html_script_style(truncated_close), "ok");
}

#[test]
fn extract_html_file_rejects_invalid_utf8_and_strips_rich_document() {
    let dir = TempDirGuard::new("html-file");

    let bad_path = dir.file_path("invalid.html");
    fs::write(&bad_path, b"\xff\xfe\x00").expect("write invalid utf8 html");
    let err = extract_html_file(bad_path.to_str().expect("path str"))
        .expect_err("invalid utf-8 html must error");
    assert!(err.contains("Failed to read HTML file"), "{err}");

    let rich_path = dir.file_path("rich.html");
    fs::write(
        &rich_path,
        "<HTML><HEAD><STYLE>p{}</STYLE></HEAD><BODY><H1>Title</H1><SECTION><BLOCKQUOTE>Quote&#160;&#39;x&#39;</BLOCKQUOTE></SECTION><UL><LI>One</LI><LI>Two</LI></UL><SCRIPT>bad()</SCRIPT></BODY></HTML>",
    )
    .expect("write rich html");
    let out = extract_html_file(rich_path.to_str().expect("path str")).expect("extract rich html");
    assert!(out.contains("Title"), "{out}");
    assert!(out.contains("Quote 'x'"), "{out}");
    assert!(out.contains("One"), "{out}");
    assert!(out.contains("Two"), "{out}");
    assert!(!out.contains("bad()"), "{out}");
    assert!(!out.contains("p{}"), "{out}");
}

#[test]
fn extract_xhtml_text_and_is_block_tag_break_cover_all_tags_and_boundaries() {
    // 直接覆盖 is_block_tag_break 全分支
    assert!(is_block_tag_break(true, "br"));
    assert!(!is_block_tag_break(false, "br"));
    for tag in [
        "p",
        "div",
        "li",
        "ul",
        "ol",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "tr",
        "table",
        "section",
        "blockquote",
    ] {
        assert!(is_block_tag_break(false, tag), "expected break for {tag}");
        assert!(
            !is_block_tag_break(true, tag),
            "expected no break when open=true for {tag}"
        );
    }
    for inline in ["span", "b", "em", "a", ""] {
        assert!(!is_block_tag_break(false, inline));
        assert!(!is_block_tag_break(true, inline));
    }

    // 折叠连续换行（循环内 while out.ends_with('\n') 与 结尾 pending_newline 分支）
    assert_eq!(extract_xhtml_text("<p>A\n\n</p><p>B</p>"), "A\nB");
    assert_eq!(extract_xhtml_text("<p>A\n\n</p><p>"), "A\n");
    assert_eq!(extract_xhtml_text("A</br>B"), "A\nB");
    assert_eq!(extract_xhtml_text("<p></p>"), "");
    assert_eq!(extract_xhtml_text("<p>A</p>tail"), "Atail");
    assert_eq!(extract_xhtml_text("<P>One</P><DIV>Two</DIV>"), "One\nTwo");
    // 末尾未闭合标签不 panic
    assert_eq!(extract_xhtml_text("<p>Keep</p><span class=\"x\""), "Keep");
}

#[test]
fn epub_find_opf_path_and_spine_order_cover_valid_edge_and_malformed_xml() {
    // 首个含 full-path 的 rootfile 生效，后续忽略
    let container = r#"<container>
  <rootfiles>
    <rootfile media-type="application/oebps-package+xml"/>
    <rootfile full-path='OEBPS/first.opf' media-type="application/oebps-package+xml"/>
    <rootfile full-path="OEBPS/second.opf"/>
  </rootfiles>
</container>"#;
    assert_eq!(
        epub_find_opf_path(container).as_deref(),
        Some("OEBPS/first.opf")
    );
    assert_eq!(epub_find_opf_path("<container></container>"), None);

    // spine 顺序覆盖 manifest 顺序，缺失属性与未知 idref 静默跳过
    let opf = r#"<package>
  <manifest>
    <item id="c1" href="Text/ch1.xhtml"/>
    <item id="c2" href="Text/ch2.xhtml"/>
    <item id="broken_no_href"/>
    <item href="Text/no_id.xhtml"/>
  </manifest>
  <spine>
    <itemref idref="c2"/>
    <itemref idref="unknown"/>
    <itemref/>
    <itemref idref="c1"/>
  </spine>
</package>"#;
    assert_eq!(
        epub_spine_order(opf),
        vec![
            ("c2".to_string(), "Text/ch2.xhtml".to_string()),
            ("c1".to_string(), "Text/ch1.xhtml".to_string()),
        ]
    );
    assert!(epub_spine_order("<package><manifest/></package>").is_empty());
}

#[test]
fn epub_sorted_content_paths_filters_meta_inf_and_sorts_deterministically() {
    let dir = TempDirGuard::new("epub-sorted");
    let zp = dir.file_path("book.epub");
    write_zip_file(
        &zp,
        &[
            ("META-INF/container.xml", b"<container/>"),
            ("META-INF/ignored.xhtml", b"<p>meta</p>"),
            ("OEBPS/style.css", b"body{}"),
            ("OEBPS/ch2.xhtml", b"<p>2</p>"),
            ("OEBPS/ch1.HTML", b"<p>1</p>"),
            ("OEBPS/ch0.html", b"<p>0</p>"),
        ],
    );
    let mut archive = open_zip_file(&zp);
    assert_eq!(
        epub_sorted_content_paths(&mut archive),
        vec![
            "OEBPS/ch0.html".to_string(),
            "OEBPS/ch1.HTML".to_string(),
            "OEBPS/ch2.xhtml".to_string(),
        ]
    );
}

#[test]
fn resolve_opf_relative_and_normalize_archive_path_cover_root_dot_and_parent() {
    assert_eq!(
        resolve_opf_relative("content.opf", "ch1.xhtml"),
        "ch1.xhtml"
    );
    assert_eq!(
        resolve_opf_relative("OEBPS/pkg/content.opf", "./../Text/ch1.xhtml"),
        "OEBPS/Text/ch1.xhtml"
    );
    assert_eq!(normalize_archive_path(""), "");
    assert_eq!(normalize_archive_path("./a//b/./c/"), "a/b/c");
    assert_eq!(normalize_archive_path("a/b/../c"), "a/c");
    assert_eq!(
        normalize_archive_path("../../top/file.xhtml"),
        "top/file.xhtml"
    );
    assert_eq!(normalize_archive_path("/leading/slash"), "leading/slash");
}

#[test]
fn each_xml_tag_and_xml_attr_value_cover_case_quotes_spaces_and_malformed_inputs() {
    let xml = "<Item id=\"1\"/><ITEM id='2'></item><other id=\"x\"/><><></><item id=\"3\"";
    let mut captured = Vec::new();
    each_xml_tag(xml, "item", |frag| captured.push(frag.to_string()));
    assert_eq!(
        captured,
        vec![
            "Item id=\"1\"/".to_string(),
            "ITEM id='2'".to_string(),
            "/item".to_string(),
            "item id=\"3\"".to_string(),
        ]
    );

    assert_eq!(
        xml_attr_value("item id = \"c1\" href='Text/a.xhtml'", "id").as_deref(),
        Some("c1")
    );
    assert_eq!(
        xml_attr_value("item id = \"c1\" href='Text/a.xhtml'", "href").as_deref(),
        Some("Text/a.xhtml")
    );
    assert_eq!(xml_attr_value("item other=\"1\"", "id"), None);
    assert_eq!(xml_attr_value("item id other=\"1\"", "id"), None);
    assert_eq!(xml_attr_value("item id=unquoted", "id"), None);
    assert_eq!(xml_attr_value("item id=", "id"), None);
    assert_eq!(xml_attr_value("item id=\"unclosed", "id"), None);
}

#[test]
fn extract_docx_markdown_preserves_multi_paragraph_table_cells_and_line_breaks() {
    let dir = TempDirGuard::new("docx-multi-p-cell");
    let zp = dir.file_path("table.docx");
    let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>行一</w:t><w:br/><w:t>行二</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>列一</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>列二</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:p><w:r><w:t>第一段</w:t></w:r></w:p>
          <w:p><w:r><w:t>第二段</w:t></w:r></w:p>
          <w:p><w:r><w:t>第三段</w:t><w:br/><w:t>折行</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:p><w:r><w:t>单段</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#;

    write_zip_file(&zp, &[("word/document.xml", doc_xml.as_bytes())]);
    let mut archive = open_zip_file(&zp);
    let md = extract_docx_markdown(&mut archive).expect("extract multi-p table docx");

    assert!(md.contains("行一\n行二\n\n"), "{md}");
    assert!(
        md.contains("| 第一段<br>第二段<br>第三段<br>折行 | 单段 |"),
        "{md}"
    );
}

#[test]
fn decode_plain_text_and_xhtml_bytes_cover_boms_declared_charsets_and_gb18030() {
    // UTF-32 LE BOM（含合法汉字与尾部不足 4 字节余数 -> 替换字符）
    let mut utf32_le = vec![0xFF, 0xFE, 0x00, 0x00];
    utf32_le.extend_from_slice(&('中' as u32).to_le_bytes());
    utf32_le.extend_from_slice(&[0x01, 0x02]);
    assert_eq!(decode_plain_text_bytes(utf32_le), "中\u{FFFD}");

    // UTF-32 BE BOM（含非法码点 0xD800 -> 替换字符）
    let mut utf32_be = vec![0x00, 0x00, 0xFE, 0xFF];
    utf32_be.extend_from_slice(&('文' as u32).to_be_bytes());
    utf32_be.extend_from_slice(&0x0000_D800u32.to_be_bytes());
    assert_eq!(decode_plain_text_bytes(utf32_be), "文\u{FFFD}");

    // UTF-8 BOM 正常文本 + UTF-8 BOM 非法尾字节回退 GB18030
    let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
    utf8_bom.extend_from_slice("序章".as_bytes());
    assert_eq!(decode_plain_text_bytes(utf8_bom), "序章");

    let (gbk_body, _, _) = encoding_rs::GB18030.encode("正文");
    let mut utf8_bom_bad_tail = vec![0xEF, 0xBB, 0xBF];
    utf8_bom_bad_tail.extend_from_slice(&gbk_body);
    assert_eq!(decode_plain_text_bytes(utf8_bom_bad_tail), "正文");

    // UTF-16 LE / BE BOM
    let mut utf16_le = vec![0xFF, 0xFE];
    for u in "剑起".encode_utf16() {
        utf16_le.extend_from_slice(&u.to_le_bytes());
    }
    assert_eq!(decode_plain_text_bytes(utf16_le.clone()), "剑起");

    let mut utf16_be = vec![0xFE, 0xFF];
    for u in "霜寒".encode_utf16() {
        utf16_be.extend_from_slice(&u.to_be_bytes());
    }
    assert_eq!(decode_plain_text_bytes(utf16_be), "霜寒");

    // 无 BOM UTF-8 与 GB18030 回退
    assert_eq!(decode_plain_text_bytes("长夜".as_bytes().to_vec()), "长夜");
    assert_eq!(decode_plain_text_bytes(gbk_body.into_owned()), "正文");

    // decode_xhtml_or_xml_bytes：BOM / XML encoding="gbk" / HTML charset='gb18030' / utf-8 / 未知与空编码
    assert_eq!(decode_xhtml_or_xml_bytes(utf16_le), "剑起");

    let (xml_gbk, _, _) =
        encoding_rs::GBK.encode("<?xml version=\"1.0\" encoding=\"gbk\"?><p>古道西风</p>");
    assert!(decode_xhtml_or_xml_bytes(xml_gbk.into_owned()).contains("古道西风"));

    let (html_gb18030, _, _) = encoding_rs::GB18030
        .encode("<meta http-equiv=\"Content-Type\" content=\"text/html; charset='gb18030'\"><p>秋水长天</p>");
    assert!(decode_xhtml_or_xml_bytes(html_gb18030.into_owned()).contains("秋水长天"));

    assert!(decode_xhtml_or_xml_bytes(
        b"<?xml version=\"1.0\" encoding=\"utf-8\"?><p>UTF8</p>".to_vec()
    )
    .contains("UTF8"));
    assert!(
        decode_xhtml_or_xml_bytes(b"<meta charset=\"unknown-x-999\"><p>Fallback</p>".to_vec())
            .contains("Fallback")
    );
    assert!(
        decode_xhtml_or_xml_bytes(b"<meta charset=\"\"><p>EmptyLabel</p>".to_vec())
            .contains("EmptyLabel")
    );

    // read_zip_bytes_with_budget 保留原始非 UTF-8 字节
    let dir = TempDirGuard::new("raw-zip-bytes");
    let zp = dir.file_path("raw.zip");
    let (raw_gbk, _, _) = encoding_rs::GBK.encode("非UTF8原始字节");
    write_zip_file(&zp, &[("gbk.xhtml", raw_gbk.as_ref())]);
    let mut archive = open_zip_file(&zp);
    let mut total = 0u64;
    let raw = read_zip_bytes_with_budget(&mut archive, "gbk.xhtml", 1024, &mut total, 2048)
        .expect("raw bytes ok")
        .expect("entry present");
    assert_eq!(raw, raw_gbk.as_ref());
    assert_eq!(total, raw_gbk.len() as u64);
}
