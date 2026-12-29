//! Image extraction from PDF / PPTX / DOCX (Phase 1 of the multimodal
//! pipeline; see plans/multimodal-images.md).
//!
//! NO LLM calls happen in this module. Output is the raw extracted
//! images as PNG-encoded base64 strings, ready for either:
//!   - the vision-caption helper (Phase 3) which sends them to a VLM
//!   - direct write-to-disk in `wiki/media/<source-slug>/`
//!
//! This module is intentionally separate from `fs.rs` (which already
//! has its own pdfium binding lifecycle for text extraction). PDF
//! image extraction reuses the same global `Pdfium` instance via the
//! `pdfium()` helper exposed by `fs.rs`.
//!
//! Outputs are deterministic for a given input file (same image
//! ordering, same `index` per image), so the dedup cache in Phase 3
//! can key purely on the SHA-256 of `data_base64`.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use pdfium_render::prelude::{PdfPageIndex, PdfPageObjectsCommon};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::err_ctx::ResultCtxExt;

/// ③-11 审计补齐：图片提取进度事件名（前端订阅 `extract-images-progress`）。
pub const EVENT_EXTRACT_IMAGES_PROGRESS: &str = "extract-images-progress";

/// PERF-B3：图片提取进度事件节流最小间隔（首条、末条必发，事件名与负载不变）。
const PROGRESS_EMIT_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(65);

fn should_emit_progress(
    last_emit: &mut Option<std::time::Instant>,
    current: usize,
    total: usize,
) -> bool {
    let now = std::time::Instant::now();
    let is_edge = current <= 1 || total == 0 || current >= total;
    let due = match *last_emit {
        None => true,
        Some(prev) => now.duration_since(prev) >= PROGRESS_EMIT_MIN_INTERVAL,
    };
    if is_edge || due {
        *last_emit = Some(now);
        true
    } else {
        false
    }
}

/// 图片提取进度负载：`{current, total, file}`。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractImagesProgressPayload {
    pub current: usize,
    pub total: usize,
    pub file: String,
}

/// Filter knobs. The defaults mirror what's documented in
/// plans/multimodal-images.md; callers (the TS layer wiring this up)
/// will eventually surface them in Settings.
#[derive(Debug, Clone)]
pub struct ExtractOptions {
    /// Skip images smaller than this on EITHER axis. 100×100 catches
    /// the vast majority of icons / logos / page-corner decorations
    /// without dropping legitimate small chart insets.
    pub min_width: u32,
    pub min_height: u32,
    /// Hard cap on the number of images returned per document. A
    /// pathological 5000-image PDF would otherwise blow up memory
    /// (each image base64'd is ~MB-scale) AND blow up downstream VLM
    /// cost during Phase 3.
    pub max_images: usize,
}

impl Default for ExtractOptions {
    fn default() -> Self {
        Self {
            min_width: 100,
            min_height: 100,
            max_images: 500,
        }
    }
}

// ── PDF (pdfium) ────────────────────────────────────────────────────────

/// Combined PDF text + image extraction in a single pdfium session.
///
/// Output is a markdown string with `## Page N` headers, the page's
/// extracted text, and `![](url)` references to images embedded on
/// that page — interleaved per-page so the document reads top-to-
/// bottom the way the source did.
///
/// When `media_dest_dir` is `Some`, every embedded raster image
/// passing the size filter is written to that directory as
/// `img-<N>.png` (1-based across the whole document) and referenced
/// in the markdown via `media_url_prefix + "/img-<N>.png"`. Pass an
/// absolute path as the prefix when you want the markdown to render
/// regardless of where the file is opened (this is what the raw-
/// source preview wants — see `extract_pdf_text` in fs.rs).
///
/// When `media_dest_dir` is `None`, image objects are skipped
/// entirely and the output is text + page headers only — useful for
/// PDFs outside the project's `raw/sources/` layout where there's no
/// stable place to land the image files.
///
/// Holds the global pdfium lock for its full duration. Callers MUST
/// NOT acquire the lock themselves before calling this (would
/// deadlock — `std::sync::Mutex` is non-reentrant).
fn encode_and_save_markdown_image(
    dyn_img: &image::DynamicImage,
    page_num: usize,
    dest_dir: &Path,
    prefix: &str,
    idx: &mut u32,
) -> Option<String> {
    let mut png_bytes: Vec<u8> = Vec::new();
    if let Err(e) = dyn_img.write_to(
        &mut std::io::Cursor::new(&mut png_bytes),
        image::ImageFormat::Png,
    ) {
        log::warn!("[extract_pdf_markdown] page {page_num} PNG encode failed: {e}");
        return None;
    }
    *idx += 1;
    let file_name = format!("img-{}.png", *idx);
    // `dest_dir_relative_to` is unused here (we don't need a
    // rel_path return — the markdown uses media_url_prefix);
    // pass dest_dir for both args so save_one_image's
    // strip_prefix is a no-op.
    if let Err(e) = save_one_image(&png_bytes, dest_dir, dest_dir, &file_name) {
        log::warn!("[extract_pdf_markdown] page {page_num} save failed: {e}");
        return None;
    }
    // Empty alt-text on purpose: until the vision-caption
    // helper lands (Phase 3a) we have nothing meaningful to
    // put there, and a placeholder like "image" or the file
    // name only adds noise to the LLM and to screen readers.
    Some(format!("![]({prefix}/{file_name})"))
}

fn extract_pdf_markdown_with_pdfium(
    path: &str,
    media_dest_dir: Option<&Path>,
    media_url_prefix: &str,
    options: &ExtractOptions,
    guard: std::sync::MutexGuard<'static, ()>,
    pdfium_result: Result<&'static pdfium_render::prelude::Pdfium, String>,
) -> Result<String, String> {
    use pdfium_render::prelude::*;

    let pdfium = match pdfium_result {
        Ok(instance) => instance,
        Err(pdfium_err) => {
            drop(guard);
            log::warn!(
                "[extract_pdf_markdown] PDFium unavailable ({pdfium_err}); falling back to pure-Rust PDF 1.4 extractor for '{path}'"
            );
            return crate::commands::fs_pdf::extract_pdf_markdown_pure_rust(
                path,
                media_dest_dir,
                media_url_prefix,
                options,
            );
        }
    };
    let doc = pdfium.load_pdf_from_file(path, None).map_err(|e| match e {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            format!("PDF is password-protected and cannot be read: '{path}'")
        }
        _ => format!("Failed to open PDF '{path}': {e}"),
    })?;

    let mut out = String::new();
    let mut idx: u32 = 0;
    let mut total_saved: u32 = 0;
    // Strip a single trailing slash from the prefix so we can always
    // emit `prefix + "/" + name` without producing `path//name`.
    let prefix = media_url_prefix.trim_end_matches('/');

    let page_count = doc.pages().len();
    let unicode_map_stats =
        crate::commands::fs_pdf::probe_pdf_unicode_map_errors(path, page_count as usize);
    let mut pure_rust_pages_cache: Option<Vec<crate::commands::fs_pdf::PurePdfPage>> = None;
    if media_dest_dir.is_some() {
        log::info!(
            "[extract_pdf_markdown] '{path}': {page_count} page(s), images→{:?}",
            media_dest_dir.map(|d| d.display().to_string())
        );
    }

    for (page_idx, page) in doc.pages().iter().enumerate() {
        let page_num = page_idx + 1;
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&format!("## Page {page_num}\n\n"));

        let page_text = page.text().ctx_fmt(format_args!(
            "Page {page_num} text extraction failed in '{path}'"
        ))?;
        let raw_text = page_text.all();
        let raw_stat = unicode_map_stats
            .as_ref()
            .and_then(|stats| stats.get(page_idx).copied());
        let assessment =
            crate::commands::fs_pdf_cmap::assess_page_broken_glyphs(raw_stat, &raw_text);
        let final_page_text = if assessment.is_broken {
            if pure_rust_pages_cache.is_none() {
                pure_rust_pages_cache = Some(
                    crate::commands::fs_pdf::parse_pure_rust_pdf_pages(path).unwrap_or_default(),
                );
            }
            let pure_text = pure_rust_pages_cache.as_deref().and_then(|pages| {
                // W1-7 严格页数对齐守卫：仅当纯 Rust 提取页数与 PDFium 总页数 1:1 一致时
                // 才按页下标采信替换，杜绝跳过空白/封面页导致错页覆盖（Fail-Closed 转 OCR 标注）。
                crate::commands::fs_pdf_cmap::select_aligned_pure_rust_page_text(
                    pages,
                    page_count as usize,
                    page_idx,
                )
            });
            crate::commands::fs_pdf_cmap::repair_or_annotate_broken_pdf_page(
                page_num,
                &raw_text,
                &assessment,
                pure_text,
            )
        } else {
            raw_text
        };
        out.push_str(&final_page_text);
        out.push('\n');

        let dest_dir = match media_dest_dir {
            Some(d) => d,
            None => continue,
        };

        let mut page_image_md: Vec<String> = Vec::new();
        for object in page.objects().iter() {
            let image = match object.as_image_object() {
                Some(img) => img,
                None => continue,
            };
            let dyn_img = match image.get_raw_image() {
                Ok(b) => b,
                Err(e) => {
                    log::warn!("[extract_pdf_markdown] page {page_num} image read failed: {e}");
                    continue;
                }
            };
            if dyn_img.width() < options.min_width || dyn_img.height() < options.min_height {
                continue;
            }
            let Some(md) =
                encode_and_save_markdown_image(&dyn_img, page_num, dest_dir, prefix, &mut idx)
            else {
                continue;
            };
            total_saved += 1;
            page_image_md.push(md);
            if total_saved as usize >= options.max_images {
                log::info!(
                    "[extract_pdf_markdown] reached max_images={} cap; skipped rest",
                    options.max_images
                );
                break;
            }
        }
        if !page_image_md.is_empty() {
            out.push('\n');
            for img_md in &page_image_md {
                out.push_str(img_md);
                out.push('\n');
            }
        }
        if total_saved as usize >= options.max_images {
            break;
        }
    }

    if media_dest_dir.is_some() {
        log::info!(
            "[extract_pdf_markdown] '{path}' DONE — pages={page_count}, saved={total_saved}"
        );
    }

    Ok(out)
}

pub fn extract_pdf_markdown(
    path: &str,
    media_dest_dir: Option<&Path>,
    media_url_prefix: &str,
    options: &ExtractOptions,
) -> Result<String, String> {
    crate::fs_scope::assert_path(Path::new(path), crate::fs_scope::Access::Read)?;
    if let Some(dest_dir) = media_dest_dir {
        crate::fs_scope::assert_path(dest_dir, crate::fs_scope::Access::Write)?;
    }

    let guard = crate::commands::fs::lock_pdfium();
    let pdfium_result = crate::commands::fs::pdfium();
    extract_pdf_markdown_with_pdfium(
        path,
        media_dest_dir,
        media_url_prefix,
        options,
        guard,
        pdfium_result,
    )
}

// ── PPTX / DOCX (zip) ──────────────────────────────────────────────────

// ── Helpers ─────────────────────────────────────────────────────────────

fn is_media_path(name: &str) -> bool {
    // PPTX: ppt/media/...    DOCX: word/media/...    XLSX: xl/media/...
    let lower = name.to_ascii_lowercase();
    lower.starts_with("ppt/media/")
        || lower.starts_with("word/media/")
        || lower.starts_with("xl/media/")
}

fn guess_mime_from_name(name: &str) -> Option<String> {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png".to_string()),
        "jpg" | "jpeg" => Some("image/jpeg".to_string()),
        "gif" => Some("image/gif".to_string()),
        "webp" => Some("image/webp".to_string()),
        "bmp" => Some("image/bmp".to_string()),
        // Vector formats explicitly skipped — we don't have a
        // rasterizer wired up in this phase.
        _ => None,
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    hex_encode(&digest)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// PPTX / DOCX ZIP 图片提取安全上限（防 zip bomb / 伪造 uncompressed size OOM）。
const MAX_OFFICE_ZIP_ENTRIES: usize = 4096;
const MAX_RELS_XML_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SINGLE_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_OFFICE_UNPACK_BYTES: u64 = 256 * 1024 * 1024;

/// 流式有界读取单个 ZIP 条目：绝不轻信 header 中的 `entry.size()` 预分配，
/// 同时校验单条目上限与累计解压总字节上限。
fn read_zip_entry_bounded<R: Read>(
    entry: &mut zip::read::ZipFile<'_, R>,
    entry_name: &str,
    per_entry_limit: u64,
    total_read: &mut u64,
    total_limit: u64,
) -> Result<Vec<u8>, String> {
    let remaining = total_limit.saturating_sub(*total_read);
    let cap = per_entry_limit.min(remaining);
    let mut buf = Vec::new();
    entry
        .take(cap.saturating_add(1))
        .read_to_end(&mut buf)
        .ctx_quoted("Failed to read zip entry", entry_name)?;
    if (buf.len() as u64) > cap {
        return Err(format!(
            "ZIP entry '{entry_name}' exceeds decompression limit (entry_limit={per_entry_limit}, total_limit={total_limit})"
        ));
    }
    *total_read = total_read.saturating_add(buf.len() as u64);
    Ok(buf)
}

/// Walk every `ppt/slides/slide<N>.xml.rels` file and record which
/// `ppt/media/*` files each slide references. Returns a flat map
/// `media_path -> Some(slide_number)`. If a media file isn't
/// referenced from any slide (rare; usually unused theme assets),
/// it's absent from the map and gets `None` at the call site.
fn build_pptx_media_slide_map(
    archive: &mut zip::ZipArchive<File>,
    total_unpacked_bytes: &mut u64,
) -> Result<std::collections::HashMap<String, Option<u32>>, String> {
    use std::collections::HashMap;
    let mut out: HashMap<String, Option<u32>> = HashMap::new();

    // Collect rels paths first so we don't hold an active `archive`
    // borrow while reading. The clone is cheap (just file names).
    let rels_paths: Vec<String> = archive
        .file_names()
        .filter_map(|res| {
            res.ok()
                // ppt/slides/_rels/slide<N>.xml.rels
                .filter(|n| n.starts_with("ppt/slides/_rels/slide") && n.ends_with(".xml.rels"))
                .map(|n| n.into_owned())
        })
        .collect();

    for rels_path in rels_paths {
        // Slide number is the digits between "slide" and ".xml.rels".
        let slide_num: Option<u32> = rels_path
            .strip_prefix("ppt/slides/_rels/slide")
            .and_then(|s| s.strip_suffix(".xml.rels"))
            .and_then(|s| s.parse().ok());

        let mut entry = match archive.by_name(&rels_path) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let xml_bytes = read_zip_entry_bounded(
            &mut entry,
            &rels_path,
            MAX_RELS_XML_BYTES,
            total_unpacked_bytes,
            MAX_TOTAL_OFFICE_UNPACK_BYTES,
        )?;
        let Ok(xml) = String::from_utf8(xml_bytes) else {
            continue;
        };

        // Naive extraction: rels XML has Target="../media/imageN.png"
        // attributes for image relationships. We don't bother with a
        // full XML parser — a substring scan is plenty for this.
        let mut search_from = 0;
        while let Some(pos) = xml[search_from..].find("Target=\"") {
            let start = search_from + pos + "Target=\"".len();
            let end = match xml[start..].find('"') {
                Some(e) => start + e,
                None => break,
            };
            let target = &xml[start..end];
            search_from = end + 1;

            // Targets are relative to the slide's _rels folder, e.g.
            // "../media/image3.png" → "ppt/media/image3.png".
            if let Some(stripped) = target.strip_prefix("../") {
                let canonical = format!("ppt/{stripped}");
                if is_media_path(&canonical) {
                    out.insert(canonical, slide_num);
                }
            }
        }
    }

    Ok(out)
}

// ── Extract-and-save: write to disk, skip the base64 round-trip ────────
//
// The base64-returning commands above are useful for future
// captioning paths that need bytes in-memory. The ingest pipeline
// just wants to land images on disk and reference them from
// markdown — the round-trip via JS is wasteful (5 MB image → 6.7 MB
// base64 string → JS allocates → JS calls back to Rust → decode →
// write). The functions below short-circuit by writing directly.

/// Metadata for an image that's already been written to disk.
/// Mirrors `ExtractedImage` but swaps `data_base64` for `rel_path` —
/// the path the caller can embed in markdown (`![alt](rel_path)`).
///
/// `rename_all = "camelCase"` is REQUIRED, not cosmetic. The TS layer
/// validates the IPC payload by exact field names (`relPath`,
/// `absPath`, `mimeType`) — without this attribute serde would emit
/// `rel_path`/`abs_path`/`mime_type` and the validator drops every
/// item, returning `[]` even when extraction succeeded and saved
/// files to disk. Tauri's IPC auto-camelCase only applies to
/// COMMAND PARAMETER names, never to serialized return values.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedImage {
    pub index: u32,
    pub mime_type: String,
    pub page: Option<u32>,
    pub width: u32,
    pub height: u32,
    /// Path of the written file, relative to `dest_dir_relative_to`.
    /// E.g. when `dest_dir` is `<project>/wiki/media/foo` and
    /// `dest_dir_relative_to` is `<project>/wiki`, this is
    /// `media/foo/img-1.png`. The caller-provided base lets us
    /// generate paths that work inside markdown rendered from
    /// anywhere under the wiki root.
    pub rel_path: String,
    /// Absolute path on disk — the chat / file-preview UI uses this
    /// (via `convertFileSrc`) to actually load the image.
    pub abs_path: String,
    pub sha256: String,
}

pub(crate) fn save_one_image(
    bytes: &[u8],
    dest_dir: &Path,
    dest_dir_relative_to: &Path,
    file_name: &str,
) -> Result<(String, String), String> {
    // 安全不变量（STD-006）：先剥离尾部遍历后缀并校验 dest_dir 与最终落盘路径 abs 的写作用域及符号链接链，
    // 防止经由符号链接目录或符号链接目标文件覆写作用域外任意文件。
    let clean_dest_dir = crate::agent_gate_policy::strip_trailing_entry_traversal(dest_dir);
    let active_root = crate::agent_gate::active_gate_project_root();
    crate::fs_scope::assert_path(&clean_dest_dir, crate::fs_scope::Access::Write)?;
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(
        &clean_dest_dir,
        active_root.as_deref(),
    )?;

    match std::fs::symlink_metadata(&clean_dest_dir) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                || !meta.is_dir()
            {
                return Err(format!(
                    "Refusing to save image into symlink, reparse point, or non-directory '{}'",
                    clean_dest_dir.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(&clean_dest_dir)
                .ctx_quoted_path("create_dir_all", &clean_dest_dir)?;
        }
        Err(e) => {
            return Err(format!("inspect '{}': {e}", clean_dest_dir.display()));
        }
    }

    crate::agent_gate_policy::validate_safe_single_segment(file_name, "image file name")?;
    let abs = clean_dest_dir.join(file_name);
    crate::fs_scope::assert_path(&abs, crate::fs_scope::Access::Write)?;
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(&abs, active_root.as_deref())?;
    match std::fs::symlink_metadata(&abs) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                || !meta.file_type().is_file()
            {
                return Err(format!(
                    "Refusing to overwrite symlink, reparse point, or non-regular file '{}'",
                    abs.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!("inspect '{}': {e}", abs.display()));
        }
    }

    std::fs::write(&abs, bytes).ctx_quoted_path("write", &abs)?;

    let rel = abs
        .strip_prefix(dest_dir_relative_to)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| file_name.to_string());
    Ok((rel, abs.to_string_lossy().to_string()))
}

fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        _ => "bin",
    }
}

struct RawPdfPageImages {
    page_idx: usize,
    images: Vec<image::DynamicImage>,
}

#[derive(Default)]
struct PdfExtractStats {
    total_objects: u32,
    total_image_objects: u32,
    filtered_too_small: u32,
    filtered_decode_err: u32,
    filtered_encode_err: u32,
}

type PdfiumResult = Result<&'static pdfium_render::prelude::Pdfium, String>;
type PdfBatchWindow = (PdfPageIndex, PdfPageIndex, usize);
type PdfBatchOut = Result<(Vec<RawPdfPageImages>, PdfPageIndex), String>;
type PdfBatchFetcher<'a> = dyn FnMut(
        &str,
        PdfBatchWindow,
        &ExtractOptions,
        &mut Option<PdfPageIndex>,
        &mut PdfExtractStats,
    ) -> PdfBatchOut
    + 'a;

fn extract_pdf_batch_raw_images(
    path: &str,
    window: PdfBatchWindow,
    options: &ExtractOptions,
    total_pages: &mut Option<PdfPageIndex>,
    stats: &mut PdfExtractStats,
) -> PdfBatchOut {
    let _g = crate::commands::fs::lock_pdfium();
    let pdf = crate::commands::fs::pdfium();
    extract_pdf_batch_raw_images_with_pdfium(path, window, options, total_pages, stats, pdf)
}

/// 同上，由调用方持有 `PDFIUM_LOCK` 并注入 PDFium 结果。
fn extract_pdf_batch_raw_images_with_pdfium(
    path: &str,
    window: PdfBatchWindow,
    options: &ExtractOptions,
    total_pages: &mut Option<PdfPageIndex>,
    stats: &mut PdfExtractStats,
    pdfium_result: PdfiumResult,
) -> PdfBatchOut {
    let (batch_start, batch_pages_limit, batch_cap) = window;
    let pdfium = pdfium_result?;
    let doc = pdfium
        .load_pdf_from_file(path, None)
        .ctx_quoted("Failed to open PDF", path)?;

    let doc_pages = doc.pages().len();
    let page_count = match *total_pages {
        Some(prev) => prev.min(doc_pages),
        None => {
            log::info!(
                "[extract_and_save_pdf_images] '{path}': {} page(s), filter=({}x{}) min, max={}",
                doc_pages,
                options.min_width,
                options.min_height,
                options.max_images
            );
            *total_pages = Some(doc_pages);
            doc_pages
        }
    };

    let batch_end = batch_start
        .saturating_add(batch_pages_limit)
        .min(page_count);
    let mut extracted = Vec::with_capacity((batch_end.saturating_sub(batch_start)) as usize);
    let mut batch_collected: usize = 0;
    let mut next_start = batch_end;

    'lock_pages: for p_idx in batch_start..batch_end {
        let page_idx = p_idx as usize;
        let page = match doc.pages().get(p_idx) {
            Ok(p) => p,
            Err(e) => {
                log::warn!(
                    "[extract_and_save_pdf_images] page {} load failed: {e}",
                    page_idx + 1
                );
                extracted.push(RawPdfPageImages {
                    page_idx,
                    images: Vec::new(),
                });
                continue;
            }
        };
        let mut page_images = Vec::new();
        for object in page.objects().iter() {
            stats.total_objects += 1;
            let Some(image) = object.as_image_object() else {
                continue;
            };
            stats.total_image_objects += 1;
            let dyn_img = match image.get_raw_image() {
                Ok(b) => b,
                Err(e) => {
                    stats.filtered_decode_err += 1;
                    log::warn!(
                        "[extract_and_save_pdf_images] page {} image read failed: {e}",
                        page_idx + 1
                    );
                    continue;
                }
            };
            let (width, height) = (dyn_img.width(), dyn_img.height());
            if width < options.min_width || height < options.min_height {
                stats.filtered_too_small += 1;
                log::debug!(
                    "[extract_and_save_pdf_images] page {} image {}x{} < min ({}x{}) — skipped",
                    page_idx + 1,
                    width,
                    height,
                    options.min_width,
                    options.min_height
                );
                continue;
            }
            page_images.push(dyn_img);
            batch_collected += 1;
            if batch_collected >= batch_cap {
                extracted.push(RawPdfPageImages {
                    page_idx,
                    images: page_images,
                });
                next_start = p_idx.saturating_add(1);
                break 'lock_pages;
            }
        }
        extracted.push(RawPdfPageImages {
            page_idx,
            images: page_images,
        });
    }
    Ok((extracted, next_start))
}

/// 在 `PDFIUM_LOCK` 之外编码 PNG、计算 SHA-256 并落盘单张 PDF 图像。
fn persist_pdf_image(
    dyn_img: &image::DynamicImage,
    page_idx: usize,
    dest_dir: &Path,
    rel_to: &Path,
    idx: &mut u32,
    stats: &mut PdfExtractStats,
) -> Result<Option<(SavedImage, String)>, String> {
    let (width, height) = (dyn_img.width(), dyn_img.height());
    let mut png_bytes: Vec<u8> = Vec::new();
    if let Err(e) = dyn_img.write_to(
        &mut std::io::Cursor::new(&mut png_bytes),
        image::ImageFormat::Png,
    ) {
        stats.filtered_encode_err += 1;
        log::warn!(
            "[extract_and_save_pdf_images] page {} PNG encode failed: {e}",
            page_idx + 1
        );
        return Ok(None);
    }

    *idx += 1;
    let file_name = format!("img-{}.png", *idx);
    let (rel_path, abs_path) = save_one_image(&png_bytes, dest_dir, rel_to, &file_name)?;
    let sha256 = sha256_hex(&png_bytes);
    Ok(Some((
        SavedImage {
            index: *idx,
            mime_type: "image/png".to_string(),
            page: Some((page_idx + 1) as u32),
            width,
            height,
            rel_path,
            abs_path,
            sha256,
        },
        file_name,
    )))
}

/// PDF: extract every embedded image AND write each to
/// `dest_dir / img-<index>.<ext>`. `rel_to` is the directory the
/// returned `rel_path` is anchored at (typically the wiki root).
/// PNG re-encoding is unconditional (pdfium hands us decoded bitmaps
/// regardless of source codec).
pub fn extract_and_save_pdf_images<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    path: &str,
    dest_dir: &Path,
    rel_to: &Path,
    options: &ExtractOptions,
) -> Result<Vec<SavedImage>, String> {
    let mut f = extract_pdf_batch_raw_images;
    extract_and_save_pdf_images_with(app, path, dest_dir, rel_to, options, &mut f)
}

fn extract_and_save_pdf_images_with<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    path: &str,
    dest_dir: &Path,
    rel_to: &Path,
    options: &ExtractOptions,
    fetch_batch: &mut PdfBatchFetcher<'_>,
) -> Result<Vec<SavedImage>, String> {
    crate::fs_scope::assert_path(Path::new(path), crate::fs_scope::Access::Read)?;
    crate::fs_scope::assert_path(dest_dir, crate::fs_scope::Access::Write)?;
    if !rel_to.as_os_str().is_empty() {
        crate::fs_scope::assert_path(rel_to, crate::fs_scope::Access::Read)?;
    }

    // See `extract_pdf_images` for why `PDFIUM_LOCK` is mandatory around every PDFium FFI call.
    // PERF-B3：按 4 页一批持有 `PDFIUM_LOCK` 仅提取原始位图，释放锁后再执行 PNG 编码、
    // SHA-256、落盘与进度 emit，避免长时间阻塞并发 PDF 预览/提取。
    const PDF_LOCK_BATCH_PAGES: PdfPageIndex = 4;

    let mut out: Vec<SavedImage> = Vec::new();
    let mut idx: u32 = 0;
    let mut last_saved_file = String::new();
    let mut stats = PdfExtractStats::default();
    let mut batch_start: PdfPageIndex = 0;
    let mut total_pages: Option<PdfPageIndex> = None;
    let mut last_emit: Option<std::time::Instant> = None;

    'pages: loop {
        if total_pages.is_some_and(|count| batch_start >= count) {
            break;
        }
        let batch_cap = options.max_images.saturating_sub(out.len()).max(1);
        let w = (batch_start, PDF_LOCK_BATCH_PAGES, batch_cap);
        let (batch_pages, next_batch_start) =
            fetch_batch(path, w, options, &mut total_pages, &mut stats)?;
        let page_count_usize = total_pages.unwrap_or(0) as usize;
        if batch_pages.is_empty() {
            break;
        }

        for page_entry in batch_pages {
            let page_idx = page_entry.page_idx;
            for dyn_img in page_entry.images {
                let Some((saved, file_name)) =
                    persist_pdf_image(&dyn_img, page_idx, dest_dir, rel_to, &mut idx, &mut stats)?
                else {
                    continue;
                };
                last_saved_file = file_name;
                out.push(saved);

                if out.len() >= options.max_images {
                    log::info!(
                        "[extract_and_save_pdf_images] reached max_images={} cap; skipped rest",
                        options.max_images
                    );
                    if let Some(app) = app {
                        let _ = app.emit(
                            EVENT_EXTRACT_IMAGES_PROGRESS,
                            ExtractImagesProgressPayload {
                                current: page_idx + 1,
                                total: page_count_usize,
                                file: last_saved_file.clone(),
                            },
                        );
                    }
                    break 'pages;
                }
            }
            let current_page = page_idx + 1;
            if let Some(app) = app {
                if should_emit_progress(&mut last_emit, current_page, page_count_usize) {
                    let _ = app.emit(
                        EVENT_EXTRACT_IMAGES_PROGRESS,
                        ExtractImagesProgressPayload {
                            current: current_page,
                            total: page_count_usize,
                            file: last_saved_file.clone(),
                        },
                    );
                }
            }
        }
        batch_start = next_batch_start;
    }

    log::info!(
        "[extract_and_save_pdf_images] '{path}' DONE — saved={}, total_objects={}, image_objects={}, too_small={}, decode_err={}, encode_err={}",
        out.len(),
        stats.total_objects,
        stats.total_image_objects,
        stats.filtered_too_small,
        stats.filtered_decode_err,
        stats.filtered_encode_err,
    );

    Ok(out)
}

/// PPTX/DOCX: pull embedded images directly from the zip media/
/// directory and write each to `dest_dir`. Source format is
/// preserved (PNG stays PNG, JPEG stays JPEG) since pulling the raw
/// bytes is cheap and there's no compositing happening.
pub fn extract_and_save_office_images<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    path: &str,
    dest_dir: &Path,
    rel_to: &Path,
    options: &ExtractOptions,
) -> Result<Vec<SavedImage>, String> {
    crate::fs_scope::assert_path(Path::new(path), crate::fs_scope::Access::Read)?;
    crate::fs_scope::assert_path(dest_dir, crate::fs_scope::Access::Write)?;
    if !rel_to.as_os_str().is_empty() {
        crate::fs_scope::assert_path(rel_to, crate::fs_scope::Access::Read)?;
    }

    let file = File::open(path).ctx_quoted("Failed to open", path)?;
    let mut archive = zip::ZipArchive::new(file).ctx_quoted("Failed to read zip", path)?;

    if archive.len() > MAX_OFFICE_ZIP_ENTRIES {
        return Err(format!(
            "Office archive '{path}' has {} entries, exceeding limit {MAX_OFFICE_ZIP_ENTRIES}",
            archive.len()
        ));
    }

    let mut total_unpacked_bytes: u64 = 0;

    let is_pptx = archive.file_names().any(|res| {
        res.ok()
            .is_some_and(|n| n == "ppt/presentation.xml" || n.starts_with("ppt/slides/slide"))
    });
    let media_to_slide = if is_pptx {
        build_pptx_media_slide_map(&mut archive, &mut total_unpacked_bytes)?
    } else {
        std::collections::HashMap::new()
    };

    let media_indices: Vec<usize> = (0..archive.len())
        .filter(|i| {
            archive
                .by_index_raw(*i)
                .ok()
                .and_then(|f| f.name().ok().map(|n| is_media_path(&n)))
                .unwrap_or(false)
        })
        .collect();
    let total_media = media_indices.len();

    let mut out: Vec<SavedImage> = Vec::new();
    let mut idx: u32 = 0;
    let mut processed: usize = 0;
    let mut last_emit: Option<std::time::Instant> = None;

    for archive_idx in media_indices {
        let mut entry = match archive.by_index(archive_idx) {
            Ok(e) => e,
            Err(e) => {
                log::warn!("[extract_and_save_office_images] zip entry read failed: {e}");
                continue;
            }
        };
        let Ok(entry_name) = entry.name().map(|n| n.into_owned()) else {
            continue;
        };
        processed += 1;
        // ③-11：按 65ms 时间窗节流进度事件（首条、末条与提前达上限必发）。
        let mut emitted_current = false;
        if let Some(app) = app {
            if should_emit_progress(&mut last_emit, processed, total_media) {
                let _ = app.emit(
                    EVENT_EXTRACT_IMAGES_PROGRESS,
                    ExtractImagesProgressPayload {
                        current: processed,
                        total: total_media,
                        file: entry_name.clone(),
                    },
                );
                emitted_current = true;
            }
        }
        let mime_type = match guess_mime_from_name(&entry_name) {
            Some(m) => m,
            None => continue,
        };

        let bytes = read_zip_entry_bounded(
            &mut entry,
            &entry_name,
            MAX_SINGLE_IMAGE_BYTES,
            &mut total_unpacked_bytes,
            MAX_TOTAL_OFFICE_UNPACK_BYTES,
        )?;

        let (width, height) = match image::load_from_memory(&bytes) {
            Ok(img) => (img.width(), img.height()),
            Err(e) => {
                log::warn!("[extract_and_save_office_images] decode '{entry_name}' failed: {e}");
                continue;
            }
        };
        if width < options.min_width || height < options.min_height {
            continue;
        }

        idx += 1;
        let ext = ext_for_mime(&mime_type);
        let file_name = format!("img-{idx}.{ext}");
        let (rel_path, abs_path) = save_one_image(&bytes, dest_dir, rel_to, &file_name)?;
        let sha256 = sha256_hex(&bytes);
        let page = media_to_slide.get(&entry_name).copied().flatten();

        out.push(SavedImage {
            index: idx,
            mime_type,
            page,
            width,
            height,
            rel_path,
            abs_path,
            sha256,
        });

        if out.len() >= options.max_images {
            log::info!(
                "[extract_and_save_office_images] reached max_images={} cap; skipped rest",
                options.max_images
            );
            if let Some(app) = app {
                if !emitted_current {
                    let _ = app.emit(
                        EVENT_EXTRACT_IMAGES_PROGRESS,
                        ExtractImagesProgressPayload {
                            current: processed,
                            total: total_media,
                            file: entry_name.clone(),
                        },
                    );
                }
            }
            break;
        }
    }

    Ok(out)
}

// ── Tauri command bindings ─────────────────────────────────────────────

// Why every cmd below is `spawn_blocking`:
// PDFium FFI calls and zip+image-decode are all blocking. Running
// them inside an `async fn` body (as we did before this fix) kept
// them on a tokio worker thread, blocking other async tasks on
// that worker for the full duration of the extraction. `spawn_
// blocking` moves the work to tokio's blocking pool — that's the
// pool's contract. (Combined with the PDFium mutex inside
// `extract_pdf_images`, this also prevents the segfault that hit
// when two PDF extractions raced on different workers.)

#[tauri::command]
pub async fn extract_and_save_pdf_images_cmd<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    source_path: String,
    dest_dir: String,
    rel_to: String,
) -> Result<Vec<SavedImage>, String> {
    crate::panic_guard::run_guarded_async("extract_and_save_pdf_images", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("extract_and_save_pdf_images", move || {
            extract_and_save_pdf_images(
                Some(&app),
                &source_path,
                Path::new(&dest_dir),
                Path::new(&rel_to),
                &ExtractOptions::default(),
            )
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn extract_and_save_office_images_cmd<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    source_path: String,
    dest_dir: String,
    rel_to: String,
) -> Result<Vec<SavedImage>, String> {
    crate::panic_guard::run_guarded_async("extract_and_save_office_images", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("extract_and_save_office_images", move || {
            extract_and_save_office_images(
                Some(&app),
                &source_path,
                Path::new(&dest_dir),
                Path::new(&rel_to),
                &ExtractOptions::default(),
            )
        })
        .await
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "extract_images_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "extract_images_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "extract_images_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "extract_images_w3c5_tests.rs"]
mod w3c5_tests;

#[cfg(test)]
#[path = "extract_images_w3c6_tests.rs"]
mod w3c6_tests;
