//! epub_export.rs — EPUB3 导出命令（54 号设计 ⑥，reference 池 EPUB 模式吸收）。
//!
//! 与 `docx_export` 同构：接收有序章节 → 构建最小合规 EPUB3 包 → 写 `export_path`。
//! 合规要点（EPUB3 规范）：
//!   - `mimetype` 必须是 ZIP 首条目且 **stored（不压缩）**；
//!   - `META-INF/container.xml` 指向 content.opf；
//!   - content.opf 声明 metadata/manifest/spine（spine 顺序 = 章节顺序）；
//!   - 章节正文为 XHTML5，标题转义，段落按空行切分。

use serde::{Deserialize, Serialize};
use std::io::{Cursor, Write};
use std::path::Path;
use tauri::{AppHandle, Emitter};

use crate::panic_guard::run_guarded;

use super::docx_export::{split_body_paragraphs, NovelChapter};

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

/// 构建并写出 EPUB3 包（默认元数据；保持旧调用兼容）。
/// ISS-20260731-002 处置：误报保留——生产命令走 `build_and_write_epub_with_meta`
/// （需进度回调），本兼容包装仅 `#[cfg(test)]` 用例调用（4 处）；
/// 新增 allow 零容忍：本条为消除现网唯一 live dead_code 警告而新增，附因说明。
#[allow(dead_code)]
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
    let book_title = escape_xml(&meta.title());
    let book_lang = escape_xml(&meta.language());
    let book_id = escape_xml(&meta.identifier());
    let author_el = match meta.author() {
        Some(a) => format!("\n    <dc:creator>{}</dc:creator>", escape_xml(&a)),
        None => String::new(),
    };
    let opf = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">{book_id}</dc:identifier>
    <dc:title>{book_title}</dc:title>{author_el}
    <dc:language>{book_lang}</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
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
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><title>目录</title></head>
<body>
<nav epub:type="toc" id="toc">
  <h1>目录</h1>
  <ol>
      {nav_items}
  </ol>
</nav>
</body>
</html>"#
    );
    (opf, nav)
}

fn build_epub_zip_bytes(
    chapters: &[NovelChapter],
    meta: &EpubMeta,
    progress: Option<&dyn Fn(usize, usize)>,
) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default();

        // 1) mimetype 必须 stored（EPUB3 规范硬性要求）
        zip.start_file(
            "mimetype",
            options.compression_method(zip::CompressionMethod::Stored),
        )
        .map_err(|e| format!("EPUB 导出失败：mimetype 写入错误: {e}"))?;
        zip.write_all(b"application/epub+zip")
            .map_err(|e| format!("EPUB 导出失败：mimetype 写入错误: {e}"))?;

        // 2) container.xml
        zip.start_file("META-INF/container.xml", options)
            .map_err(|e| format!("EPUB 导出失败：container.xml 写入错误: {e}"))?;
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .map_err(|e| format!("EPUB 导出失败：container.xml 写入错误: {e}"))?;

        // 3) content.opf + nav.xhtml（manifest + spine 按章节顺序；nav 文档满足 EPUB3 规范）
        let (opf, nav) = build_epub_opf_and_nav(chapters, meta);
        zip.start_file("OEBPS/content.opf", options)
            .map_err(|e| format!("EPUB 导出失败：content.opf 写入错误: {e}"))?;
        zip.write_all(opf.as_bytes())
            .map_err(|e| format!("EPUB 导出失败：content.opf 写入错误: {e}"))?;
        zip.start_file("OEBPS/nav.xhtml", options)
            .map_err(|e| format!("EPUB 导出失败：nav.xhtml 写入错误: {e}"))?;
        zip.write_all(nav.as_bytes())
            .map_err(|e| format!("EPUB 导出失败：nav.xhtml 写入错误: {e}"))?;

        // 4) 章节 XHTML（标题转义 + 空行切段；单段超长按中文句读兜底切分）
        for (i, chapter) in chapters.iter().enumerate() {
            let title = escape_xml(&chapter.title);
            let paragraphs: Vec<String> = split_body_paragraphs(&chapter.body)
                .iter()
                .map(|p| format!("<p>{}</p>", escape_xml(p)))
                .collect();
            let xhtml = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>{title}</title></head>
<body>
<h1>{title}</h1>
{}
</body>
</html>"#,
                paragraphs.join("\n")
            );
            zip.start_file(format!("OEBPS/chapters/ch{i}.xhtml"), options)
                .map_err(|e| format!("EPUB 导出失败：章节 {i} 写入错误: {e}"))?;
            zip.write_all(xhtml.as_bytes())
                .map_err(|e| format!("EPUB 导出失败：章节 {i} 写入错误: {e}"))?;
            if let Some(report) = progress {
                report(i + 1, chapters.len());
            }
        }

        zip.finish()
            .map_err(|e| format!("EPUB 导出失败：ZIP 收尾错误: {e}"))?;
    }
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
    crate::pdf_export::assert_standalone_export_path_safe(target)
        .map_err(|e| format!("EPUB 导出失败：{e}"))?;

    let bytes = build_epub_zip_bytes(chapters, meta, progress)?;
    {
        let _mutation = crate::commands::fs::lock_file_mutations()
            .map_err(|e| format!("EPUB 导出失败：{e}"))?;
        crate::pdf_export::assert_standalone_export_path_safe(target)
            .map_err(|e| format!("EPUB 导出失败：{e}"))?;
        crate::fs_scope::assert_path(target, crate::fs_scope::Access::Write)
            .map_err(|e| format!("EPUB 导出失败：{e}"))?;
        if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("EPUB 导出失败：无法创建目录 {}: {e}", parent.display()))?;
        }
        crate::commands::fs::write_atomic_physical_bytes(target, &bytes)
            .map_err(|e| format!("EPUB 导出失败：无法写入文件 {export_path}: {e}"))?;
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
pub async fn export_novel_epub(
    app: AppHandle,
    chapters: Vec<NovelChapter>,
    export_path: String,
    meta: Option<EpubMeta>,
) -> Result<EpubExportResult, String> {
    crate::panic_guard::run_guarded_async("export_novel_epub", async move {
        crate::app_lock::require_unlocked_async().await?;
        if !export_path.trim().is_empty() {
            crate::fs_scope::assert_path(Path::new(&export_path), crate::fs_scope::Access::Write)
                .map_err(|e| format!("EPUB 导出失败：{e}"))?;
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
        tokio::task::spawn_blocking(move || {
            run_guarded("export_novel_epub", || {
                let last_emit = std::cell::Cell::new(None::<std::time::Instant>);
                let report = |current: usize, total: usize| {
                    let now = std::time::Instant::now();
                    let is_edge = current <= 1 || total == 0 || current >= total;
                    let due = match last_emit.get() {
                        None => true,
                        Some(prev) => {
                            now.duration_since(prev) >= std::time::Duration::from_millis(65)
                        }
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
        })
        .await
        .map_err(|e| format!("EPUB 导出失败：构建任务异常: {e}"))?
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn chapters_fixture() -> Vec<NovelChapter> {
        vec![
            NovelChapter {
                title: "第一章 开端".to_string(),
                body: "雨停了。\n\n他推开门。\n\n光透了进来。".to_string(),
            },
            NovelChapter {
                title: "第二章 真相".to_string(),
                body: "他看见了 <真相> & 秘密。".to_string(),
            },
        ]
    }

    #[test]
    fn epub_export_writes_valid_zip_with_mimetype_first() {
        let dir = std::env::temp_dir().join(format!("niko-epub-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("out.epub");
        let result = build_and_write_epub(&chapters_fixture(), path.to_str().unwrap()).unwrap();
        assert!(result.success);
        assert_eq!(result.chapter_count, 2);

        // 回读 ZIP：mimetype 必须是首条目且 stored
        let file = std::fs::File::open(&path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        assert_eq!(zip.len(), 6); // mimetype + container + opf + nav + 2 章
        let mut names: Vec<String> = zip
            .file_names()
            .map(|res| res.unwrap().into_owned())
            .collect();
        assert_eq!(names[0], "mimetype");
        assert_eq!(
            zip.by_index(0).unwrap().compression(),
            zip::CompressionMethod::Stored
        );
        let mut mt = String::new();
        zip.by_name("mimetype")
            .unwrap()
            .read_to_string(&mut mt)
            .unwrap();
        assert_eq!(mt, "application/epub+zip");

        // container.xml 指向 content.opf
        let mut container = String::new();
        zip.by_name("META-INF/container.xml")
            .unwrap()
            .read_to_string(&mut container)
            .unwrap();
        assert!(container.contains("OEBPS/content.opf"));

        // nav.xhtml 存在且 manifest 声明 properties="nav"（EPUB3 规范）
        let mut nav = String::new();
        zip.by_name("OEBPS/nav.xhtml")
            .unwrap()
            .read_to_string(&mut nav)
            .unwrap();
        assert!(nav.contains("epub:type=\"toc\""));
        assert!(nav.contains("chapters/ch0.xhtml"));
        let mut opf = String::new();
        zip.by_name("OEBPS/content.opf")
            .unwrap()
            .read_to_string(&mut opf)
            .unwrap();
        assert!(opf.contains("properties=\"nav\""));

        // 章节 XHTML：标题转义 + 段落切分
        let mut ch1 = String::new();
        zip.by_name("OEBPS/chapters/ch0.xhtml")
            .unwrap()
            .read_to_string(&mut ch1)
            .unwrap();
        assert!(ch1.contains("<h1>第一章 开端</h1>"));
        assert!(ch1.contains("<p>雨停了。</p>"));
        let mut ch2 = String::new();
        zip.by_name("OEBPS/chapters/ch1.xhtml")
            .unwrap()
            .read_to_string(&mut ch2)
            .unwrap();
        assert!(ch2.contains("&lt;真相&gt; &amp; 秘密"));
        names.clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn epub_export_rejects_empty_chapters() {
        let err = build_and_write_epub(&[], "unused.epub").unwrap_err();
        assert!(err.contains("章节列表为空"));
    }

    #[test]
    fn epub_export_default_identifier_is_unique_per_run() {
        // 缺省 identifier 每次生成新 UUID v4：同一作者多次导出不撞号（编辑 E4）。
        let dir = std::env::temp_dir().join(format!("niko-epub-uuid-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p1 = dir.join("a.epub");
        let p2 = dir.join("b.epub");
        build_and_write_epub(&chapters_fixture(), p1.to_str().unwrap()).unwrap();
        build_and_write_epub(&chapters_fixture(), p2.to_str().unwrap()).unwrap();
        let read_opf = |p: &std::path::Path| -> String {
            let file = std::fs::File::open(p).unwrap();
            let mut zip = zip::ZipArchive::new(file).unwrap();
            let mut opf = String::new();
            zip.by_name("OEBPS/content.opf")
                .unwrap()
                .read_to_string(&mut opf)
                .unwrap();
            opf
        };
        let opf1 = read_opf(&p1);
        let opf2 = read_opf(&p2);
        assert!(
            !opf1.contains("niko-buddy-export"),
            "默认 identifier 不再是固定字符串"
        );
        assert_ne!(opf1, opf2, "两次默认导出 identifier 必须不同");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn epub_export_reports_per_chapter_progress() {
        // P1-11：构建侧按章上报 (1..=n, n)，None 时不报。
        let dir = std::env::temp_dir().join(format!("niko-epub-progress-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("progress.epub");
        let meta = EpubMeta {
            title: None,
            author: None,
            language: None,
            identifier: None,
        };
        let seen = std::cell::RefCell::new(Vec::new());
        build_and_write_epub_with_meta(
            &chapters_fixture(),
            path.to_str().unwrap(),
            &meta,
            Some(&|current: usize, total: usize| {
                seen.borrow_mut().push((current, total));
            }),
        )
        .unwrap();
        let chapters = chapters_fixture();
        let expected: Vec<(usize, usize)> =
            (1..=chapters.len()).map(|i| (i, chapters.len())).collect();
        assert_eq!(*seen.borrow(), expected);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn epub_export_with_meta_injects_title_author_language() {
        let dir = std::env::temp_dir().join(format!("niko-epub-meta-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("meta.epub");
        let meta = EpubMeta {
            title: Some("测试书名".to_string()),
            author: Some("测试作者".to_string()),
            language: Some("zh-TW".to_string()),
            identifier: Some("urn:uuid:fixed-test-id".to_string()),
        };
        build_and_write_epub_with_meta(&chapters_fixture(), path.to_str().unwrap(), &meta, None)
            .unwrap();
        let file = std::fs::File::open(&path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let mut opf = String::new();
        zip.by_name("OEBPS/content.opf")
            .unwrap()
            .read_to_string(&mut opf)
            .unwrap();
        assert!(opf.contains("<dc:title>测试书名</dc:title>"));
        assert!(opf.contains("<dc:creator>测试作者</dc:creator>"));
        assert!(opf.contains("<dc:language>zh-TW</dc:language>"));
        assert!(opf.contains("urn:uuid:fixed-test-id"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn escape_xml_strips_illegal_xml10_control_chars_and_escapes_apostrophe() {
        let raw = "A\x00B\x08C\tD\nE\x0BF\x0CG\rH\x1FI\u{FFFE}J\u{FFFF}K 'single' & <tag> \"q\"";
        let escaped = escape_xml(raw);
        assert_eq!(
            escaped,
            "ABC\tD\nEFG\rHIJK &apos;single&apos; &amp; &lt;tag&gt; &quot;q&quot;"
        );
    }

    #[test]
    fn epub_export_rejects_data_section_targets() {
        let base = std::env::temp_dir().join(format!("niko-epub-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let project = base.join("book-proj");
        std::fs::create_dir_all(project.join(".novel")).unwrap();

        for bad in [
            project.join("QM/book.epub").to_string_lossy().to_string(),
            project.join("wiki/book.epub").to_string_lossy().to_string(),
            project
                .join("backups/book.epub")
                .to_string_lossy()
                .to_string(),
            ".novel/book.epub".to_string(),
            ".niko-buddy/book.epub".to_string(),
            "../escape.epub".to_string(),
        ] {
            assert!(
                build_and_write_epub(&chapters_fixture(), &bad).is_err(),
                "expected epub export to reject {bad:?}"
            );
        }

        // 项目外合法目录（如 wiki/book.epub）应放行并成功写入
        let ext_wiki = base.join("wiki");
        std::fs::create_dir_all(&ext_wiki).unwrap();
        let ok_path = ext_wiki.join("book.epub");
        let res = build_and_write_epub(&chapters_fixture(), ok_path.to_str().unwrap())
            .expect("项目外 wiki/book.epub 应放行");
        assert!(res.success);
        assert!(ok_path.is_file());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn epub_export_enforces_fs_scope() {
        let base = std::env::temp_dir().join(format!("niko-epub-scope-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let unscoped_target = base.join("unscoped.epub");

        let err = crate::fs_scope::with_test_scope_override(true, None, || {
            build_and_write_epub(&chapters_fixture(), &unscoped_target.to_string_lossy())
        })
        .expect_err("unscoped epub target must fail fs_scope");
        assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
        assert!(!unscoped_target.exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}
