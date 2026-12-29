// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Novel DOCX export via pure-Rust ECMA-376 OOXML over `zip` 9.x.
//!
//! Exposed as `export_novel_docx`: takes a list of `{ title, body }` chapters
//! (ordered) plus a destination path, builds a `.docx` (`[Content_Types].xml`,
//! `_rels/.rels`, `word/document.xml`, `word/styles.xml`,
//! `word/_rels/document.xml.rels`) with Heading1 titles, CJK serif typography
//! (`Noto Serif CJK SC` / `SimSun`), chapter page breaks, and body paragraphs
//! split on blank-line boundaries, and writes it atomically to disk.
//!
//! Design notes:
//! * Zero `docx-rs` dependency — eliminates legacy transitive `zip` crates.
//! * Strict XML 1.0 character filtering & escaping (`&`, `<`, `>`, `"`, `'`,
//!   plus stripping illegal control chars and non-characters).
//! * Markdown frontmatter / inline markup is preserved as plain text so the
//!   exported Word document matches what the author wrote. The frontend is the
//!   authority on which chapters are `final`; this command trusts the caller's
//!   selection.

use std::io::{Cursor, Seek, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::err_ctx::ResultCtxExt;

/// A single chapter to export: `title` becomes a Heading1 paragraph, `body` is
/// split on blank lines into body paragraphs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NovelChapter {
    pub title: String,
    pub body: String,
}

/// Result of a DOCX export operation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxExportResult {
    pub success: bool,
    pub exported_path: String,
    pub chapter_count: usize,
    pub message: String,
}

// ── Pure-Rust OOXML Builder ────────────────────────────────────────────────

const CONTENT_TYPES_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    "\n",
    r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">"#,
    "\n",
    r#"  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>"#,
    "\n",
    r#"  <Default Extension="xml" ContentType="application/xml"/>"#,
    "\n",
    r#"  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>"#,
    "\n",
    r#"  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>"#,
    "\n",
    r#"</Types>"#,
    "\n"
);

const ROOT_RELS_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    "\n",
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    "\n",
    r#"  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>"#,
    "\n",
    r#"</Relationships>"#,
    "\n"
);

const DOCUMENT_RELS_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    "\n",
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    "\n",
    r#"  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>"#,
    "\n",
    r#"</Relationships>"#,
    "\n"
);

const STYLES_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    "\n",
    r#"<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">"#,
    "\n",
    r#"  <w:docDefaults>"#,
    "\n",
    r#"    <w:rPrDefault>"#,
    "\n",
    r#"      <w:rPr>"#,
    "\n",
    r#"        <w:rFonts w:ascii="Noto Serif CJK SC" w:hAnsi="Noto Serif CJK SC" w:eastAsia="SimSun" w:cs="SimSun"/>"#,
    "\n",
    r#"        <w:sz w:val="24"/>"#,
    "\n",
    r#"        <w:szCs w:val="24"/>"#,
    "\n",
    r#"        <w:lang w:val="en-US" w:eastAsia="zh-CN"/>"#,
    "\n",
    r#"      </w:rPr>"#,
    "\n",
    r#"    </w:rPrDefault>"#,
    "\n",
    r#"    <w:pPrDefault>"#,
    "\n",
    r#"      <w:pPr>"#,
    "\n",
    r#"        <w:spacing w:after="160" w:line="360" w:lineRule="auto"/>"#,
    "\n",
    r#"      </w:pPr>"#,
    "\n",
    r#"    </w:pPrDefault>"#,
    "\n",
    r#"  </w:docDefaults>"#,
    "\n",
    r#"  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">"#,
    "\n",
    r#"    <w:name w:val="Normal"/>"#,
    "\n",
    r#"    <w:qFormat/>"#,
    "\n",
    r#"    <w:pPr>"#,
    "\n",
    r#"      <w:ind w:firstLineChars="200" w:firstLine="480"/>"#,
    "\n",
    r#"    </w:pPr>"#,
    "\n",
    r#"  </w:style>"#,
    "\n",
    r#"  <w:style w:type="paragraph" w:styleId="Heading1">"#,
    "\n",
    r#"    <w:name w:val="heading 1"/>"#,
    "\n",
    r#"    <w:basedOn w:val="Normal"/>"#,
    "\n",
    r#"    <w:next w:val="Normal"/>"#,
    "\n",
    r#"    <w:qFormat/>"#,
    "\n",
    r#"    <w:pPr>"#,
    "\n",
    r#"      <w:keepNext/>"#,
    "\n",
    r#"      <w:keepLines/>"#,
    "\n",
    r#"      <w:spacing w:before="360" w:after="240"/>"#,
    "\n",
    r#"      <w:ind w:firstLineChars="0" w:firstLine="0"/>"#,
    "\n",
    r#"      <w:outlineLvl w:val="0"/>"#,
    "\n",
    r#"    </w:pPr>"#,
    "\n",
    r#"    <w:rPr>"#,
    "\n",
    r#"      <w:rFonts w:ascii="Noto Serif CJK SC" w:hAnsi="Noto Serif CJK SC" w:eastAsia="SimSun" w:cs="SimSun"/>"#,
    "\n",
    r#"      <w:b/>"#,
    "\n",
    r#"      <w:bCs/>"#,
    "\n",
    r#"      <w:sz w:val="36"/>"#,
    "\n",
    r#"      <w:szCs w:val="36"/>"#,
    "\n",
    r#"    </w:rPr>"#,
    "\n",
    r#"  </w:style>"#,
    "\n",
    r#"</w:styles>"#,
    "\n"
);

fn write_zip_entry<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    name: &str,
    opts: SimpleFileOptions,
    payload: &[u8],
) -> Result<(), String> {
    zip.start_file(name, opts)
        .ctx_quoted("failed to pack docx entry", name)?;
    zip.write_all(payload)
        .ctx_quoted("failed to write docx entry", name)?;
    Ok(())
}

#[inline]
fn is_valid_xml10_char(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x09 | 0x0A | 0x0D | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF
    )
}

fn xml_escape_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if !is_valid_xml10_char(ch) {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[derive(Debug, Clone)]
struct DocxRun {
    text: String,
    bold: bool,
    italic: bool,
}

impl DocxRun {
    fn new(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            bold: false,
            italic: false,
        }
    }

    fn bold(mut self, enabled: bool) -> Self {
        self.bold = enabled;
        self
    }

    #[cfg(test)]
    fn italic(mut self, enabled: bool) -> Self {
        self.italic = enabled;
        self
    }
}

#[derive(Debug, Clone, Default)]
struct DocxParagraph {
    style: Option<String>,
    page_break_before: bool,
    explicit_page_break: bool,
    runs: Vec<DocxRun>,
}

impl DocxParagraph {
    fn new() -> Self {
        Self::default()
    }

    fn style(mut self, style_id: impl Into<String>) -> Self {
        self.style = Some(style_id.into());
        self
    }

    fn page_break_before(mut self, enabled: bool) -> Self {
        self.page_break_before = enabled;
        self
    }

    fn add_run(mut self, run: DocxRun) -> Self {
        self.runs.push(run);
        self
    }

    #[cfg(test)]
    fn page_break() -> Self {
        Self {
            explicit_page_break: true,
            ..Self::default()
        }
    }
}

#[derive(Debug, Default)]
struct OoxmlDocument {
    paragraphs: Vec<DocxParagraph>,
}

impl OoxmlDocument {
    fn new() -> Self {
        Self::default()
    }

    fn add_paragraph(&mut self, paragraph: DocxParagraph) {
        self.paragraphs.push(paragraph);
    }

    #[cfg(test)]
    fn add_page_break(&mut self) {
        self.paragraphs.push(DocxParagraph::page_break());
    }

    fn render_document_xml(&self) -> String {
        let mut xml = String::with_capacity(1024 + self.paragraphs.len() * 96);
        xml.push_str(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#);
        xml.push('\n');
        xml.push_str(
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">"#,
        );
        xml.push_str("\n  <w:body>\n");

        for para in &self.paragraphs {
            xml.push_str("    <w:p>");
            if para.style.is_some() || para.page_break_before {
                xml.push_str("<w:pPr>");
                if let Some(ref style_id) = para.style {
                    xml.push_str(r#"<w:pStyle w:val=""#);
                    xml.push_str(&xml_escape_text(style_id));
                    xml.push_str(r#""/>"#);
                }
                if para.page_break_before {
                    xml.push_str("<w:pageBreakBefore/>");
                }
                xml.push_str("</w:pPr>");
            }

            if para.explicit_page_break {
                xml.push_str(r#"<w:r><w:br w:type="page"/></w:r>"#);
            } else {
                for run in &para.runs {
                    xml.push_str("<w:r>");
                    if run.bold || run.italic {
                        xml.push_str("<w:rPr>");
                        if run.bold {
                            xml.push_str("<w:b/><w:bCs/>");
                        }
                        if run.italic {
                            xml.push_str("<w:i/><w:iCs/>");
                        }
                        xml.push_str("</w:rPr>");
                    }
                    xml.push_str(r#"<w:t xml:space="preserve">"#);
                    xml.push_str(&xml_escape_text(&run.text));
                    xml.push_str("</w:t></w:r>");
                }
            }
            xml.push_str("</w:p>\n");
        }

        xml.push_str(
            r#"    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>"#,
        );
        xml.push_str("\n  </w:body>\n</w:document>\n");
        xml
    }

    fn pack_into<W: Write + Seek>(&self, writer: W) -> Result<(), String> {
        let document_xml = self.render_document_xml();
        let mut zip = ZipWriter::new(writer);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        let entries: [(&str, &[u8]); 5] = [
            ("[Content_Types].xml", CONTENT_TYPES_XML.as_bytes()),
            ("_rels/.rels", ROOT_RELS_XML.as_bytes()),
            ("word/document.xml", document_xml.as_bytes()),
            ("word/styles.xml", STYLES_XML.as_bytes()),
            ("word/_rels/document.xml.rels", DOCUMENT_RELS_XML.as_bytes()),
        ];

        for (name, payload) in entries {
            write_zip_entry(&mut zip, name, opts, payload)?;
        }

        zip.finish().ctx("failed to finalize docx zip")?;
        Ok(())
    }

    fn pack_to_bytes(&self) -> Result<Vec<u8>, String> {
        let mut cursor = Cursor::new(Vec::new());
        self.pack_into(&mut cursor)?;
        Ok(cursor.into_inner())
    }
}

/// Build the `.docx` from ordered chapters and write it to `export_path`.
///
/// Returns `DocxExportResult` mirroring the shape of the existing Markdown
/// exporter so the frontend can treat them uniformly.
/// 正文分段（docx/epub 共用）：先按空行切；若整章只切出 1 段且超长
/// （中文稿常见“一段到底”），再按中文句读兜底切分，避免
/// Word/阅读器里出现单个超大段落（上游评审：编辑 E4 docx 塌段问题）。
///
/// 切点规则（F15）：切点集仅 `。？！` —— `…` 不再是切点（中文省略号恒成对
/// `……`，落刀会拆散）；`\n` 已在上游归一化为空格，不列为切点；
/// 切点后紧随的闭引号 `"`/`”`/`』` 归入本段（`。”` 不断裂）。
pub(crate) fn split_body_paragraphs(body: &str) -> Vec<String> {
    const LONG_SINGLE_PARA_CHARS: usize = 500;
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut paras: Vec<String> = trimmed
        .split("\n\n")
        .map(|p| p.trim().replace('\n', " "))
        .filter(|p| !p.is_empty())
        .collect();
    if paras.len() == 1 && paras[0].chars().count() > LONG_SINGLE_PARA_CHARS {
        let single = std::mem::take(&mut paras);
        let text = &single[0];
        let mut buf = String::new();
        // F15：索引遍历以支持闭引号前瞻（`…`/`\n` 移出切点集，见上）。
        const CLOSERS: [char; 3] = ['"', '”', '』'];
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            buf.push(ch);
            if matches!(ch, '。' | '？' | '！') && buf.chars().count() >= 50 {
                let mut j = i + 1;
                while j < chars.len() && CLOSERS.contains(&chars[j]) {
                    buf.push(chars[j]);
                    j += 1;
                }
                i = j - 1;
                let cut = buf.trim().to_string();
                if !cut.is_empty() {
                    paras.push(cut);
                }
                buf = String::new();
            }
            i += 1;
        }
        let tail = buf.trim().to_string();
        if !tail.is_empty() {
            paras.push(tail);
        }
        if paras.is_empty() {
            paras = single;
        }
    }
    paras
}

fn build_and_write_docx(
    chapters: &[NovelChapter],
    export_path: &str,
    progress: Option<&dyn Fn(usize, usize)>,
) -> Result<DocxExportResult, String> {
    if export_path.trim().is_empty() {
        return Err("export_path must not be empty".to_string());
    }
    let target = Path::new(export_path);
    crate::pdf_export::assert_standalone_export_path_safe(target)?;

    let mut doc = OoxmlDocument::new();
    let count = chapters.len();

    for (index, chapter) in chapters.iter().enumerate() {
        // Heading1 so Word's navigation pane and TOC work out of the box;
        // chapters after the first start cleanly on a new page.
        let heading = DocxParagraph::new()
            .style("Heading1")
            .page_break_before(index > 0)
            .add_run(DocxRun::new(&chapter.title).bold(true));
        doc.add_paragraph(heading);

        // Split body on blank-line boundaries into paragraphs; a paragraph
        // with no blank-line separator (e.g. a single scene) becomes one
        // paragraph. Leading/trailing whitespace is trimmed per paragraph.
        for collapsed in split_body_paragraphs(&chapter.body) {
            let body = DocxParagraph::new().add_run(DocxRun::new(collapsed));
            doc.add_paragraph(body);
        }
        // P1-11：构建侧分片进度，每完成一章上报。
        if let Some(report) = progress {
            report(index + 1, count);
        }
    }

    let bytes = doc.pack_to_bytes()?;

    {
        let _mutation = crate::commands::fs::lock_file_mutations()?;
        crate::pdf_export::assert_standalone_export_path_safe(target)?;
        crate::fs_scope::assert_path(target, crate::fs_scope::Access::Write)?;
        if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).ctx("failed to create docx parent directory")?;
        }
        crate::commands::fs::write_atomic_physical_bytes(target, &bytes)
            .ctx("failed to create docx file")?;
    }

    Ok(DocxExportResult {
        success: true,
        exported_path: export_path.to_string(),
        chapter_count: count,
        message: format!("exported {count} chapters to {export_path}"),
    })
}

/// Progress payload emitted as the `docx-export-progress` event while
/// exporting (audit ③-4). `current` is 1-based, `total` is the chapter count.
#[derive(Debug, Clone, Serialize)]
struct DocxExportProgress {
    current: usize,
    total: usize,
}

/// Build a `.docx` from ordered chapters and write it to `export_path`,
/// emitting `docx-export-progress` {current, total} per chapter so the
/// settings page can render a progress bar for large books.
#[tauri::command]
pub async fn export_novel_docx<R: tauri::Runtime>(
    app: AppHandle<R>,
    chapters: Vec<NovelChapter>,
    export_path: String,
) -> Result<DocxExportResult, String> {
    crate::panic_guard::run_guarded_async("export_novel_docx", async move {
        crate::app_lock::require_unlocked_async().await?;
        if !export_path.trim().is_empty() {
            crate::fs_scope::assert_path(Path::new(&export_path), crate::fs_scope::Access::Write)?;
        }
        // P1-11：同步大构建搬入 spawn_blocking，不再阻塞 async worker；
        // 进度由构建侧按章上报，转为真实分片进度（命令签名/事件名/载荷不变）。
        // PERF-B3：65ms 时间窗节流进度事件，首章/末章必发，避免大书数百章高频跨进程 emit 洪峰。
        let app_task = app.clone();
        crate::panic_guard::run_guarded_blocking("export_novel_docx", move || {
            let last_emit = std::cell::Cell::new(None::<std::time::Instant>);
            let report = |current: usize, total: usize| {
                let now = std::time::Instant::now();
                let is_edge = current <= 1 || total == 0 || current >= total;
                let due = match last_emit.get() {
                    None => true,
                    Some(prev) => now.duration_since(prev) >= std::time::Duration::from_millis(65),
                };
                if is_edge || due {
                    last_emit.set(Some(now));
                    let _ = app_task.emit(
                        "docx-export-progress",
                        DocxExportProgress { current, total },
                    );
                }
            };
            build_and_write_docx(&chapters, &export_path, Some(&report))
        })
        .await
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::io::Read;
    use zip::ZipArchive;

    fn read_docx_entries(bytes: &[u8]) -> BTreeMap<String, String> {
        let mut archive = ZipArchive::new(Cursor::new(bytes)).expect("valid zip archive");
        let mut map = BTreeMap::new();
        for i in 0..archive.len() {
            let mut file = archive.by_index(i).expect("zip entry");
            let mut content = String::new();
            file.read_to_string(&mut content).expect("utf-8 xml entry");
            map.insert(
                file.name().expect("valid zip entry name").to_string(),
                content,
            );
        }
        map
    }

    fn assert_xml_well_formed(name: &str, xml: &str) {
        let mut reader = quick_xml::Reader::from_str(xml);
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(quick_xml::events::Event::Eof) => break,
                Ok(_) => buf.clear(),
                Err(err) => panic!("malformed XML in '{name}': {err}\n{xml}"),
            }
        }
    }

    fn chapters_fixture() -> Vec<NovelChapter> {
        vec![
            NovelChapter {
                title: "第一章 开端".to_string(),
                body: "雨停了。\n\n他推开门。\n\n光透了进来。".to_string(),
            },
            NovelChapter {
                title: "第二章 远行".to_string(),
                body: "风很大。\n\n路很长。".to_string(),
            },
        ]
    }

    #[tokio::test]
    async fn export_novel_docx_writes_valid_docx_bytes() {
        let dir = std::env::temp_dir();
        let path = dir.join("niko_buddy_docx_test.docx");
        let path_str = path.to_string_lossy().to_string();

        let result = build_and_write_docx(&chapters_fixture(), &path_str, None)
            .expect("export should succeed");
        assert!(result.success);
        assert_eq!(result.chapter_count, 2);
        assert_eq!(result.exported_path, path_str);

        // 契约核验：camelCase 序列化为 exportedPath（与 EpubExportResult 统一）
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(
            json.get("exportedPath").and_then(|v| v.as_str()),
            Some(path_str.as_str())
        );
        assert!(json.get("exportPath").is_none());

        // Verify the file is a valid zip (DOCX is a zip container).
        let bytes = std::fs::read(&path).expect("file should exist");
        assert!(bytes.len() > 100, "docx should have non-trivial size");
        // ZIP local-file magic signature.
        assert_eq!(&bytes[0..2], b"PK", "docx must be a zip container");

        let entries = read_docx_entries(&bytes);
        for required in [
            "[Content_Types].xml",
            "_rels/.rels",
            "word/document.xml",
            "word/styles.xml",
            "word/_rels/document.xml.rels",
        ] {
            assert!(
                entries.contains_key(required),
                "missing required OOXML entry: {required}"
            );
            let xml = &entries[required];
            assert_xml_well_formed(required, xml);
        }
        assert!(entries["word/styles.xml"].contains("SimSun"));
        assert!(entries["word/styles.xml"].contains("Noto Serif CJK SC"));
        let doc_xml = &entries["word/document.xml"];
        assert!(doc_xml.contains("第一章 开端"));
        assert!(doc_xml.contains("第二章 远行"));
        assert!(doc_xml.contains("<w:pageBreakBefore/>"));
        assert_eq!(doc_xml.matches("<w:p>").count(), 7);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn ooxml_escapes_xml_injection_and_strips_illegal_control_chars() {
        let chapters = vec![NovelChapter {
            title: "序章 <script>&\"'测试".to_string(),
            body: "防注入：</w:t><w:t>INJECTED</w:t><w:t>\x00\x01\x0B\x0C\x1F\u{FFFE}\u{FFFF}\n\n保留中文“引号”与\t制表符 & < > \" '。".to_string(),
        }];
        let path = std::env::temp_dir().join(format!(
            "niko_buddy_docx_escape_{}.docx",
            std::process::id()
        ));
        build_and_write_docx(&chapters, &path.to_string_lossy(), None)
            .expect("escaped docx export should succeed");
        let bytes = std::fs::read(&path).expect("read exported docx");
        let entries = read_docx_entries(&bytes);
        for (name, xml) in &entries {
            assert_xml_well_formed(name, xml);
        }
        let doc_xml = &entries["word/document.xml"];
        assert!(doc_xml.contains("&lt;script&gt;&amp;&quot;&apos;测试"));
        assert!(doc_xml.contains("&lt;/w:t&gt;&lt;w:t&gt;INJECTED&lt;/w:t&gt;&lt;w:t&gt;"));
        assert!(!doc_xml.contains("<w:t>INJECTED</w:t>"));
        for illegal in ['\0', '\x01', '\x0B', '\x0C', '\x1F', '\u{FFFE}', '\u{FFFF}'] {
            assert!(!doc_xml.contains(illegal));
        }
        assert!(doc_xml.contains("保留中文“引号”与\t制表符 &amp; &lt; &gt; &quot; &apos;。"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn ooxml_supports_bold_italic_and_explicit_page_break() {
        let mut doc = OoxmlDocument::new();
        doc.add_paragraph(
            DocxParagraph::new()
                .style("Heading1")
                .add_run(DocxRun::new("粗斜体标题").bold(true).italic(true)),
        );
        doc.add_page_break();
        doc.add_paragraph(DocxParagraph::new().add_run(DocxRun::new("下一页正文")));
        let bytes = doc.pack_to_bytes().expect("pack ooxml");
        let entries = read_docx_entries(&bytes);
        for (name, xml) in &entries {
            assert_xml_well_formed(name, xml);
        }
        let doc_xml = &entries["word/document.xml"];
        assert!(doc_xml.contains("<w:b/><w:bCs/>"));
        assert!(doc_xml.contains("<w:i/><w:iCs/>"));
        assert!(doc_xml.contains(r#"<w:br w:type="page"/>"#));
        let _ = doc_xml.contains("粗斜体标题");
    }

    #[tokio::test]
    async fn export_novel_docx_rejects_empty_path() {
        let err = build_and_write_docx(&chapters_fixture(), "", None)
            .expect_err("empty path should error");
        assert!(err.contains("export_path"));
    }

    #[test]
    fn split_body_paragraphs_falls_back_on_long_single_paragraph() {
        // 正常空行分段不受影响
        let normal = split_body_paragraphs("第一段。\n\n第二段。");
        assert_eq!(normal, vec!["第一段。".to_string(), "第二段。".to_string()]);
        // “一段到底”超长稿按中文句读兜底切分（编辑 E4 塌段问题）
        let long_single: String = (0..30)
            .map(|_| "这是很长的一个句子，用于模拟一段到底的中文稿件。")
            .collect();
        assert!(long_single.chars().count() > 500);
        let cut = split_body_paragraphs(&long_single);
        assert!(
            cut.len() > 1,
            "超长单段应被兜底切分为多段，实际 {}",
            cut.len()
        );
        // 短单段保持原样
        let short = split_body_paragraphs("短短一段话。");
        assert_eq!(short, vec!["短短一段话。".to_string()]);
        // 空稿返回空
        assert!(split_body_paragraphs("  \n\n  ").is_empty());
    }

    #[test]
    fn split_body_paragraphs_normalizes_crlf_and_cr_without_collapsing_or_leaking_cr() {
        let crlf =
            split_body_paragraphs("第一段。\r\n\r\n第二段第一行\r\n第二行。\r\n\r\n第三段。");
        assert_eq!(
            crlf,
            vec![
                "第一段。".to_string(),
                "第二段第一行 第二行。".to_string(),
                "第三段。".to_string(),
            ]
        );
        for p in &crlf {
            assert!(!p.contains('\r'), "paragraph must not leak CR: {p:?}");
        }

        let cr_only = split_body_paragraphs("甲段。\r\r乙段。");
        assert_eq!(cr_only, vec!["甲段。".to_string(), "乙段。".to_string()]);
    }

    #[test]
    fn split_body_paragraphs_f15_ellipsis_and_closers() {
        // F15：成对省略号 `……` 不可拆（`…` 已移出切点集）
        let ellipsis: String = (0..30)
            .map(|_| "他沉默了很久……风继续吹着，夜色越来越深了。")
            .collect();
        assert!(ellipsis.chars().count() > 500);
        let cut = split_body_paragraphs(&ellipsis);
        assert!(cut.len() > 1, "超长省略号稿应切分，实际 {}", cut.len());
        for p in &cut {
            assert!(!p.starts_with('…'), "段落不应以孤立省略号开头：{p}");
        }
        // F15：切点后闭引号归入本段（`。”` 不断裂）
        let quoted: String = (0..30)
            .map(|_| "他说道：“今晚月色真美。”她点点头表示赞同这个看法。")
            .collect();
        assert!(quoted.chars().count() > 500);
        let cut_q = split_body_paragraphs(&quoted);
        assert!(cut_q.len() > 1, "超长对白稿应切分，实际 {}", cut_q.len());
        for p in &cut_q {
            assert!(
                !p.starts_with('"') && !p.starts_with('”'),
                "段落不应以孤立闭引号开头：{p}"
            );
        }
    }

    #[tokio::test]
    async fn export_novel_docx_empty_chapters_still_valid() {
        let dir = std::env::temp_dir();
        let path = dir.join("niko_buddy_docx_empty.docx");
        let result = build_and_write_docx(&[], &path.to_string_lossy(), None)
            .expect("empty chapter list should still produce a valid docx");
        assert_eq!(result.chapter_count, 0);

        // Sanity: pack into memory too to confirm the builder is consistent.
        let bytes = OoxmlDocument::new().pack_to_bytes().unwrap();
        assert!(!bytes.is_empty());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn build_docx_reports_per_chapter_progress() {
        // P1-11：构建侧按章上报 (1..=n, n)，None 时不报。
        let dir = std::env::temp_dir();
        let path = dir.join("niko_buddy_docx_progress.docx");
        let chapters = chapters_fixture();
        let seen = std::cell::RefCell::new(Vec::new());
        build_and_write_docx(
            &chapters,
            &path.to_string_lossy(),
            Some(&|current: usize, total: usize| {
                seen.borrow_mut().push((current, total));
            }),
        )
        .expect("export should succeed");
        let expected: Vec<(usize, usize)> =
            (1..=chapters.len()).map(|i| (i, chapters.len())).collect();
        assert_eq!(*seen.borrow(), expected);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn pack_to_memory_produces_zip_magic() {
        let mut doc = OoxmlDocument::new();
        doc.add_paragraph(
            DocxParagraph::new()
                .style("Heading1")
                .add_run(DocxRun::new("测试标题")),
        );
        let bytes = doc.pack_to_bytes().unwrap();
        assert_eq!(&bytes[0..2], b"PK");
    }

    #[test]
    fn export_novel_docx_rejects_data_section_targets() {
        let base = std::env::temp_dir().join(format!("niko-docx-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let project = base.join("book-proj");
        std::fs::create_dir_all(project.join(".novel")).unwrap();

        for bad in [
            project.join("QM/book.docx").to_string_lossy().to_string(),
            project.join("wiki/book.docx").to_string_lossy().to_string(),
            project
                .join("backups/book.docx")
                .to_string_lossy()
                .to_string(),
            ".novel/book.docx".to_string(),
            ".niko-buddy/book.docx".to_string(),
            "../escape.docx".to_string(),
        ] {
            assert!(
                build_and_write_docx(&chapters_fixture(), &bad, None).is_err(),
                "expected docx export to reject {bad:?}"
            );
        }

        // 项目外合法目录（如 Backups/book.docx）应放行并成功写入
        let ext_backups = base.join("Backups");
        std::fs::create_dir_all(&ext_backups).unwrap();
        let ok_path = ext_backups.join("book.docx");
        let res = build_and_write_docx(&chapters_fixture(), &ok_path.to_string_lossy(), None)
            .expect("项目外 Backups/book.docx 应放行");
        assert!(res.success);
        assert!(ok_path.is_file());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn export_novel_docx_enforces_fs_scope() {
        let base = std::env::temp_dir().join(format!("niko-docx-scope-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let unscoped_target = base.join("unscoped.docx");

        let err = crate::fs_scope::with_test_scope_override(true, None, || {
            build_and_write_docx(
                &chapters_fixture(),
                &unscoped_target.to_string_lossy(),
                None,
            )
        })
        .expect_err("unscoped docx target must fail fs_scope");
        assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
        assert!(!unscoped_target.exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
#[path = "docx_export_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "docx_export_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "docx_export_w3c5_tests.rs"]
mod w3c5_tests;
