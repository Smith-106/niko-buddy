use super::*;
use std::fs;
use std::io::{Cursor, Seek, SeekFrom, Write};

struct FailingWriter {
    inner: Cursor<Vec<u8>>,
    writes: usize,
    fail_at: usize,
    failed: bool,
}

impl FailingWriter {
    fn new(fail_at: usize) -> Self {
        Self {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at,
            failed: false,
        }
    }
}

impl Write for FailingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let idx = self.writes;
        self.writes += 1;
        if self.failed || idx >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other(format!(
                "injected docx write failure {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected seek fail"));
        }
        self.inner.seek(pos)
    }
}

#[test]
fn pack_into_propagates_every_write_failure_including_large_deflate_flush() {
    // 构造不可压缩大段正文，确保 Deflate 编码器在 write_all 内部触发底层 Write。
    let mut seed: u32 = 0x1234_5678;
    let mut big_text = String::with_capacity(90_000);
    for _ in 0..90_000 {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let ch = (b'a' + ((seed >> 24) % 26) as u8) as char;
        big_text.push(ch);
    }

    let mut doc = OoxmlDocument::new();
    doc.add_paragraph(DocxParagraph::new().add_run(DocxRun::new(big_text)));

    let mut saw_pack_err = false;
    let mut saw_write_err = false;
    let mut saw_finish_err = false;
    let mut succeeded = false;
    for fail_at in 0..256 {
        let mut w = FailingWriter::new(fail_at);
        match doc.pack_into(&mut w) {
            Err(err) => {
                if err.contains("failed to pack docx entry") {
                    saw_pack_err = true;
                } else if err.contains("failed to write docx entry") {
                    saw_write_err = true;
                } else if err.contains("failed to finalize docx zip") {
                    saw_finish_err = true;
                } else {
                    panic!("unexpected docx error: {err}");
                }
            }
            Ok(()) => {
                succeeded = true;
                break;
            }
        }
    }
    assert!(saw_pack_err, "expected pack entry failure");
    assert!(saw_write_err, "expected write entry failure");
    assert!(saw_finish_err, "expected finalize zip failure");
    assert!(succeeded, "expected eventual success");
}

#[test]
fn render_document_xml_handles_page_break_without_style_and_italic_only_run() {
    let mut doc = OoxmlDocument::new();
    doc.add_paragraph(
        DocxParagraph::new()
            .page_break_before(true)
            .add_run(DocxRun::new("仅斜体").italic(true)),
    );
    let xml = doc.render_document_xml();
    assert!(xml.contains("<w:pPr><w:pageBreakBefore/></w:pPr>"));
    assert!(!xml.contains("<w:pStyle"));
    assert!(xml.contains("<w:rPr><w:i/><w:iCs/></w:rPr>"));
    assert!(!xml.contains("<w:b/>"));
}

#[test]
fn split_body_paragraphs_keeps_all_closers_and_trailing_tail() {
    let mut body = String::new();
    for _ in 0..14 {
        body.push_str(
            "这是一段超过五十个字符的长句子用来验证闭引号前瞻不会把引号拆到下一段开头位置。\"』”",
        );
    }
    body.push_str("结尾没有句号的一段尾巴");
    assert!(body.chars().count() > 500);

    let paras = split_body_paragraphs(&body);
    assert!(paras.len() >= 2, "got {} paragraphs", paras.len());
    for p in &paras {
        assert!(
            !p.starts_with('"') && !p.starts_with('”') && !p.starts_with('』'),
            "unexpected leading closer: {p}"
        );
    }
    assert_eq!(
        paras.last().map(String::as_str),
        Some("结尾没有句号的一段尾巴")
    );
}

#[test]
fn build_and_write_docx_reports_parent_file_and_dir_target_errors() {
    let base = std::env::temp_dir().join(format!("niko-docx-w3c2-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    let chapters = vec![NovelChapter {
        title: "第一章".to_string(),
        body: "正文".to_string(),
    }];

    let blocking = base.join("parent-file");
    fs::write(&blocking, b"x").unwrap();
    let err_parent = build_and_write_docx(
        &chapters,
        &blocking.join("out.docx").to_string_lossy(),
        None,
    )
    .expect_err("file as parent must fail");
    assert!(
        err_parent.contains("failed to create docx parent directory")
            || err_parent.contains("failed to create docx file")
            || err_parent.contains("failed to inspect path"),
        "unexpected err: {err_parent}"
    );

    let dir_target = base.join("dir.docx");
    fs::create_dir_all(&dir_target).unwrap();
    let err_dir = build_and_write_docx(&chapters, &dir_target.to_string_lossy(), None)
        .expect_err("dir as target must fail");
    assert!(err_dir.contains("failed to create docx file"), "{err_dir}");

    let _ = fs::remove_dir_all(&base);
}
