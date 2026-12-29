//! epub_export.rs — EPUB3 导出命令（54 号设计 ⑥，reference 池 EPUB 模式吸收）。
//!
//! 与 `docx_export` 同构：接收有序章节 → 构建最小合规 EPUB3 包 → 写 `export_path`。
//! 合规要点（EPUB3 规范）：
//!   - `mimetype` 必须是 ZIP 首条目且 **stored（不压缩）**；
//!   - `META-INF/container.xml` 指向 content.opf；
//!   - content.opf 声明 metadata/manifest/spine（spine 顺序 = 章节顺序）；
//!   - 章节正文为 XHTML5，标题转义，段落按空行切分。

use serde::{Deserialize, Serialize};
use std::io::{Cursor, Seek, Write};
use std::path::Path;
use tauri::{AppHandle, Emitter};

use super::docx_export::{split_body_paragraphs, NovelChapter};
use crate::err_ctx::ResultCtxExt;

/// EPUB 书籍元数据（前端可选传入；缺省走内置默认）。
/// identifier 缺省时每次导出生成新的 UUID v4，保证同一作者多次导出不撞号
///（上游评审：编辑 E4，dc:identifier 全量同号问题）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubMeta {
    pub title: Option<String>,
    pub author: Option<String>,
    pub language: Option<String>,
    pub identifier: Option<String>,
}

impl EpubMeta {
    fn title(&self) -> String {
        let t = self.title.as_deref().unwrap_or("").trim();
        if t.is_empty() {
            "Niko Buddy 导出".to_string()
        } else {
            t.to_string()
        }
    }
    fn author(&self) -> Option<String> {
        let a = self.author.as_deref().unwrap_or("").trim();
        if a.is_empty() {
            None
        } else {
            Some(a.to_string())
        }
    }
    fn language(&self) -> String {
        let l = self.language.as_deref().unwrap_or("").trim();
        if l.is_empty() {
            "zh-CN".to_string()
        } else {
            l.to_string()
        }
    }
    fn identifier(&self) -> String {
        let id = self.identifier.as_deref().unwrap_or("").trim();
        if id.is_empty() {
            format!("urn:uuid:{}", uuid::Uuid::new_v4())
        } else {
            id.to_string()
        }
    }
}

/// EPUB 导出结果（与 DocxExportResult 同构，前端共用成功/路径/章节数）。
/// serde camelCase：Tauri 返回值按 Rust 字段名序列化，TS 侧期望 exportedPath/chapterCount/message，
/// 修复 40fe41d2 引入的契约错配（path/chapters vs exportedPath/chapterCount）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubExportResult {
    pub success: bool,
    pub exported_path: String,
    pub chapter_count: usize,
    pub message: String,
}

/// 构建并写出 EPUB3 包（默认元数据；保持旧调用兼容，仅供 `#[cfg(test)]` 调用）。
#[cfg(test)]
pub fn build_and_write_epub(
    chapters: &[NovelChapter],
    export_path: &str,
) -> Result<EpubExportResult, String> {
    build_and_write_epub_with_meta(
        chapters,
        export_path,
        &EpubMeta {
            title: None,
            author: None,
            language: None,
            identifier: None,
        },
        None,
    )
}

/// #125.3b: 最小阅读排版样式表（保留 `xml:lang` 语义，提供中英文舒适行高、首行缩进与标题留白）。
const EPUB_DEFAULT_CSS: &str = r#"body {
  line-height: 1.8;
  margin: 0 5%;
  font-family: serif;
}
h1 {
  margin: 1.2em 0 0.8em;
  line-height: 1.3;
  text-align: center;
}
p {
  text-indent: 2em;
  margin: 0.4em 0;
}
"#;

fn localized_toc_title(language: &str) -> &'static str {
    if language.trim().to_ascii_lowercase().starts_with("zh") {
        "目录"
    } else {
        "Table of Contents"
    }
}

fn build_epub_opf_and_nav(chapters: &[NovelChapter], meta: &EpubMeta) -> (String, String) {
    let manifest: String = chapters
        .iter()
        .enumerate()
        .map(|(i, _)| {
            format!(
                r#"<item id="ch{i}" href="chapters/ch{i}.xhtml" media-type="application/xhtml+xml"/>"#
            )
        })
        .collect::<Vec<_>>()
        .join("\n    ");
    let nav_items: String = chapters
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let title = escape_xml(&c.title);
            format!(r#"<li><a href="chapters/ch{i}.xhtml">{title}</a></li>"#)
        })
        .collect::<Vec<_>>()
        .join("\n      ");
    let spine: String = chapters
        .iter()
        .enumerate()
        .map(|(i, _)| format!(r#"<itemref idref="ch{i}"/>"#))
        .collect::<Vec<_>>()
        .join("\n    ");
    let raw_lang = meta.language();
    let book_title = escape_xml(&meta.title());
    let book_lang = escape_xml(&raw_lang);
    let toc_title = localized_toc_title(&raw_lang);
    let book_id = escape_xml(&meta.identifier());
    let author_el = match meta.author() {
        Some(a) => format!("\n    <dc:creator>{}</dc:creator>", escape_xml(&a)),
        None => String::new(),
    };
    let modified = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
    let opf = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">{book_id}</dc:identifier>
    <dc:title>{book_title}</dc:title>{author_el}
    <dc:language>{book_lang}</dc:language>
    <meta property="dcterms:modified">{modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="style" href="styles/main.css" media-type="text/css"/>
    {manifest}
  </manifest>
  <spine>
    {spine}
  </spine>
</package>"#
    );
    let nav = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="{book_lang}">
<head>
  <title>{toc_title}</title>
  <link rel="stylesheet" type="text/css" href="styles/main.css"/>
</head>
<body>
<nav epub:type="toc" id="toc">
  <h1>{toc_title}</h1>
  <ol>
      {nav_items}
  </ol>
</nav>
</body>
</html>"#
    );
    (opf, nav)
}

fn write_zip_entry<W: Write + Seek>(
    zip: &mut zip::ZipWriter<W>,
    name: &str,
    options: zip::write::SimpleFileOptions,
    payload: &[u8],
    ctx_msg: &str,
) -> Result<(), String> {
    zip.start_file(name, options).ctx(ctx_msg)?;
    zip.write_all(payload).ctx(ctx_msg)?;
    Ok(())
}

fn build_epub_zip_into<W: Write + Seek>(
    writer: W,
    chapters: &[NovelChapter],
    meta: &EpubMeta,
    progress: Option<&dyn Fn(usize, usize)>,
) -> Result<(), String> {
    let mut zip = zip::ZipWriter::new(writer);
    let options = zip::write::SimpleFileOptions::default();

    // 1) mimetype 必须 stored（EPUB3 规范硬性要求）
    write_zip_entry(
        &mut zip,
        "mimetype",
        options.compression_method(zip::CompressionMethod::Stored),
        b"application/epub+zip",
        "EPUB 导出失败：mimetype 写入错误",
    )?;

    // 2) container.xml
    write_zip_entry(
        &mut zip,
        "META-INF/container.xml",
        options,
        br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        "EPUB 导出失败：container.xml 写入错误",
    )?;

    // 3) content.opf + nav.xhtml（manifest + spine 按章节顺序；nav 文档满足 EPUB3 规范）
    let (opf, nav) = build_epub_opf_and_nav(chapters, meta);
    write_zip_entry(
        &mut zip,
        "OEBPS/content.opf",
        options,
        opf.as_bytes(),
        "EPUB 导出失败：content.opf 写入错误",
    )?;
    write_zip_entry(
        &mut zip,
        "OEBPS/nav.xhtml",
        options,
        nav.as_bytes(),
        "EPUB 导出失败：nav.xhtml 写入错误",
    )?;
    write_zip_entry(
        &mut zip,
        "OEBPS/styles/main.css",
        options,
        EPUB_DEFAULT_CSS.as_bytes(),
        "EPUB 导出失败：styles/main.css 写入错误",
    )?;

    // 4) 章节 XHTML（标题转义 + 空行切段；单段超长按中文句读兜底切分）
    let book_lang = escape_xml(&meta.language());
    for (i, chapter) in chapters.iter().enumerate() {
        let title = escape_xml(&chapter.title);
        let paragraphs: Vec<String> = split_body_paragraphs(&chapter.body)
            .iter()
            .map(|p| format!("<p>{}</p>", escape_xml(p)))
            .collect();
        let xhtml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="{book_lang}">
<head>
  <title>{title}</title>
  <link rel="stylesheet" type="text/css" href="../styles/main.css"/>
</head>
<body>
<h1>{title}</h1>
{}
</body>
</html>"#,
            paragraphs.join("\n")
        );
        write_zip_entry(
            &mut zip,
            &format!("OEBPS/chapters/ch{i}.xhtml"),
            options,
            xhtml.as_bytes(),
            &format!("EPUB 导出失败：章节 {i} 写入错误"),
        )?;
        if let Some(report) = progress {
            report(i + 1, chapters.len());
        }
    }

    zip.finish().ctx("EPUB 导出失败：ZIP 收尾错误")?;
    Ok(())
}

fn build_epub_zip_bytes(
    chapters: &[NovelChapter],
    meta: &EpubMeta,
    progress: Option<&dyn Fn(usize, usize)>,
) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::new());
    build_epub_zip_into(&mut cursor, chapters, meta, progress)?;
    Ok(cursor.into_inner())
}

/// 构建并写出 EPUB3 包（前端可注入 title/author/language/identifier）。
/// `progress` 为构建侧分片进度回调（P1-11）：每写完一章上报 `(current, total)`，
/// 由命令层接入后转 `epub-export-progress` 事件；`None` 时不报（单测/旧调用）。
pub fn build_and_write_epub_with_meta(
    chapters: &[NovelChapter],
    export_path: &str,
    meta: &EpubMeta,
    progress: Option<&dyn Fn(usize, usize)>,
) -> Result<EpubExportResult, String> {
    if chapters.is_empty() {
        return Err("EPUB 导出失败：章节列表为空".to_string());
    }
    if export_path.trim().is_empty() {
        return Err("EPUB 导出失败：导出路径不能为空".to_string());
    }
    let target = Path::new(export_path);
    crate::pdf_export::assert_standalone_export_path_safe(target).ctx_sep("EPUB 导出失败", "：")?;

    let bytes = build_epub_zip_bytes(chapters, meta, progress)?;
    {
        let _mutation =
            crate::commands::fs::lock_file_mutations().ctx_sep("EPUB 导出失败", "：")?;
        crate::pdf_export::assert_standalone_export_path_safe(target)
            .ctx_sep("EPUB 导出失败", "：")?;
        crate::fs_scope::assert_path(target, crate::fs_scope::Access::Write)
            .ctx_sep("EPUB 导出失败", "：")?;
        if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .ctx(&format!("EPUB 导出失败：无法创建目录 {}", parent.display()))?;
        }
        crate::commands::fs::write_atomic_physical_bytes(target, &bytes)
            .ctx(&format!("EPUB 导出失败：无法写入文件 {export_path}"))?;
    }

    Ok(EpubExportResult {
        success: true,
        exported_path: export_path.to_string(),
        chapter_count: chapters.len(),
        message: format!("exported {} chapters to {export_path}", chapters.len()),
    })
}

fn is_valid_xml10_char(c: char) -> bool {
    matches!(
        c as u32,
        0x09 | 0x0A | 0x0D | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF
    )
}

/// XML 1.0 转义与非法控制字符剔除（剔除 XML 1.0 非法字符并转义 `& < > " '`）。
fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        if !is_valid_xml10_char(c) {
            continue;
        }
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

/// 导出命令（与 export_novel_docx 同构，emit `epub-export-progress` 供进度条）。
/// meta 可选：前端传入书籍标题/作者/语言/标识；缺省走默认（identifier 每次新 UUID）。
#[tauri::command]
pub async fn export_novel_epub<R: tauri::Runtime>(
    app: AppHandle<R>,
    chapters: Vec<NovelChapter>,
    export_path: String,
    meta: Option<EpubMeta>,
) -> Result<EpubExportResult, String> {
    crate::panic_guard::run_guarded_async("export_novel_epub", async move {
        crate::app_lock::require_unlocked_async().await?;
        if !export_path.trim().is_empty() {
            crate::fs_scope::assert_path(Path::new(&export_path), crate::fs_scope::Access::Write)
                .ctx_sep("EPUB 导出失败", "：")?;
        }
        let m = meta.unwrap_or(EpubMeta {
            title: None,
            author: None,
            language: None,
            identifier: None,
        });
        // P1-11：同步大构建搬入 spawn_blocking，不再阻塞 async worker；
        // 进度由构建侧按章上报，转为真实分片进度（命令签名/事件名不变）。
        // PERF-B3：65ms 时间窗节流进度事件，首章/末章必发，避免大书数百章高频 emit 洪峰。
        let app_task = app.clone();
        crate::panic_guard::run_guarded_blocking("export_novel_epub", move || {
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
                        "epub-export-progress",
                        serde_json::json!({ "current": current, "total": total }),
                    );
                }
            };
            build_and_write_epub_with_meta(&chapters, &export_path, &m, Some(&report))
        })
        .await
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "epub_export_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "epub_export_w3c5_tests.rs"]
mod w3c5_tests;
