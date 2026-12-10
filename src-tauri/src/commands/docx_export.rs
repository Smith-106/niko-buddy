// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Novel DOCX export via the existing `docx-rs` dependency.
//!
//! Exposed as `export_novel_docx`: takes a list of `{ title, body }` chapters
//! (ordered) plus a destination path, builds a `.docx` with Heading1 titles and
//! body paragraphs split on blank-line boundaries, and writes it to disk.
//!
//! Design notes:
//! * Uses `docx-rs` (already in `[dependencies]` for DOCX *reading*) — no new
//!   heavy dependency is introduced, satisfying the Phase 1 roadmap principle
//!   ("self-built exporter, no new heavy library").
//! * Markdown frontmatter / inline markup is preserved as plain text so the
//!   exported Word document matches what the author wrote. The frontend is the
//!   authority on which chapters are `final`; this command trusts the caller's
//!   selection.
//! * XML text is escaped by `docx-rs` internally (RunChild::Text), so no manual
//!   escaping is needed.

use std::io::Cursor;
use std::path::Path;

use docx_rs::{Docx, Paragraph, Run};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::panic_guard::run_guarded;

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
    let trimmed = body.trim();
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

    let mut docx = Docx::new();
    let count = chapters.len();

    for (index, chapter) in chapters.iter().enumerate() {
        // Heading1 so Word's navigation pane and TOC work out of the box.
        let heading = Paragraph::new()
            .style("Heading1")
            .add_run(Run::new().add_text(&chapter.title));
        docx = docx.add_paragraph(heading);

        // Split body on blank-line boundaries into paragraphs; a paragraph
        // with no blank-line separator (e.g. a single scene) becomes one
        // paragraph. Leading/trailing whitespace is trimmed per paragraph.
        for collapsed in split_body_paragraphs(&chapter.body) {
            let body = Paragraph::new().add_run(Run::new().add_text(&collapsed));
            docx = docx.add_paragraph(body);
        }
        // P1-11：构建侧分片进度，每完成一章上报。
        if let Some(report) = progress {
            report(index + 1, count);
        }
    }

    let mut cursor = Cursor::new(Vec::new());
    docx.build()
        .pack(&mut cursor)
        .map_err(|e| format!("failed to pack docx: {e}"))?;
    let bytes = cursor.into_inner();

    {
        let _mutation = crate::commands::fs::lock_file_mutations()?;
        crate::pdf_export::assert_standalone_export_path_safe(target)?;
        crate::fs_scope::assert_path(target, crate::fs_scope::Access::Write)?;
        if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create docx parent directory: {e}"))?;
        }
        crate::commands::fs::write_atomic_physical_bytes(target, &bytes)
            .map_err(|e| format!("failed to create docx file: {e}"))?;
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
pub async fn export_novel_docx(
    app: AppHandle,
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
        tokio::task::spawn_blocking(move || {
            run_guarded("export_novel_docx", || {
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
                            "docx-export-progress",
                            DocxExportProgress { current, total },
                        );
                    }
                };
                build_and_write_docx(&chapters, &export_path, Some(&report))
            })
        })
        .await
        .map_err(|e| format!("failed to pack docx: 构建任务异常: {e}"))?
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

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

        let _ = std::fs::remove_file(&path);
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
        let mut cursor = Cursor::new(Vec::new());
        Docx::new().build().pack(&mut cursor).unwrap();
        assert!(!cursor.into_inner().is_empty());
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
        let mut docx = Docx::new();
        let p = Paragraph::new()
            .style("Heading1")
            .add_run(Run::new().add_text("测试标题"));
        docx = docx.add_paragraph(p);
        let mut cursor = Cursor::new(Vec::new());
        docx.build().pack(&mut cursor).unwrap();
        let bytes = cursor.into_inner();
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
